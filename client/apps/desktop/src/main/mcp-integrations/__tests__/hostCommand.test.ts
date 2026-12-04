/**
 * runHostCommand —— 真的把命令跑起来的那条一次性路径(detached 与 gitbash 仍然
 * 走它,其余走 host-shell.ts 的常驻外壳)。
 *
 * 单独一个文件的原因:hostExec.test.ts 为了在 Linux 上假装 win32,给
 * shellResolver 上了返回假路径的 mock。真跑命令的用例不能待在那个 mock 底下 ——
 * 在真实 Windows 上它会让 spawn 去开 `C:\fake\pwsh.exe`,四条用例一起 ENOENT。
 * 这里不 mock 任何东西,用哪个外壳由本机实际情况决定。
 */

import { tmpdir } from 'node:os';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => tmpdir() } }));

import { runHostCommand } from '../host-exec.js';

const isWindows = process.platform === 'win32';
/** `cat` 在 PowerShell 里是 Get-Content 的别名,不带参数读不到 stdin。 */
const catStdin = isWindows ? '$input' : 'cat';

describe('runHostCommand', () => {
  it('returns stdout and exit code 0', async () => {
    const r = await runHostCommand({ command: 'echo kwork' });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain('kwork');
  });

  it('reports a non-zero exit code as data, not as a thrown error', async () => {
    const r = await runHostCommand({ command: 'exit 3' });
    expect(r.exitCode).toBe(3);
  });

  it('pipes input to stdin', async () => {
    const r = await runHostCommand({ command: catStdin, input: 'from-stdin' });
    expect(r.stdout).toContain('from-stdin');
  });

  it('kills a command that outruns its timeout', async () => {
    const r = await runHostCommand({ command: 'sleep 5', timeoutMs: 300 });
    expect(r.exitCode).not.toBe(0);
  });

  it('detached returns a pid without waiting for the command', async () => {
    const r = await runHostCommand({ command: 'sleep 5', detached: true });
    expect(r.detached).toBe(true);
    expect(typeof r.pid).toBe('number');
    if (r.pid) {
      try {
        process.kill(r.pid);
      } catch {
        // 已经退了,不影响本用例要验的东西
      }
    }
  });
});
