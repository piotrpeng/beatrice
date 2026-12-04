/**
 * kwork_host — 让会话里的 Claude 在**用户这台电脑**上执行命令。
 *
 * 与 kwork_ssh 的区别是连接方向:ssh 是 Server 出站去连一台目标机(需要对方
 * 有 sshd、有可达地址);这里的执行者就是桌面 Electron 主进程自己,顺着桌面早就
 * 连着 Server 的那条 cc-mgr 回连管子被调用(见 mcp-integrations/desktopMcpProxy.ts)。
 * 所以 NAT 后的 Windows 客户端也通,且目标机什么都不用装。
 *
 * 工具面刻意与 kwork_ssh 同形(host_exec ↔ ssh_exec、host_read ↔ ssh_read …),
 * 模型已经会用;去掉的只有 host 与密钥 —— 目标机没得选,就是跑着这段代码的这台。
 *
 * 文件工具直接走 node:fs 而不是让模型 `type` / `echo >`:命令输出有 32k 上限,
 * 读一份日志经常被砍;写文件靠拼 PowerShell here-string 则每次都要试转义。
 * 不加路径白名单是有意的 —— host_exec 已经能在这台机器上跑任意命令,读写文件
 * 不引入任何新权限,加一层只挡正常使用、挡不住绕过。
 */

import { createReadStream } from 'node:fs';
import { spawn } from 'node:child_process';
import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { decodeOutputBuffer } from '../commands/decodeOutput.js';
import { createLogger } from '../logger.js';
import { resolveShellById } from '../terminal/shellResolver.js';
import { HostCommandShell, planResidentShell } from './host-shell.js';
import { HostOutputAccumulator, MAX_OUTPUT_BYTES } from './hostOutputAccumulator.js';
import { globHostFiles, grepHostFiles, listHostDir, type GrepOptions } from './host-search.js';
import type { HostServerFiles } from './host-transfer.js';

const log = createLogger('mcp/kwork_host');

/** 与 ssh_exec 同口径,模型对这套数字已经有预期。 */
const DEFAULT_TIMEOUT_MS = 60_000;
// 与 ssh_exec 同一上限:低于 Claude / Codex 单次工具调用的 10 分钟,且高于
// 回连转发链路以外的开销 —— 命令自己的超时总是先触发。
const MAX_TIMEOUT_MS = 540_000;
/**
 * 回给模型的**字符**数上限,与 ssh_exec 同口径。
 * 内存层面的输出上限是 MAX_OUTPUT_BYTES(8 MiB,HostOutputAccumulator):超限
 * 继续排空、命令执行完、不终止进程。字符截断只发生在 accumulator 结果已 ≤ 8 MiB
 * 之后的最后一步(超限时 head+tail 本身就远小于它)。
 */
const OUTPUT_CAP_CHARS = 32_000;

/**
 * 只有两档。`/cmd`(commands/builtins.ts)那条一次性执行的路径连一档都不给,
 * terminal/shellResolver 的九档下拉是给交互式 PTY 用的 —— 用户选一次坐着敲一整
 * 个会话才值得。这里是一次性执行,cmd / pwsh / wsl 在 PowerShell 里都是一行就能
 * 调到的东西,不值得占位;Git Bash 例外,它的 bash.exe 在 Git\\bin 下、PATH 上只有
 * Git\\cmd\\git.exe,不特殊探测就用不了。
 */
export type HostShell = 'default' | 'gitbash';

/** 实际落地的外壳,随结果一起回给模型 —— 它得知道自己刚才在跟谁说话。 */
export type ResolvedHostShell = 'pwsh' | 'powershell' | 'cmd' | 'gitbash' | 'sh';

interface SpawnPlan {
  file: string;
  args: string[];
  shell: ResolvedHostShell;
}

/**
 * PowerShell 的 `-Command` 默认只回 0/1,原生命令(git / bun)的退出码会被吞掉,
 * 而「exitCode 如实返回」是本工具对模型的承诺。先把 LASTEXITCODE 清零(整段只跑
 * cmdlet 时它是 null),末尾显式 exit 出去。cmdlet 抛终止性错误时这行根本不执行,
 * PowerShell 自己退 1,语义仍然对。
 */
function wrapForPowerShell(command: string): string {
  return (
    '[Console]::OutputEncoding=[Text.Encoding]::UTF8; $global:LASTEXITCODE=0; ' +
    `${command}; exit $LASTEXITCODE`
  );
}

/**
 * 命令行外壳的选择。Windows 默认 PowerShell(pwsh 优先,没装退 Windows PowerShell,
 * 都没有才落 cmd —— cmd 恒在,链不会走空),非 Windows 默认 `/bin/sh`。
 *
 * 二进制位置问 terminal/shellResolver —— 它已经处理了 PATHEXT、COMSPEC,以及
 * Git Bash 那套「PATH 上只有 Git\\cmd\\git.exe、bash.exe 在 Git\\bin 下」的探测。
 * 但它的 `args` 是交互式 PTY 的启动参数(Git Bash 是 `--login -i`),一次性执行
 * 要的是 `-c` / `/d /s /c`,所以这里只借它的 `command`。
 *
 * 编码:cmd 先 `chcp 65001` 让 git / node 这类外部工具按 UTF-8 输出(内置命令
 * `dir` 无视 chcp、仍走 OEM/GBK,由 `decodeOutputBuffer` 收齐字节后兜底);
 * PowerShell 显式把 OutputEncoding 拨到 UTF-8;Git Bash 本来就是 UTF-8。
 */
export function planShell(command: string, shell: HostShell): SpawnPlan {
  if (process.platform !== 'win32') {
    if (shell === 'gitbash') return { file: '/bin/bash', args: ['-c', command], shell: 'gitbash' };
    return { file: '/bin/sh', args: ['-c', command], shell: 'sh' };
  }

  if (shell === 'gitbash') {
    const gitbash = resolveShellById('gitbash');
    if (!gitbash) throw new Error('Git Bash is not installed on the host machine');
    return { file: gitbash.command, args: ['-c', command], shell: 'gitbash' };
  }

  const psPlan = (id: 'pwsh' | 'powershell', file: string): SpawnPlan => ({
    file,
    args: ['-NoProfile', '-NonInteractive', '-Command', wrapForPowerShell(command)],
    shell: id,
  });
  const pwsh = resolveShellById('pwsh');
  if (pwsh) return psPlan('pwsh', pwsh.command);
  const powershell = resolveShellById('powershell');
  if (powershell) return psPlan('powershell', powershell.command);
  return {
    file: process.env.COMSPEC || 'cmd.exe',
    args: ['/d', '/s', '/c', `chcp 65001>nul & ${command}`],
    shell: 'cmd',
  };
}

/**
 * 杀掉整棵进程树,而不是只杀外层 shell。
 *
 * 命令都包在 `sh -c` / `cmd /c` 里,直接 SIGTERM 那个 shell 的话,真正在跑的
 * 子进程(`sleep`、`bun run build`…)会活下来继续占着 stdout 管道,close 事件永远
 * 不来 —— 超时形同虚设。posix 靠 detached 给子进程独立进程组后按负 pid 杀组,
 * Windows 用 taskkill /T。
 */
function killTree(pid: number): void {
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true });
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* 已经没了 */
    }
  }
}

/** 超限保头留尾:命令的报错通常在输出末尾。 */
function cap(text: string): { text: string; truncated: boolean } {
  if (text.length <= OUTPUT_CAP_CHARS) return { text, truncated: false };
  const tail = 8_000;
  const head = OUTPUT_CAP_CHARS - tail;
  return {
    text:
      text.slice(0, head) +
      `\n...[truncated ${text.length - head - tail} chars]...\n` +
      text.slice(text.length - tail),
    truncated: true,
  };
}

/** 返回形态与 kwork_ssh 一致:成功 {ok:true,...},失败 {ok:false, errorCode, data:{hint,...}}。 */
function okPayload(data: Record<string, unknown>) {
  return { content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, ...data }) }] };
}

function errorPayload(
  errorCode: 'EXEC_TIMEOUT' | 'INTERNAL',
  hint: string,
  extra?: Record<string, unknown>,
) {
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify({ ok: false, errorCode, data: { hint, ...(extra ?? {}) } }),
      },
    ],
    isError: true as const,
  };
}

export interface HostExecRequest {
  command: string;
  cwd?: string;
  timeoutMs?: number;
  input?: string;
  shell?: HostShell;
  detached?: boolean;
}

export interface HostExecResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  /** 实际用的外壳。default 会随机器不同落到 pwsh / powershell / cmd,模型据此决定语法。 */
  shell: ResolvedHostShell;
  truncated?: true;
  timedOut?: true;
  pid?: number;
  detached?: true;
  shellReset?: true;
  notice?: string;
}

/**
 * Windows 上 Python 的 piped stdout 默认走 locale encoding(中文机器是 cp936),
 * 不看 chcp 65001 —— 跑 python 脚本会中文乱码。与 /cmd(commands/builtins.ts)同口径
 * 强制 UTF-8;跨平台设置无副作用。
 */
function childEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PYTHONUTF8: process.env.PYTHONUTF8 ?? '1',
    PYTHONIOENCODING: process.env.PYTHONIOENCODING ?? 'utf-8',
  };
}

/**
 * 常驻外壳,懒起、按会话持有(见 createHostExecMcpServer 的闭包)。
 *
 * 不是所有调用都能走它:`detached` 要的就是「脱离本进程活下去」,常驻外壳给不了;
 * `gitbash` 一次性只要 44ms,不值得再养一条常驻进程;Windows 上只有 cmd 时
 * planResidentShell 返回 null。这几种退回原来的一次性 spawn。
 */
export interface HostShellHolder {
  run(req: HostExecRequest): Promise<HostExecResult> | null;
  close(): void;
}

export function createHostShellHolder(): HostShellHolder {
  let shell: HostCommandShell | null = null;
  const plan = planResidentShell();
  return {
    run(req) {
      if (!plan || req.detached || (req.shell ?? 'default') === 'gitbash') return null;
      if (!shell) shell = new HostCommandShell(plan, childEnv());
      const timeout = Math.min(
        Math.max(Number(req.timeoutMs) || DEFAULT_TIMEOUT_MS, 1),
        MAX_TIMEOUT_MS,
      );
      return shell
        .run(req.command, { cwd: req.cwd?.trim() || undefined, input: req.input, timeoutMs: timeout })
        .then((r) => {
          // 常驻外壳与 oneshot 同一条模型侧口径:字节层 8MiB accumulator 之上还要按
          // 字符截到 32k(见 runHostCommandWithCap 注释),否则同一条命令走常驻
          // 路径会把 ~1MiB head/tail 塞进 tool payload,而走 oneshot 却只给 32k。
          const out = cap(r.stdout);
          const err = cap(r.stderr);
          return {
            shell: plan.shell,
            stdout: out.text,
            stderr: err.text,
            exitCode: r.exitCode,
            ...(r.shellReset
              ? {
                  shellReset: true as const,
                  notice:
                    '这条命令跑在新开的外壳里(上一个已被回收:空闲超时、命令超时或外壳自己退出),之前的 cd、设的变量、激活的环境都已失效。',
                }
              : {}),
            ...(out.truncated || err.truncated || r.truncated ? { truncated: true as const } : {}),
          };
        })
        .catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          const timedOut = message.includes('exceeded');
          return {
            shell: plan.shell,
            stdout: '',
            stderr: message,
            exitCode: null,
            ...(timedOut ? { timedOut: true as const } : {}),
          };
        });
    },
    close() {
      shell?.close();
      shell = null;
    },
  };
}

export async function runHostCommand(req: HostExecRequest): Promise<HostExecResult> {
  return runHostCommandWithCap(req, MAX_OUTPUT_BYTES);
}

/**
 * oneshot 执行,输出上限可注入(生产 = MAX_OUTPUT_BYTES;测试注入小上限验证同一条
 * 合同)。收流用 resident 路径同一个 HostOutputAccumulator:超限保 head/tail 丢
 * 中间、继续排空到命令结束、结果标 truncated —— 不杀进程。字符截断(模型侧 32k
 * 口径)是结果上的最后一步,与内存上限分离。
 */
export async function runHostCommandWithCap(
  req: HostExecRequest,
  outputCapBytes: number,
): Promise<HostExecResult> {
  const { file, args, shell } = planShell(req.command, req.shell ?? 'default');
  const cwd = req.cwd?.trim() || undefined;
  const env = childEnv();

  // detached:脱离本进程的进程树活下去。存在的唯一理由是「重启客户端」——
  // 杀 electron 进程树会连带杀掉执行命令的这个子进程自己,不脱离就没法自举。
  if (req.detached) {
    const child = spawn(file, args, { cwd, env, detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
    log.info('detached spawn', { pid: child.pid, cwd, shell });
    return { stdout: '', stderr: '', exitCode: null, shell, pid: child.pid, detached: true };
  }

  const timeout = Math.min(
    Math.max(Number(req.timeoutMs) || DEFAULT_TIMEOUT_MS, 1),
    MAX_TIMEOUT_MS,
  );

  return await new Promise<HostExecResult>((resolve) => {
    // detached 只是为了拿到独立进程组好整组杀(见 killTree),不 unref —— 我们仍然
    // 要等它、要收它的输出。
    const child = spawn(file, args, {
      cwd,
      env,
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
    // 收原始字节,不在 chunk 边界 toString —— 多字节字符可能被切在两个 chunk 之间。
    // 增量 accumulator:峰值内存与 cap 同级,与命令总输出量无关。
    const stdout = new HostOutputAccumulator(outputCapBytes);
    const stderr = new HostOutputAccumulator(outputCapBytes);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) killTree(child.pid);
    }, timeout);

    child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));
    if (req.input !== undefined) {
      child.stdin?.end(req.input);
    } else {
      child.stdin?.end();
    }

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ stdout: '', stderr: String(err?.message ?? err), exitCode: null, shell });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      // 先整段解码再按字符截断 —— 先切字节会把多字节字符切成两半。
      // (超限结果的窗口切点已在字节层对齐到字符边界,见 hostOutputAccumulator。)
      const outRaw = decodeOutputBuffer(stdout.result().text);
      const errRaw = decodeOutputBuffer(stderr.result().text);
      const out = cap(outRaw);
      const err = cap(errRaw);
      resolve({
        shell,
        stdout: out.text,
        stderr: err.text,
        exitCode: code,
        ...(out.truncated || err.truncated || stdout.result().truncated || stderr.result().truncated
          ? { truncated: true as const }
          : {}),
        ...(timedOut ? { timedOut: true as const } : {}),
      });
    });
  });
}

/* ------------------------------ 文件工具 ------------------------------ */

/** 读整份文件的上限。再大就不该整份读了,让模型改用 host_exec 里的 findstr / tail。 */
const MAX_READ_BYTES = 50 * 1024 * 1024;
/** 单次返回给模型的字符数上限,与命令输出同口径。 */
const DEFAULT_READ_CAP_CHARS = OUTPUT_CAP_CHARS;

function requireAbsolute(filePath: string): string {
  if (!path.isAbsolute(filePath)) {
    throw new Error(`path must be absolute on the host machine: ${filePath}`);
  }
  return filePath;
}

export interface HostReadResult {
  content: string;
  size: number;
  truncated?: true;
  /** 传了切片时才有:内容从第几行开始、整份文件共几行。 */
  startLine?: number;
  totalLines?: number;
}

/**
 * 本会话看到过的每个文件长什么样。
 *
 * host_write 是整份覆盖,写一个没人看过的文件等于把原内容直接丢掉。本机 Write
 * 工具用「必须先 Read 过」挡这件事;在用户自己的电脑上更值得挡 —— 另一个写者
 * 可能是用户本人或正在跑的程序,而不只是我们。
 *
 * ponytail: mtime 在部分文件系统上只到秒,同一秒内的两次写看起来一样,所以连
 * 大小一起比。真不够用时再改成比内容哈希。
 */
export type SeenHostFiles = Map<string, { mtimeMs: number; size: number }>;

/**
 * 作用域是**一个会话**(由 createHostExecMcpServer 建),不是整个桌面进程:
 * 桌面上可能同时开着几个会话,A 读过的文件不该让 B 有资格覆盖 —— 那正是这道
 * 保护要挡的情况。省略时落到这个模块级的默认 map,只有直接调函数的测试会走到。
 */
const defaultSeenHostFiles: SeenHostFiles = new Map();

export async function readHostFile(
  filePath: string,
  maxChars?: number,
  slice: { offset?: number; limit?: number } = {},
  seenHostFiles: SeenHostFiles = defaultSeenHostFiles,
): Promise<HostReadResult> {
  const target = requireAbsolute(filePath);
  const info = await stat(target);
  if (!info.isFile()) throw new Error(`not a regular file: ${target}`);
  const cap = Math.max(1, Math.min(Number(maxChars) || DEFAULT_READ_CAP_CHARS, OUTPUT_CAP_CHARS));
  const sliced = slice.offset !== undefined || slice.limit !== undefined;

  // A slice must not read the whole file in: asking for the 100th line of a
  // 40 MB log should not pull 40 MB into the process. Stream it and keep only
  // the requested window (and the running line count).
  if (sliced) {
    const result = await readHostFileSlice(target, slice, cap);
    seenHostFiles.set(target, { mtimeMs: info.mtimeMs, size: info.size });
    return { size: info.size, ...result };
  }

  if (info.size > MAX_READ_BYTES) {
    throw new Error(
      `file is ${info.size} bytes (> ${MAX_READ_BYTES}); use host_exec to slice it instead`,
    );
  }
  const buf = await readFile(target);
  // NUL 字节 = 二进制。宁可报错也不吐乱码 —— 模型拿到乱码会当成真内容继续推理。
  if (buf.includes(0)) {
    throw new Error(`looks like a binary file (contains NUL): ${target}`);
  }
  seenHostFiles.set(target, { mtimeMs: info.mtimeMs, size: info.size });
  // 先整段解码再按字符截断:先切字节会把多字节字符切成两半,
  // decodeOutputBuffer 的 fatal utf-8 会因此整段掉进 GB18030 分支变成乱码。
  const text = decodeOutputBuffer(buf);
  if (text.length <= cap) return { content: text, size: info.size };
  return { content: text.slice(0, cap), size: info.size, truncated: true };
}

/**
 * 按行切片读,流式,内存只与切片窗口有关(不再整份读入)。
 *
 * 行数口径与整份读一致:以 `\n` 分行、文件末尾的换行不算一行 —— readline 正好
 * 就是这个语义(不会为结尾换行多吐一个空行),所以 totalLines 与原来 split 的
 * 结果相同。
 */
async function readHostFileSlice(
  target: string,
  slice: { offset?: number; limit?: number },
  cap: number,
): Promise<Omit<HostReadResult, 'size'>> {
  const from = Math.max(0, Math.floor(Number(slice.offset) || 1) - 1);
  const wantLimit =
    slice.limit === undefined ? null : Math.max(0, Math.floor(Number(slice.limit)));

  const stream = createReadStream(target);
  const reader = createInterface({ input: stream, crlfDelay: Infinity });
  const collected: string[] = [];
  let totalLines = 0;
  let sawNul = false;
  let lastByte = -1;
  stream.on('data', (chunk: Buffer | string) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (buf.length > 0) lastByte = buf[buf.length - 1];
    if (buf.includes(0)) sawNul = true;
  });
  try {
    for await (const line of reader) {
      if (sawNul) break;
      const idx = totalLines;
      totalLines += 1;
      if (idx >= from && (wantLimit === null || idx < from + wantLimit)) collected.push(line);
    }
  } finally {
    reader.close();
    stream.destroy();
  }
  if (sawNul) throw new Error(`looks like a binary file (contains NUL): ${target}`);

  // The old implementation split the whole text on '\n', so a file ending in a
  // newline carried a final empty element; reading through the end therefore
  // reproduced that trailing newline. readline does not emit that empty line,
  // so put it back when the requested window actually covers it — otherwise a
  // slice to the end would come back one newline short.
  const to = from + (wantLimit === null ? totalLines : wantLimit);
  const endsWithNewline = lastByte === 0x0a;
  let body = collected.join('\n');
  if (endsWithNewline && from <= totalLines && totalLines < to) body += '\n';

  const capped = body.length > cap;
  return {
    content: capped ? body.slice(0, cap) : body,
    startLine: from + 1,
    totalLines,
    ...(capped || to < totalLines ? { truncated: true as const } : {}),
  };
}

/**
 * 整份覆盖是否安全。返回拒绝理由,或 null 表示可以写。
 */
async function hostOverwriteBlocker(
  target: string,
  seenHostFiles: SeenHostFiles,
): Promise<string | null> {
  let current: { mtimeMs: number; size: number };
  try {
    const info = await stat(target);
    if (!info.isFile()) return null; // 目录之类的交给写入自己报错
    current = { mtimeMs: info.mtimeMs, size: info.size };
  } catch {
    return null; // 文件不存在 —— 新建永远安全
  }
  const seen = seenHostFiles.get(target);
  if (!seen) {
    return `${target} 已经存在，但本会话没有读过它。先用 host_read 看一眼再写，避免覆盖掉不知道的内容（要改其中一段用 host_edit）。`;
  }
  if (seen.mtimeMs !== current.mtimeMs || seen.size !== current.size) {
    return `${target} 在你读过之后被改动了（mtime/大小已变），拒绝覆盖。重新 host_read 确认当前内容后再写。`;
  }
  return null;
}

/** 写完把这份记为「本会话看到过的版本」,后续 host_write 才不会被自己挡下。 */
async function rememberAfterWrite(target: string, seenHostFiles: SeenHostFiles): Promise<void> {
  try {
    const info = await stat(target);
    seenHostFiles.set(target, { mtimeMs: info.mtimeMs, size: info.size });
  } catch {
    seenHostFiles.delete(target);
  }
}

/** 先写临时文件再 rename,断电/崩溃不会在原路径留下半截内容。 */
async function writeAtomically(target: string, content: string): Promise<void> {
  await mkdir(path.dirname(target), { recursive: true });
  const tmp = `${target}.kwork-tmp-${randomBytes(4).toString('hex')}`;
  try {
    await writeFile(tmp, content, 'utf8');
    await rename(tmp, target);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

export async function writeHostFile(
  filePath: string,
  content: string,
  seenHostFiles: SeenHostFiles = defaultSeenHostFiles,
): Promise<{ bytes: number }> {
  const target = requireAbsolute(filePath);
  const blocked = await hostOverwriteBlocker(target, seenHostFiles);
  if (blocked) throw new Error(blocked);
  await writeAtomically(target, content);
  await rememberAfterWrite(target, seenHostFiles);
  return { bytes: Buffer.byteLength(content, 'utf8') };
}

/** host_edit 的一处替换。 */
export interface HostEditSpec {
  oldString: string;
  newString: string;
  replaceAll?: boolean;
}

export async function editHostFile(
  filePath: string,
  edits: HostEditSpec[],
  seenHostFiles: SeenHostFiles = defaultSeenHostFiles,
): Promise<{ bytes: number; replaced: number; edits: number }> {
  const target = requireAbsolute(filePath);
  // readHostFile 有上限,这里也必须有:edit 是整份读进内存后改写再落盘,对超大
  // 文件跑它会把内存打爆。同一个文件不能两套口径。
  const info = await stat(target);
  if (info.size > MAX_READ_BYTES) {
    throw new Error(
      `file is ${info.size} bytes (> ${MAX_READ_BYTES}); too large to edit in place`,
    );
  }
  const buf = await readFile(target);
  if (buf.includes(0)) throw new Error(`looks like a binary file (contains NUL): ${target}`);
  // 这里不设覆盖保护:本工具刚读过这份文件,并按原文精确匹配,不可能是盲覆盖。
  let text = decodeOutputBuffer(buf);
  let replaced = 0;
  // 整批先在内存里应用完再落盘 —— 中途失败必须让文件保持原样,而不是改了一半。
  for (const [i, edit] of edits.entries()) {
    const where = edits.length > 1 ? `edits[${i}] 的 ` : '';
    const occurrences = text.split(edit.oldString).length - 1;
    if (occurrences === 0) {
      throw new Error(
        `${where}oldString 在文件中不存在（检查空白与行尾），文件未被修改`,
      );
    }
    if (occurrences > 1 && edit.replaceAll !== true) {
      throw new Error(
        `${where}oldString 出现 ${occurrences} 次，不唯一。请带上更多上下文，或开 replaceAll（文件未被修改）`,
      );
    }
    text = edit.replaceAll
      ? text.split(edit.oldString).join(edit.newString)
      : text.replace(edit.oldString, edit.newString);
    replaced += edit.replaceAll ? occurrences : 1;
  }
  await writeAtomically(target, text);
  await rememberAfterWrite(target, seenHostFiles);
  return { bytes: Buffer.byteLength(text, 'utf8'), replaced, edits: edits.length };
}

/* ---------------------------- 与 Server 互传 ---------------------------- */

/** host_download:本机文件 → Server。Server 那头能写到哪由执行节点按 operator 身份判定。 */
export async function copyHostFileToServer(
  hostPath: string,
  serverPath: string,
  overwrite: boolean,
  files: HostServerFiles,
): Promise<{ hostPath: string; serverPath: string; bytes: number }> {
  const source = requireAbsolute(hostPath);
  const info = await stat(source);
  if (!info.isFile()) throw new Error(`not a regular file: ${source}`);
  const max = await files.maxUploadBytes();
  if (info.size > max) throw new Error(`file is ${info.size} bytes (> ${max}), too large to transfer`);
  const res = await files.put(source, info.size, serverPath, overwrite);
  return { hostPath: source, serverPath: res.path, bytes: res.size };
}

/** host_upload:Server 文件 → 本机。覆盖保护与 host_write 同口径,overwrite 显式放行。 */
export async function copyServerFileToHost(
  serverPath: string,
  hostPath: string,
  overwrite: boolean,
  files: HostServerFiles,
  seenHostFiles: SeenHostFiles = defaultSeenHostFiles,
): Promise<{ serverPath: string; hostPath: string; bytes: number }> {
  const target = requireAbsolute(hostPath);
  if (!overwrite) {
    const blocked = await hostOverwriteBlocker(target, seenHostFiles);
    if (blocked) throw new Error(`${blocked}确认要覆盖就传 overwrite: true。`);
  }
  await mkdir(path.dirname(target), { recursive: true });
  const tmp = `${target}.kwork-tmp-${randomBytes(4).toString('hex')}`;
  let bytes = 0;
  try {
    const handle = await open(tmp, 'w');
    try {
      await files.get(serverPath, async (chunk) => {
        await handle.write(chunk);
        bytes += chunk.byteLength;
      });
    } finally {
      await handle.close();
    }
    await rename(tmp, target);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
  await rememberAfterWrite(target, seenHostFiles);
  return { serverPath, hostPath: target, bytes };
}

/* ------------------------------ MCP server ------------------------------ */

const DESCRIPTION =
  '在**用户本人的这台电脑**上执行一条命令并返回 {stdout, stderr, exitCode}。' +
  '注意:这台机器与你自己所在的机器不是同一台 —— 你的 Bash 工具跑在会话所在的' +
  '服务器上,本工具跑在用户面前那台桌面(通常是 Windows)。两边的文件路径互不相通,' +
  '不要把工作区路径当作 cwd 传进来;需要知道本机路径就先用本工具查(如 `cd`、`pwd`)。' +
  'exitCode 非 0 会如实返回(不算工具错误),由你判断语义。' +
  '**命令跑在这台机器的一条常驻外壳里,状态在多次调用之间保留**:`cd` 换的目录、' +
  '`$env:` / `export` 设的变量、激活的虚拟环境都对后续命令有效,不需要每条都写全路径。' +
  '只有默认外壳常驻:shell:"gitbash" 和 detached:true 每次都是新开的一次性进程,' +
  '不继承上次的目录和变量,要在哪个目录跑就每次传 cwd,或在同一条命令里 `cd X && ...`。' +
  '同一会话的命令按调用顺序串行执行(和你的 Bash 工具一样),要并行就自己转后台。' +
  '超时会重置这条外壳(工作目录和已设变量随之丢失);空闲超过 5 分钟也会被回收;' +
  '命令里写 `exit` 也会结束它。结果带 `shellReset: true` 时就是这种情况:之前的 `cd`、' +
  '设的变量、激活的环境都已失效,需要的话先重新设置再继续。' +
  '**默认外壳是 PowerShell**(Windows 上 pwsh 优先、退回 Windows PowerShell;' +
  '非 Windows 是 /bin/sh),所以别默认写 cmd 语法(`%VAR%`、`set X=1 &&`、`dir /b`);' +
  '真要 cmd 就在命令里写 `cmd /c ...`。命令是 bash 语法(`VAR=1 cmd`、`&&` 串管道等)' +
  '时传 shell:"gitbash"。结果里的 shell 字段是这次实际用的外壳。' +
  `默认超时 ${DEFAULT_TIMEOUT_MS / 1000}s(可调,上限 ${MAX_TIMEOUT_MS / 1000}s);` +
  '超过上限的任务不要靠调大 timeoutMs 硬等,改后台跑:把输出重定向到一个**绝对路径**的' +
  '日志文件并加 detached:true,例如 `bun run build > C:\\Temp\\build.log 2>&1`,拿到 {pid} 后' +
  '用 host_read 看日志、`Get-Process -Id <pid> -ErrorAction SilentlyContinue` 判是否还在跑、' +
  '`taskkill /PID <pid> /T /F` 停(要连子进程一起杀,所以用 taskkill 而不是 Stop-Process;' +
  '非 Windows 对应 `ps -p` / `kill`)。' +
  'host_read 不展开 $env:TEMP 这类变量,所以日志路径要写死。' +
  '启动或操作 GUI 应用(打开一个程序、点它的界面、截图)用 kwork_computer 的 ' +
  'launch_app/click 等工具,不要在这里猜可执行文件路径拼命令。';

export interface HostExecDeps {
  /**
   * 打包 ripgrep 的绝对路径,供 host_glob / host_grep 走 `.gitignore` 语义。
   * 由调用方注入(mcp-providers 传 getRipgrepBinaryPath)—— 不让本模块直接依赖
   * runtime-configs 那一坨 electron 重依赖链。缺省、或 resolve 抛错(rg 没装),
   * 两个工具回落到纯 Node 遍历。
   */
  rgPath?: () => string;
  /**
   * 会话所在 Server 的文件读写,供 host_upload / host_download。由调用方按会话
   * 注入(见 host-transfer.ts);缺省时两个工具不注册。
   */
  serverFiles?: HostServerFiles;
}

export function createHostExecMcpServer(deps: HostExecDeps = {}): McpServer {
  const server = new McpServer(
    { name: 'kwork_host', version: '1.0.0' },
    { capabilities: { tools: {} } },
  );
  // 每次调用现取(rg 路径本身在 runtime-configs 里 memoize);缺 rg 时不报错,
  // 让工具走回落 —— rg 缺失是打包问题,不该把文件搜索整个变成失败。
  const rgPath = (): string | undefined => {
    if (!deps.rgPath) return undefined;
    try {
      return deps.rgPath();
    } catch {
      return undefined;
    }
  };
  // 一个会话一条常驻外壳:这个实例是按会话建的(见 mcp-providers.ts),所以
  // 两个会话的 cd / 环境变量不会互相串。
  const resident = createHostShellHolder();
  server.server.onclose = () => resident.close();
  // 同上:一个会话一份「看过哪些文件」的记录,不与桌面上其它会话共用。
  const seenFiles: SeenHostFiles = new Map();

  server.tool(
    'host_exec',
    DESCRIPTION,
    {
      command: z.string().min(1).describe('要在用户本机 shell 里执行的命令(原样传入)'),
      cwd: z.string().optional().describe(
          '用户本机的工作目录(绝对路径)。省略时默认外壳沿用上一条命令留下的目录;' +
            'gitbash / detached 用桌面进程当前目录。',
        ),
      timeoutMs: z
        .number()
        .int()
        .positive()
        .max(MAX_TIMEOUT_MS)
        .optional()
        .describe(`超时毫秒数,默认 ${DEFAULT_TIMEOUT_MS}`),
      input: z.string().optional().describe('写入命令 stdin 的内容(可选)'),
      shell: z
        .enum(['default', 'gitbash'])
        .optional()
        .describe(
          '外壳。default = Windows 上 PowerShell / 其它平台 /bin/sh;' +
            'gitbash = Git Bash(自动找到 Git\\bin\\bash.exe,它不在 PATH 上)。' +
            '没装 Git Bash 会报错而不是静默换一个 —— 换了你写的语法就错了。',
        ),
      detached: z
        .boolean()
        .optional()
        .describe(
          '脱离桌面进程树后台执行,立刻返回 {pid} 而不等结果、不回收输出。' +
            '两种场景开:命令会杀掉桌面进程自身(例如重启 Kwork 客户端),' +
            '或任务跑得比超时上限还长(此时必须自己把输出重定向到日志文件,再用 host_read 看)。' +
            '其余情况一律不要开,否则你拿不到任何输出。',
        ),
    },
    async (args) => {
      try {
        const req = args as HostExecRequest;
        const residentRun = resident.run(req);
        const result = (await residentRun) ?? (await runHostCommand(req));
        if (result.timedOut) {
          const { timedOut: _timedOut, ...partial } = result;
          return errorPayload(
            'EXEC_TIMEOUT',
            residentRun
              ? '命令超时被终止,常驻外壳随之重置:之前的 cd、设的变量已失效。已拿到的输出见 stdout / stderr。'
              : '命令超时被终止。已拿到的输出见 stdout / stderr。',
            partial,
          );
        }
        return okPayload({ ...result });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.warn('host_exec failed', { message });
        return errorPayload('INTERNAL', `本机执行失败:${message}`);
      }
    },
  );

  const HOST_PATH_NOTE =
    '路径是**用户本机**的绝对路径,与你工作区的路径互不相通;不知道就先用 host_exec 查。';

  const fileTool = async <T>(label: string, run: () => Promise<T>) => {
    try {
      return okPayload({ ...(await run()) } as Record<string, unknown>);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.warn(`${label} failed`, { message });
      return errorPayload('INTERNAL', message);
    }
  };

  server.tool(
    'host_read',
    '读**用户本机**的文本文件,返回 {content, size, truncated}。' +
      '二进制文件会报错而不是返回乱码;超长内容按 maxChars 截断(truncated=true)。' +
      'offset / limit 按行切片(和你的 Read 工具一样):只要某个函数附近几十行时,' +
      '不要整文件读回来再自己找;传了切片会额外返回 {startLine, totalLines}。' +
      '比 host_exec 跑 `type` / `cat` 可靠:不受命令输出的编码与截断影响。' +
      HOST_PATH_NOTE,
    {
      path: z.string().min(1).describe('用户本机文件的绝对路径'),
      maxChars: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(`返回的最大字符数,默认(也是上限)${OUTPUT_CAP_CHARS}`),
      offset: z.number().int().positive().optional().describe('从第几行开始读(1 起)'),
      limit: z.number().int().positive().optional().describe('最多读多少行'),
    },
    async ({ path: filePath, maxChars, offset, limit }) =>
      fileTool('host_read', () => readHostFile(filePath, maxChars, { offset, limit }, seenFiles)),
  );

  server.tool(
    'host_write',
    '把内容整体写入**用户本机**的文件(先写临时文件再 rename,不会留下半截文件)。' +
      '会覆盖原有内容;只改其中一段用 host_edit。父目录不存在会自动创建。' +
      '**覆盖已存在的文件前必须先 host_read 过它**:没读过、或读过之后文件又被改动,' +
      '都会被拒绝 —— 这是用户自己的电脑,另一个写者可能是他本人或正在跑的程序。' +
      '新建文件不受此限制。' +
      HOST_PATH_NOTE,
    {
      path: z.string().min(1).describe('用户本机文件的绝对路径'),
      content: z.string().describe('写入的完整内容(UTF-8)'),
    },
    async ({ path: filePath, content }) =>
      fileTool('host_write', () => writeHostFile(filePath, content, seenFiles)),
  );

  server.tool(
    'host_edit',
    '把**用户本机**文件里的 oldString 精确替换成 newString(读-替换-写,无需处理 shell 转义)。' +
      'oldString 默认必须唯一出现,否则报错并告知实际出现次数 —— 不唯一时带上更多上下文,' +
      '或确认要全改时开 replaceAll;不要退回用 host_exec 拼 sed / PowerShell。' +
      '**同一个文件要改多处时用 edits 一次传完**:每处单独一轮读-改-写是纯浪费,' +
      '而且中途失败会留下改了一半的文件。edits 按顺序应用,任一处匹配失败则整批放弃、' +
      '文件保持原样。' +
      HOST_PATH_NOTE,
    {
      path: z.string().min(1).describe('用户本机文件的绝对路径'),
      oldString: z.string().min(1).optional().describe('要被替换的原文(单处改动时用;与 edits 二选一)'),
      newString: z.string().optional().describe('替换成的新文本(与 oldString 配对)'),
      replaceAll: z.boolean().optional().describe('替换全部出现处,而不是要求唯一'),
      edits: z
        .array(
          z.object({
            oldString: z.string().min(1).describe('要被替换的原文'),
            newString: z.string().describe('替换成的新文本'),
            replaceAll: z.boolean().optional().describe('这一处是否替换全部出现'),
          }),
        )
        .min(1)
        .optional()
        .describe('同一文件的多处改动,按顺序应用(与 oldString/newString 二选一)'),
    },
    async ({ path: filePath, oldString, newString, replaceAll, edits }) =>
      fileTool('host_edit', () => {
        const batch: HostEditSpec[] =
          (edits as HostEditSpec[] | undefined) ??
          [{ oldString: String(oldString ?? ''), newString: String(newString ?? ''), replaceAll: replaceAll === true }];
        if (!batch[0]?.oldString) {
          throw new Error('需要 oldString + newString，或者一个非空的 edits 数组');
        }
        return editHostFile(filePath, batch, seenFiles);
      }),
  );

  server.tool(
    'host_list',
    '列出**用户本机**一个目录的内容,返回 {entries:[{name,type,size,mtime}]}(mtime 为秒)。' +
      'type 为 file/dir/link,符号链接按它指向的东西算。按文件名找文件用 host_glob,' +
      '不要用 host_exec 跑 dir / ls 再自己解析。' +
      HOST_PATH_NOTE,
    { path: z.string().min(1).describe('要列出的目录的绝对路径') },
    async ({ path: dir }) => fileTool('host_list', () => listHostDir(requireAbsolute(dir))),
  );

  server.tool(
    'host_glob',
    '在**用户本机**按文件名找文件(你的 Glob 工具在这台机器上的位置)。' +
      '从 path 往下走,只回匹配 pattern 的文件相对路径;跳过 .git / node_modules 等重目录与点目录。' +
      '模式支持 `*`(不跨目录)、`**`(跨任意层,含零层)、`?`;不含 `/` 的模式按文件名匹配,' +
      '在任意深度都生效(如 `*.ts`)。按文件内容找用 host_grep,看一层目录用 host_list。' +
      HOST_PATH_NOTE,
    {
      path: z.string().min(1).describe('起始目录的绝对路径'),
      pattern: z.string().min(1).describe('如 `*.ts`、`**/*.test.ts`、`src/**/*.py`'),
      cap: z.number().int().positive().max(2000).optional().describe('最多返回多少个文件,默认 500'),
      maxDepth: z.number().int().positive().max(12).optional().describe('最大目录深度,默认 12'),
    },
    async ({ path: root, pattern, cap, maxDepth }) =>
      fileTool('host_glob', () =>
        globHostFiles(requireAbsolute(root), String(pattern), { cap, maxDepth, rgPath: rgPath() }),
      ),
  );

  server.tool(
    'host_grep',
    '在**用户本机**按内容搜文件(你的 Grep 工具在这台机器上的位置)。' +
      '跳过 .git / node_modules 等重目录、点目录、二进制文件与超大文件。' +
      'outputMode 选 content(默认,"路径:行号:内容")/ files_with_matches(只要文件名,先摸清范围时用)/ ' +
      'count(每个文件命中几条);before / after 带上下文行,别再为了看上下文补一次 host_read;' +
      'glob 限定文件、caseInsensitive 忽略大小写、fixedStrings 把 pattern 当字面量而不是正则。' +
      '不要退回用 host_exec 拼 findstr / Select-String。' +
      HOST_PATH_NOTE,
    {
      path: z.string().min(1).describe('搜索起始目录的绝对路径'),
      pattern: z.string().min(1).describe('正则(默认)或字面量(开 fixedStrings)'),
      maxMatches: z.number().int().positive().max(2000).optional().describe('最多返回多少条,默认 200'),
      outputMode: z
        .enum(['content', 'files_with_matches', 'count'])
        .optional()
        .describe('返回形态,默认 content'),
      before: z.number().int().min(0).max(20).optional().describe('每条匹配前几行上下文(仅 content)'),
      after: z.number().int().min(0).max(20).optional().describe('每条匹配后几行上下文(仅 content)'),
      caseInsensitive: z.boolean().optional().describe('忽略大小写'),
      fixedStrings: z.boolean().optional().describe('把 pattern 当字面量,不当正则'),
      glob: z.string().optional().describe('只搜匹配该 glob 的文件,如 `*.ts`'),
      maxDepth: z.number().int().positive().max(12).optional().describe('最大目录深度,默认 12'),
    },
    async ({ path: root, pattern, ...rest }) =>
      fileTool('host_grep', () =>
        grepHostFiles(requireAbsolute(root), String(pattern), {
          ...(rest as GrepOptions),
          rgPath: rgPath(),
        }),
      ),
  );

  const serverFiles = deps.serverFiles;
  if (serverFiles) {
    const SERVER_PATH_NOTE =
      'serverPath 是会话所在 Server 上的路径:绝对路径不限工作区,你账号在 Server 上能读写的位置都行' +
      '(和你自己在 Bash 里 cp 能碰到的范围一致;Server 的 /tmp、/var/tmp 是每个进程私有的,不能用);' +
      '相对路径按当前会话的工作区解析。二进制安全、逐块传输,不要改用 base64 拼命令。';

    server.tool(
      'host_download',
      '把**用户本机**的一个文件传到会话所在的 Server 上。' +
        'Server 上已有同名文件时默认拒绝,确认要覆盖就传 overwrite:true。' +
        SERVER_PATH_NOTE +
        HOST_PATH_NOTE,
      {
        hostPath: z.string().min(1).describe('用户本机源文件的绝对路径'),
        serverPath: z.string().min(1).describe('Server 上的目标路径(绝对路径,或相对当前工作区)'),
        overwrite: z.boolean().optional().describe('Server 上目标已存在时是否覆盖,默认 false'),
      },
      async ({ hostPath, serverPath, overwrite }) =>
        fileTool('host_download', () =>
          copyHostFileToServer(hostPath, serverPath, overwrite === true, serverFiles),
        ),
    );

    server.tool(
      'host_upload',
      '把会话所在 Server 上的一个文件传到**用户本机**(先写临时文件再 rename,不会留下半截文件)。' +
        '父目录不存在会自动创建。本机目标已存在时,要么本会话 host_read 过它且之后没被改动,' +
        '要么显式传 overwrite:true,否则拒绝。' +
        SERVER_PATH_NOTE +
        HOST_PATH_NOTE,
      {
        serverPath: z.string().min(1).describe('Server 上的源文件路径(绝对路径,或相对当前工作区)'),
        hostPath: z.string().min(1).describe('用户本机目标文件的绝对路径'),
        overwrite: z.boolean().optional().describe('本机目标已存在时直接覆盖,默认 false'),
      },
      async ({ serverPath, hostPath, overwrite }) =>
        fileTool('host_upload', () =>
          copyServerFileToHost(serverPath, hostPath, overwrite === true, serverFiles, seenFiles),
        ),
    );
  }

  return server;
}
