/**
 * host-shell —— kwork_host 的常驻外壳:一条命令一次写入,而不是一个新进程。
 *
 * 为什么值得:在用户机器上实测(Windows PowerShell 5.1,同机无网络因素),
 * `spawn` 一个新外壳跑一条空命令 252ms,写进已经开着的外壳 3ms —— 84 倍,
 * 而桌面到 Server 的 RTT 只有 1.2ms。慢的从来不是链路,是每次都重开一个外壳。
 *
 * 第二个收益是状态。一次性 spawn 意味着上一条命令 `cd` 过去的目录、`$env:`
 * 设的变量、激活的虚拟环境,下一条全部作废,模型只能每条都重做一遍环境准备。
 * 常驻之后这些都跨调用有效,和本机 Bash 工具同语义。
 *
 * 两种外壳的喂法不一样,原因是实测出来的:
 *
 * - PowerShell 的 `-Command -` **按行执行 stdin**,跨行的 `try { … }` 根本不
 *   成立。所以每条命令必须压成一个物理行,用户命令本身 base64 塞进去再
 *   `Invoke-Expression` —— 顺带把引号转义问题一并消掉。用 Invoke-Expression
 *   而不是 `& ([ScriptBlock]::Create(…))`:后者是子作用域,`$x = 1` 不跨命令,
 *   不像一个真的外壳。代价是命令里显式调 `Write-Error` 时,PowerShell 会把
 *   调用行(也就是我们那条 base64 包装)回显进 stderr;原生命令的 stderr 与
 *   普通 cmdlet 报错都不受影响,已实测确认。
 * - POSIX 的 sh 正常读整个流,直接喂多行即可。
 *
 * 定界:每条命令带一个随机 id 的哨兵,stdout 那份捎带退出码,stderr 那份单独
 * 发,两边都到齐才算跑完 —— 否则两个流谁先到是没有保证的。哨兵是 ASCII,所以
 * 在**字节**里找,不在解码后的文本里找:多字节字符可能被切在两个 chunk 之间,
 * 边界上解码正是 HostOutputAccumulator / MarkerFramer 要避免的事 —— 匹配是增量
 * KMP,每 chunk 只扫新字节,不再把历史输出整段 concat 后 indexOf。
 *
 * 输出上限:8 MiB(resident 与 oneshot 共用 HostOutputAccumulator,见
 * hostOutputAccumulator.ts)。超限**继续排空**让命令执行完,结果保 head/tail
 * 丢中间并标记 truncated —— 不终止进程,外壳状态(cd / 环境变量)照常保留。
 *
 * 中断:没有 pty 就没有 ^C。命令超时只能连外壳一起杀掉,下次调用重开 —— 丢掉
 * 外壳状态换取「每条命令都在同一个外壳里」,这个取舍与 kwork_ssh 一致。
 */

import { spawn, type ChildProcess } from 'node:child_process';

import { decodeOutputBuffer } from '../commands/decodeOutput.js';
import { createLogger } from '../logger.js';
import { resolveShellById } from '../terminal/shellResolver.js';
import { HostOutputAccumulator, MarkerFramer, MAX_OUTPUT_BYTES } from './hostOutputAccumulator.js';

const log = createLogger('mcp/host-shell');

/** 闲置这么久就关掉,不在用户机器上白留一个进程。 */
const IDLE_MS = 5 * 60_000;

export type ResidentFamily = 'powershell' | 'posix';

export interface ResidentPlan {
  file: string;
  args: string[];
  /** 回给模型的外壳名,与一次性路径同口径。 */
  shell: 'pwsh' | 'powershell' | 'sh';
  family: ResidentFamily;
}

/**
 * 常驻外壳的启动计划,拿不到就返回 null(调用方退回一次性 spawn)。
 *
 * 只认 PowerShell 与 POSIX sh。cmd 不做常驻:它没有「读 stdin 当脚本」的干净
 * 模式,而且它本来就只要 12ms 一次,常驻省不下什么。
 */
export function planResidentShell(): ResidentPlan | null {
  if (process.platform !== 'win32') {
    return { file: '/bin/sh', args: [], shell: 'sh', family: 'posix' };
  }
  const psArgs = ['-NoProfile', '-NonInteractive', '-Command', '-'];
  const pwsh = resolveShellById('pwsh');
  if (pwsh) return { file: pwsh.command, args: psArgs, shell: 'pwsh', family: 'powershell' };
  const powershell = resolveShellById('powershell');
  if (powershell) {
    return { file: powershell.command, args: psArgs, shell: 'powershell', family: 'powershell' };
  }
  return null;
}

export interface ResidentRunResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  truncated: boolean;
  /** 这条命令跑在重开的外壳里(之前那条被回收了),上次的目录和变量已丢失。 */
  shellReset?: true;
}

interface Pending {
  marker: Buffer;
  stdout: HostOutputAccumulator;
  stderr: HostOutputAccumulator;
  stdoutFramer: MarkerFramer | null;
  stderrFramer: MarkerFramer | null;
  stdoutDone: boolean;
  stderrDone: boolean;
  exitCode: number | null;
  resolve(result: ResidentRunResult): void;
  reject(err: Error): void;
  timer: NodeJS.Timeout | null;
  discard: boolean;
}

function newMarker(): string {
  return `__kwork_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}__`;
}

/** shell 单引号转义,给 POSIX 的 `cd` 用。 */
function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** PowerShell 单引号转义,给 `Set-Location` 用。 */
function psQuote(value: string): string {
  return `'${value.replace(/'/g, `''`)}'`;
}

/**
 * 收流。每个流一个 HostOutputAccumulator（8 MiB 上限,超限保 head/tail 丢中间、
 * 继续排空）+ 一个 MarkerFramer（增量 KMP 哨兵匹配,stdout 侧带退出码）。
 * framer 命中哨兵即记 done;两边都 done 才结算 —— 结算本身经 pending 的钩子
 * 回到实例（清 pending、重新 armIdle）。
 */
function wireStream(
  pending: Pending,
  stream: 'stdout' | 'stderr',
  onSettled: (pending: Pending) => void,
): { absorb(chunk: Buffer): void } {
  const accumulator = stream === 'stdout' ? pending.stdout : pending.stderr;
  const framer = new MarkerFramer(pending.marker, {
    withExitCode: stream === 'stdout',
    onBody: (body) => accumulator.push(body),
  });
  if (stream === 'stdout') pending.stdoutFramer = framer;
  else pending.stderrFramer = framer;
  return {
    absorb(chunk: Buffer): void {
      if (pending.stdoutDone && pending.stderrDone) return;
      framer.push(chunk);
      if (framer.resolved) {
        if (stream === 'stdout') {
          pending.exitCode = framer.exitCode;
          pending.stdoutDone = true;
        } else {
          pending.stderrDone = true;
        }
        if (pending.stdoutDone && pending.stderrDone) {
          // 哨兵行之后另一条流可能还有残留 —— 它们属于下一轮分隔残留,
          // 不属于本命令;这里直接停表结算。
          if (pending.timer) clearTimeout(pending.timer);
          onSettled(pending);
          settle(pending);
        }
      }
    },
  };
}

function settle(pending: Pending): void {
  if (pending.timer) clearTimeout(pending.timer);
  const stdout = pending.stdout.result();
  const stderr = pending.stderr.result();
  pending.resolve({
    stdout: pending.discard ? '' : decodeOutputBuffer(stdout.text),
    stderr: pending.discard ? '' : decodeOutputBuffer(stderr.text),
    exitCode: pending.exitCode,
    truncated: pending.discard || stdout.truncated || stderr.truncated,
  });
}

export class HostCommandShell {
  private child: ChildProcess | null = null;
  private starting: Promise<ChildProcess> | null = null;
  private pending: Pending | null = null;
  /** 上一次被要求的起始目录;只有它变了才发 cd。 */
  private baseCwd: string | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  /** 开过至少一次外壳;之后再新开就是「重置」。 */
  private everStarted = false;

  constructor(
    private readonly plan: ResidentPlan,
    private readonly env: NodeJS.ProcessEnv,
    /** 输出上限字节;缺省 = MAX_OUTPUT_BYTES(8 MiB)。测试注入小上限用。 */
    private readonly outputCapBytes: number = MAX_OUTPUT_BYTES,
  ) {}

  get shellName(): ResidentPlan['shell'] {
    return this.plan.shell;
  }

  /** 排队执行:一条外壳一次只能跑一条命令,与本机 Bash 工具同语义。 */
  run(
    command: string,
    opts: { cwd?: string; input?: string; timeoutMs: number },
  ): Promise<ResidentRunResult> {
    const mine = this.queue.then(() => this.dispatchWithShell(command, opts));
    this.queue = mine.then(
      () => undefined,
      () => undefined,
    );
    return mine;
  }

  private async dispatchWithShell(
    command: string,
    opts: { cwd?: string; input?: string; timeoutMs: number },
  ): Promise<ResidentRunResult> {
    const reset = this.everStarted && !(this.child && !this.child.killed);
    const child = await this.start();
    this.everStarted = true;
    const result = await this.dispatch(child, command, opts);
    return reset ? { ...result, shellReset: true } : result;
  }

  private start(): Promise<ChildProcess> {
    if (this.child && !this.child.killed) return Promise.resolve(this.child);
    if (this.starting) return this.starting;

    this.starting = new Promise<ChildProcess>((resolve, reject) => {
      const child = spawn(this.plan.file, this.plan.args, {
        env: this.env,
        windowsHide: true,
        // POSIX 下给独立进程组,超时才能整组杀(见 killTree 的同款理由)。
        detached: process.platform !== 'win32',
      });
      child.stdout?.on('data', (chunk: Buffer) => this.absorb(chunk, 'stdout'));
      child.stderr?.on('data', (chunk: Buffer) => this.absorb(chunk, 'stderr'));
      const dropped = (): void => {
        // A killed shell's `close` arrives after we have already moved on —
        // possibly after the next command started on a fresh shell. Only the
        // current shell may fail the current command, or a timeout would take
        // the innocent command behind it down too.
        if (this.child !== child) return;
        this.child = null;
        this.baseCwd = null;
        this.failPending(
          new Error(
            'the host shell exited before the command finished (a bare `exit` in the command will do this). A fresh shell opens on the next call; its working directory and exported variables are gone.',
          ),
        );
      };
      child.on('close', dropped);
      child.on('error', (err) => {
        this.child = null;
        reject(err instanceof Error ? err : new Error(String(err)));
      });
      this.child = child;

      if (this.plan.family === 'powershell') {
        // 与一次性路径的 wrapForPowerShell 同口径,只是这里只设一次。
        child.stdin?.write(
          '[Console]::OutputEncoding = [Text.Encoding]::UTF8; $OutputEncoding = [Text.Encoding]::UTF8\n',
        );
      }
      // 先跑一条空命令,把外壳启动时可能吐的东西(banner / profile 残留)吃掉,
      // 否则它会变成第一条真命令的 stdout。
      this.dispatch(child, this.plan.family === 'powershell' ? '$null' : ':', {
        timeoutMs: 20_000,
        discard: true,
      }).then(
        () => resolve(child),
        (err) => reject(err instanceof Error ? err : new Error(String(err))),
      );
    }).finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  /** 组装一条命令的完整载荷。两种外壳的差异全部收敛在这里。 */
  private payload(
    marker: string,
    command: string,
    opts: { cwd?: string; input?: string },
  ): string {
    const sendCd = opts.cwd && opts.cwd !== this.baseCwd ? opts.cwd : null;
    if (sendCd) this.baseCwd = sendCd;

    if (this.plan.family === 'powershell') {
      const b64 = (text: string): string => Buffer.from(text, 'utf8').toString('base64');
      const parts: string[] = [];
      if (sendCd) parts.push(`Set-Location ${psQuote(sendCd)}`);
      parts.push('$global:LASTEXITCODE = 0');
      parts.push(
        `$__bea_src = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String("${b64(command)}"))`,
      );
      if (opts.input === undefined) {
        parts.push(
          'try { Invoke-Expression $__bea_src } catch { [Console]::Error.WriteLine($_.Exception.Message); $global:LASTEXITCODE = 1 }',
        );
      } else {
        // 有 stdin 时只能走 ScriptBlock —— 管道要有个能接的东西。子作用域的
        // 代价只落在这条命令上(局部变量不留存),cd 与 $env: 仍然是会话级的。
        parts.push(
          `$__bea_in = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String("${b64(opts.input)}"))`,
        );
        parts.push(
          'try { $__bea_in | & ([ScriptBlock]::Create($__bea_src)) } catch { [Console]::Error.WriteLine($_.Exception.Message); $global:LASTEXITCODE = 1 }',
        );
      }
      parts.push('$__bea_rc = $(if ($null -eq $LASTEXITCODE) { 0 } else { $LASTEXITCODE })');
      parts.push('[Console]::Out.WriteLine("")');
      parts.push(`[Console]::Out.WriteLine("${marker}" + $__bea_rc)`);
      parts.push('[Console]::Error.WriteLine("")');
      parts.push(`[Console]::Error.WriteLine("${marker}")`);
      // 必须是一个物理行:`-Command -` 逐行执行 stdin。
      return `${parts.join('; ')}\n`;
    }

    const lines: string[] = [];
    if (sendCd) lines.push(`cd ${shQuote(sendCd)}`);
    // `{ …\n}` 是分组不是子 shell,所以 cd / export 留在这条外壳上;重定向是为了
    // 让读 stdin 的命令别把后面的哨兵行吃掉。
    lines.push('{');
    lines.push(command);
    if (opts.input === undefined) {
      lines.push('} < /dev/null');
    } else {
      const eof = `${marker}_stdin`;
      lines.push(`} <<'${eof}'`);
      lines.push(opts.input.endsWith('\n') ? opts.input.slice(0, -1) : opts.input);
      lines.push(eof);
    }
    lines.push('__bea_rc=$?');
    lines.push(`printf '\\n%s%s\\n' '${marker}' "$__bea_rc"`);
    lines.push(`printf '\\n%s\\n' '${marker}' >&2`);
    return `${lines.join('\n')}\n`;
  }

  private dispatch(
    child: ChildProcess,
    command: string,
    opts: { cwd?: string; input?: string; timeoutMs: number; discard?: boolean },
  ): Promise<ResidentRunResult> {
    const marker = newMarker();
    return new Promise<ResidentRunResult>((resolve, reject) => {
      const pending: Pending = {
        marker: Buffer.from(marker, 'ascii'),
        stdout: new HostOutputAccumulator(this.outputCapBytes),
        stderr: new HostOutputAccumulator(this.outputCapBytes),
        stdoutFramer: null,
        stderrFramer: null,
        stdoutDone: false,
        stderrDone: false,
        exitCode: null,
        resolve,
        reject,
        timer: null,
        discard: opts.discard === true,
      };
      this.pending = pending;
      this.stdoutAbsorb = wireStream(pending, 'stdout', (p) => this.onPendingSettled(p));
      this.stderrAbsorb = wireStream(pending, 'stderr', (p) => this.onPendingSettled(p));

      pending.timer = setTimeout(() => {
        // Decide the outcome first, then tear down: killing the shell fires its
        // `close`, and that handler would otherwise claim this command with a
        // "shell exited" error that hides the real reason.
        this.failPending(
          new Error(
            `command exceeded ${opts.timeoutMs}ms on the host machine (the shell was reset, so its working directory and exported variables are gone)`,
          ),
        );
        this.dropShell();
      }, opts.timeoutMs);
      pending.timer.unref?.();

      child.stdin?.write(this.payload(marker, command, opts));
    });
  }

  /** 本条命令的收流器;dispatch 时重建。absorb 里的判空仍保留(外壳被杀后残留 chunk)。 */
  private stdoutAbsorb: { absorb(chunk: Buffer): void } | null = null;
  private stderrAbsorb: { absorb(chunk: Buffer): void } | null = null;

  /** 命令结算时清实例状态(与旧 settle 的前半一致)。 */
  private onPendingSettled(_pending: Pending): void {
    this.pending = null;
    this.stdoutAbsorb = null;
    this.stderrAbsorb = null;
    this.armIdle();
  }

  private absorb(chunk: Buffer, stream: 'stdout' | 'stderr'): void {
    const sink = stream === 'stdout' ? this.stdoutAbsorb : this.stderrAbsorb;
    sink?.absorb(chunk);
  }

  private failPending(err: Error): void {
    const pending = this.pending;
    if (!pending) return;
    if (pending.timer) clearTimeout(pending.timer);
    this.pending = null;
    pending.reject(err);
  }

  private armIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.dropShell(), IDLE_MS);
    this.idleTimer.unref?.();
  }

  private dropShell(): void {
    const child = this.child;
    this.child = null;
    this.baseCwd = null;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (!child?.pid) return;
    try {
      // 整棵树,不只是外壳自己 —— 卡住的往往是它的子进程。
      if (process.platform === 'win32') {
        spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
      } else {
        process.kill(-child.pid, 'SIGKILL');
      }
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        /* 已经没了 */
      }
    }
    log.info('resident host shell closed', { shell: this.plan.shell });
  }

  close(): void {
    this.dropShell();
    this.failPending(new Error('host shell closed'));
  }
}
