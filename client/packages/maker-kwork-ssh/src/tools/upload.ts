/**
 * tools/upload.ts — ssh_upload tool: copy a file on this machine to a
 * configured SSH host over SFTP. Streamed binary-safe; no shell/base64.
 */

import path from 'node:path';
import fs from 'node:fs';
import { z } from 'zod';

import { resolveHostOrTarget } from './resolve.js';
import { errorPayload, mapSshError, okPayload, type ToolContext } from './_shared.js';
import type { ToolRegistry } from './registry.js';
import { openWorkspaceParent } from './local_workspace.js';
import { sftpPutAtomic, sftpStat, sftpStatOrNull } from '../ssh2/connect.js';
import { SFTP_TRANSFER_TIMEOUT_MS } from '../ssh2/pool.js';

export function registerUploadTool(registry: ToolRegistry, ctx: ToolContext): void {
  const { home, pool } = ctx;
  registry.register({
    name: 'ssh_upload',
    category: 'ssh',
    description:
      '把会话所在 Server 上的一个文件用 SFTP 上传到已配置 SSH 主机（二进制安全，逐块传输，' +
      '先写远端临时文件再 rename，断线不会留下半截文件）。' +
      '参数：host=已配置主机（id 或 hostname），serverPath=Server 上的源文件' +
      (ctx.teamRun ? '（须在本次运行的工作目录内），' : '，') +
      'remotePath=远端目标绝对路径（含文件名）。' +
      '远端已有同名文件时默认拒绝，确认要覆盖就传 overwrite:true（保留原文件权限）。' +
      '不要在 Bash 里手拼 scp/base64。',
    inputShape: {
      host: z
        .string()
        .min(1)
        .optional()
        .describe('主机 id 或 hostname/IP（须已配置）。省略则用本会话绑定的 SSH 目标。'),
      serverPath: z
        .string()
        .min(1)
        .describe(ctx.teamRun ? '本次运行工作目录内的源文件' : 'Server 上的源文件：绝对路径，或相对当前工作区（如 config/app.yaml）'),
      remotePath: z.string().min(1).describe('远端目标绝对路径，含文件名（如 /opt/app/app.yaml）'),
      overwrite: z.boolean().optional().describe('远端目标已存在时是否覆盖，默认 false'),
    },
    handler: async ({ host, serverPath, remotePath, overwrite }) => {
      const hosts = ctx.hosts();
      const resolved = resolveHostOrTarget(hosts, host as string | undefined, ctx.target());
      if (!resolved.ok) return resolved.result;
      const entry = resolved.entry;
      let parent: ReturnType<typeof openWorkspaceParent> | undefined;
      let fd: number | undefined;
      try {
        const local = path.resolve(String(serverPath));
        let source = local;
        if (ctx.localWorkspace) {
          parent = openWorkspaceParent(ctx.localWorkspace, local, false);
          fd = fs.openSync(parent.file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
          const stat = fs.fstatSync(fd);
          if (!stat.isFile() || stat.nlink !== 1) throw new Error('only regular files without hard links can be uploaded');
          source = `/proc/self/fd/${fd}`;
        } else if (fs.statSync(local).isDirectory()) {
          throw new Error(`local path is a directory; only regular files can be uploaded`);
        }
        const remote = String(remotePath);
        const bytes = await pool.withSftp(entry, async (sftp) => {
          const existing = await sftpStatOrNull(sftp, remote);
          if (existing?.isDirectory()) throw new Error(`remote path is a directory: ${remote}`);
          if (existing && overwrite !== true) return null;
          await sftpPutAtomic(sftp, source, remote, existing ? existing.mode : null);
          return (await sftpStat(sftp, remote)).size;
        }, undefined, { timeoutMs: SFTP_TRANSFER_TIMEOUT_MS });
        if (bytes === null) {
          return errorPayload('INTERNAL', `${remote} 在远端已存在。确认要覆盖就传 overwrite: true。`);
        }
        return okPayload({
          host: entry.id,
          serverPath: local,
          remotePath: remote,
          bytes,
        });
      } catch (err) {
        return mapSshError(err);
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
        parent?.close();
      }
    },
  });
}
