/**
 * tools/download.ts — ssh_download tool: copy a remote file onto this machine
 * (the Server the session runs on) over SFTP. Streamed binary-safe; no shell/base64.
 */

import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { z } from 'zod';

import { resolveHostOrTarget } from './resolve.js';
import { errorPayload, mapSshError, okPayload, type ToolContext } from './_shared.js';
import type { ToolRegistry } from './registry.js';
import { openWorkspaceParent } from './local_workspace.js';
import { sftpGet } from '../ssh2/connect.js';
import { SFTP_TRANSFER_TIMEOUT_MS } from '../ssh2/pool.js';

export function registerDownloadTool(registry: ToolRegistry, ctx: ToolContext): void {
  const { home, pool } = ctx;
  registry.register({
    name: 'ssh_download',
    category: 'ssh',
    description:
      '把已配置 SSH 主机上的一个文件用 SFTP 下载到会话所在的 Server（二进制安全，逐块传输，' +
      '先写临时文件再 rename，断线不会留下半截文件）。' +
      '参数：host=已配置主机（id 或 hostname），remotePath=远端绝对路径，' +
      (ctx.teamRun
        ? 'serverPath=Server 上的目标路径，须在本次运行的工作目录内。'
        : 'serverPath=Server 上的目标路径：绝对路径不限工作区，你账号能写的位置都行；相对路径按当前工作区解析。') +
      'Server 上已有同名文件时默认拒绝，确认要覆盖就传 overwrite:true。' +
      '不要在 Bash 里手拼 scp/base64。',
    inputShape: {
      host: z
        .string()
        .min(1)
        .optional()
        .describe('主机 id 或 hostname/IP（须已配置）。省略则用本会话绑定的 SSH 目标。'),
      remotePath: z.string().min(1).describe('远端文件的绝对路径（如 /var/log/nginx/access.log）'),
      serverPath: z
        .string()
        .min(1)
        .describe(ctx.teamRun ? '本次运行工作目录内的保存路径' : 'Server 上的保存路径：绝对路径，或相对当前工作区（如 logs/access.log）'),
      overwrite: z.boolean().optional().describe('Server 上目标已存在时是否覆盖，默认 false'),
    },
    handler: async ({ host, remotePath, serverPath, overwrite }) => {
      const hosts = ctx.hosts();
      const resolved = resolveHostOrTarget(hosts, host as string | undefined, ctx.target());
      if (!resolved.ok) return resolved.result;
      const entry = resolved.entry;
      let tmp: string | undefined;
      let parent: ReturnType<typeof openWorkspaceParent> | undefined;
      let tmpFd: number | undefined;
      try {
        const local = path.resolve(String(serverPath));
        const remote = String(remotePath);
        if (!ctx.localWorkspace) fs.mkdirSync(path.dirname(local), { recursive: true });
        parent = openWorkspaceParent(ctx.localWorkspace, local, true);
        const existing = fs.lstatSync(parent.file, { throwIfNoEntry: false });
        if (existing?.isDirectory()) throw new Error(`local path is a directory: ${local}`);
        if (existing && overwrite !== true) {
          return errorPayload('INTERNAL', `${local} 已存在。确认要覆盖就传 overwrite: true。`);
        }
        // Download into a same-directory temp file first, then rename over
        // the target: a transfer cut off halfway leaves the target untouched,
        // and a symlink sitting at `local` gets replaced, never followed.
        tmp = path.join(
          parent.directory,
          `.${path.basename(local)}.${crypto.randomBytes(6).toString('hex')}.tmp`,
        );
        if (ctx.localWorkspace) {
          tmpFd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
        }
        const destination = tmpFd === undefined ? tmp : `/proc/self/fd/${tmpFd}`;
        await pool.withSftp(entry, (sftp) => sftpGet(sftp, remote, destination), undefined, {
          timeoutMs: SFTP_TRANSFER_TIMEOUT_MS,
        });
        const bytes = tmpFd === undefined ? fs.statSync(tmp).size : fs.fstatSync(tmpFd).size;
        if (ctx.localWorkspace && overwrite !== true) {
          fs.linkSync(tmp, parent.file);
          fs.unlinkSync(tmp);
        } else {
          fs.renameSync(tmp, parent.file);
        }
        tmp = undefined;
        return okPayload({
          host: entry.id,
          remotePath: remote,
          serverPath: local,
          bytes,
        });
      } catch (err) {
        if (tmp) fs.rmSync(tmp, { force: true });
        return mapSshError(err);
      } finally {
        if (tmpFd !== undefined) fs.closeSync(tmpFd);
        parent?.close();
      }
    },
  });
}