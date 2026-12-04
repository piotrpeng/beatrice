/**
 * tools/exec.ts — ssh_exec tool: run a one-shot command on a configured host.
 * Command text is never echoed into logs/approval beyond a label.
 */

import { z } from 'zod';

import { resolveHostOrTarget } from './resolve.js';
import { mapSshError, okPayload, truncateOutput, type ToolContext } from './_shared.js';
import type { ToolRegistry } from './registry.js';

const DEFAULT_TIMEOUT_MS = 60_000;
// Same ceiling as host_exec: under the 10-minute tool-call limit of both
// Claude and Codex, so the command's own timeout always fires first.
const MAX_TIMEOUT_MS = 540_000;
const OUTPUT_CAP_CHARS = 32_000;

export function registerExecTool(registry: ToolRegistry, ctx: ToolContext): void {
  const { home, pool } = ctx;
  registry.register({
    name: 'ssh_exec',
    category: 'ssh',
    description:
      '在已配置的 SSH 主机上执行一条命令并返回 {stdout, stderr, exitCode}。' +
      'exitCode 非 0 会如实返回（不算工具错误），由你判断语义。' +
      '**命令跑在该主机的常驻 bash 里，状态在多次调用之间保留**：' +
      '`cd` 换的目录、`export` 的变量、`source venv/bin/activate` 都对后续命令有效，' +
      '不需要每条都写 `cd xxx && `。' +
      '命令按 bash 语法解释。账号自己的登录环境（PATH、license 变量等）' +
      '已在 shell 启动时加载进来，nvm / conda / pyenv 管的 node、python 直接可用。' +
      '**注意这不是用户在右侧栏打开的那个终端**：终端跑账号配置的登录 shell' +
      '（可能是 tcsh 等），你这里始终是 bash。用户说「我在终端里能跑」而你这边不行时，' +
      '先怀疑两边环境或语法不同（例如 `~/.bashrc` 在 tcsh 终端里根本不生效），' +
      '而不是主机有问题；要对照就让用户先跑 `echo $SHELL` 看看他那边的 shell。' +
      '同一主机的命令按调用顺序串行执行（和本机 Bash 工具一样）。' +
      `默认超时 ${DEFAULT_TIMEOUT_MS / 1000}s（可调，上限 ${MAX_TIMEOUT_MS / 1000}s）；` +
      '超时会重置该主机的 shell（工作目录和已导出变量随之丢失）；' +
      '空闲超过 5 分钟 shell 也会被回收，下一条命令跑在新 shell 里。' +
      '结果带 `shellReset: true` 时就是这种情况：之前的 `cd`、`export`、激活的环境都已失效，' +
      '需要的话先重新设置再继续。' +
      '这台主机首次连接时，`timeoutMs` 同时也是登录 shell 自身启动的等待上限——' +
      'profile/rc 很重（大量 module load 之类）的主机可能需要调大它，' +
      '否则会先收到 `SSH_HANDSHAKE_TIMEOUT`（shell 还没起来，不是你的命令超时）。' +
      '长任务不要靠调大 timeoutMs 硬等，直接后台跑：`<cmd> >/tmp/<name>.log 2>&1 & echo $!` ' +
      '拿到 pid（shell 常驻，后台任务不会随命令返回而被杀），' +
      '之后用 ssh_read 看日志、`kill -0 <pid>` 判是否还在跑、`kill <pid>` 停。' +
      '注意：只能连已配置的主机（id 或 hostname），不要手拼 ssh 命令行。',
    inputShape: {
      host: z
        .string()
        .min(1)
        .optional()
        .describe('主机 id 或 hostname/IP（须已配置）。省略则用本会话绑定的 SSH 目标。'),
      command: z.string().min(1).describe('要在远端执行的命令（原样传入远端 shell）'),
      cwd: z
        .string()
        .optional()
        .describe(
          '远端起始工作目录（绝对路径）。传了就先 cd 到该目录再执行；' +
            '省略则沿用 shell 当前所在目录（首次为本会话绑定的目录），命令自己 `cd` 过去的位置会保留到下一次调用。',
        ),
      timeoutMs: z.number().int().positive().max(MAX_TIMEOUT_MS).optional().describe(`超时毫秒数，默认 ${DEFAULT_TIMEOUT_MS}`),
      input: z.string().optional().describe('写入远端命令 stdin 的内容（可选）'),
    },
    handler: async ({ host, command, cwd, timeoutMs, input }) => {
      const hosts = ctx.hosts();
      const target = ctx.target();
      const resolved = resolveHostOrTarget(hosts, host as string | undefined, target);
      if (!resolved.ok) return resolved.result;
      const entry = resolved.entry;
      // Only inherit the session's directory when the session's host is the
      // one being used — another machine's path would be meaningless.
      const explicitHost = String(host ?? '').trim();
      const inheritCwd = !explicitHost || explicitHost === target?.host ? target?.cwd : undefined;
      const workingDir = cwd === undefined ? inheritCwd : String(cwd);
      try {
        // The host's long-lived shell: `cwd` is a starting point rather than a
        // per-command prefix, so a `cd` this command does is still in effect
        // for the next one.
        const run = await pool.run(entry, String(command), {
          cwd: workingDir,
          forceCwd: cwd !== undefined,
          input: input !== undefined ? String(input) : undefined,
          timeoutMs: Number(timeoutMs) || DEFAULT_TIMEOUT_MS,
        });
        const stdout = truncateOutput(run.stdout);
        const stderr = truncateOutput(run.stderr);
        return okPayload({
          host: entry.id,
          stdout: stdout.text,
          stderr: stderr.text,
          exitCode: run.exitCode,
          ...(run.shellReset
            ? {
                shellReset: true,
                notice:
                  '这条命令跑在新开的 shell 里（上一个已被回收：空闲超时、断线或命令超时），之前的 cd、export、激活的环境都已失效。',
              }
            : {}),
          ...((stdout.truncated || stderr.truncated || run.truncated)
            ? { truncated: true }
            : {}),
        });
      } catch (err) {
        return mapSshError(err);
      }
    },
  });
}
