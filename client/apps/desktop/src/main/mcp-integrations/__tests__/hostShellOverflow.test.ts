/**
 * E8 —— resident 外壳撞 8 MiB 上限时的行为（真外壳）。
 *
 * 冻结决策：超限继续排空并让命令执行完，结果标记「输出已截断」，**不终止进程**；
 * 下一条命令正常执行。对旧实现跑红：旧的 `absorb` 把 chunk 无界攒进数组、到
 * `settle` 才一次性 concat + 按字符截断 —— 上限是 32k 字符、且 `outputCapChars`
 * 传大数时内存随输出线性涨；这里用一个小 cap 常量注入验证同一条合同。
 *
 * 注意：真命令要打出几十 MB 才能撞 8 MiB，测试用小 cap（毫秒级）验证同一逻辑,
 * MAX_OUTPUT_BYTES 常量本身由 hostOutputAccumulator.test.ts 钉死为 8 MiB。
 */

import { tmpdir } from 'node:os';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => tmpdir() } }));

import { HostCommandShell, planResidentShell } from '../host-shell.js';

const isWindows = process.platform === 'win32';

const dialect = isWindows
  ? {
      /** Windows PowerShell 上稳定产生 ~N 字节 stdout 的最便宜命令。 */
      emitBytes: (n: number) => `Write-Output ('a' * ${n})`,
      echo: (text: string) => `Write-Output '${text}'`,
    }
  : {
      emitBytes: (n: number) => `printf 'a%.0s' $(seq 1 ${n}); printf '\\n'`,
      echo: (text: string) => `echo '${text}'`,
    };

function shellWithCap(capBytes: number): HostCommandShell {
  const plan = planResidentShell();
  if (!plan) throw new Error('no resident shell plan on this platform');
  // capBytes 仅供测试注入;生产构造走 MAX_OUTPUT_BYTES 默认值,见 host-shell.ts。
  return new HostCommandShell(plan, process.env, capBytes);
}

const line = (text: string): string => text.replace(/\r\n/g, '\n').trim();

describe('HostCommandShell output cap', () => {
  it('completes a command whose output exceeds the cap and marks truncation without killing the process', async () => {
    const shell = shellWithCap(1_000);
    const r = await shell.run(dialect.emitBytes(50_000), { timeoutMs: 30_000 });
    expect(r.truncated).toBe(true);
    expect(r.exitCode).toBe(0);
    // head/tail 语义：截断结果仍然有界（远小于 50k 原始输出）
    expect(r.stdout.length).toBeLessThan(50_000);
    expect(r.stdout.length).toBeGreaterThan(0);
    // 进程没被杀：下一条命令照常 —— 这是「不终止进程」判据的可观察形态。
    const next = await shell.run(dialect.echo('still-alive'), { timeoutMs: 15_000 });
    expect(line(next.stdout)).toBe('still-alive');
    expect(next.truncated).toBe(false);
    shell.close();
  });

  it('does not truncate output under the cap', async () => {
    const shell = shellWithCap(32_000);
    const r = await shell.run(dialect.emitBytes(100), { timeoutMs: 15_000 });
    expect(r.truncated).toBe(false);
    expect(line(r.stdout).length).toBe(100);
    shell.close();
  });

  it('keeps marker framing intact when a huge output precedes the marker', async () => {
    const shell = shellWithCap(1_000);
    // 大输出之后命令自己的尾部输出 + 哨兵必须仍然被正确识别（跨 chunk marker）。
    const r = await shell.run(
      isWindows
        ? `${dialect.emitBytes(50_000)}; ${dialect.echo('the-end')}`
        : `${dialect.emitBytes(50_000)}; ${dialect.echo('the-end')}`,
      { timeoutMs: 30_000 },
    );
    expect(r.truncated).toBe(true);
    expect(r.exitCode).toBe(0);
    // tail 保留窗口里能看到命令结尾而不是哨兵
    expect(r.stdout).toContain('the-end');
    expect(r.stdout).not.toMatch(/__kwork_/);
    // 外壳还活着
    const next = await shell.run(dialect.echo('ok'), { timeoutMs: 15_000 });
    expect(line(next.stdout)).toBe('ok');
    shell.close();
  });
});
