/**
 * E8 —— oneshot 路径（runHostCommand）撞上限的行为。
 *
 * resident 与 oneshot 必须共用同一个 accumulator（审计原话：「resident/oneshot
 * 共用 8 MiB 增量 accumulator」）。旧实现是 chunk 攒数组 + close 时一次 concat +
 * 字符截断：内存随输出总量线性涨；注入的 outputCapBytes 在旧路径形同虚设
 * （结果只受 32k 字符 cap 约束,窗口不是 head/tail）。
 *
 * 判据：注入 cap=1000 时,结果长度必须与 cap 同级（head+tail 窗口）且**同时含
 * 流的头与尾**、丢中间 —— 这是 accumulator 语义,字符截断给不出来。
 */

import { tmpdir } from 'node:os';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => tmpdir() } }));

import { createHostShellHolder, runHostCommandWithCap } from '../host-exec.js';

const isWindows = process.platform === 'win32';
/** 流的头尾可区分:HEAD …(大量填充)… TAIL。 */
const emitMarked = (n: number): string =>
  isWindows
    ? `Write-Output ("HEAD" + ('a' * ${n}) + "TAIL")`
    : `printf 'HEAD%.0s' 1; printf 'a%.0s' $(seq 1 ${n}); printf 'TAIL\\n'`;
const line = (text: string): string => text.replace(/\r\n/g, '\n').trim();

describe('runHostCommand output cap', () => {
  it('lets an over-cap command finish, marks truncation, keeps exit code', async () => {
    const r = await runHostCommandWithCap({ command: emitMarked(50_000) }, 1_000);
    expect(r.truncated).toBe(true);
    expect(r.exitCode).toBe(0);
    // head/tail 窗口语义:结果与 cap 同级,而不是「整段收完再字符截断」。
    expect(r.stdout.length).toBeLessThan(5_000);
    expect(r.stdout).toContain('HEAD');
    expect(r.stdout).toContain('TAIL');
    // 省略标记在 head 与 tail 之间 —— 字符截断不会产生它。
    expect(r.stdout).toContain('...[output truncated]...');
  });

  it('returns output untouched under the cap', async () => {
    const r = await runHostCommandWithCap({ command: emitMarked(100) }, 32_000);
    expect(r.truncated).toBeUndefined();
    expect(line(r.stdout).length).toBe(108); // HEAD + 100 a + TAIL
  });

  it('marks stderr truncation independently', async () => {
    const toStderr = isWindows
      ? `[Console]::Error.WriteLine(("HEAD" + ('e' * 50000) + "TAIL"))`
      : `{ printf 'HEAD%.0s' 1; printf 'e%.0s' $(seq 1 50000); printf 'TAIL\\n'; } >&2`;
    const r = await runHostCommandWithCap({ command: toStderr }, 1_000);
    expect(r.truncated).toBe(true);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe('');
    expect(r.stderr.length).toBeLessThan(5_000);
    expect(r.stderr).toContain('TAIL');
  });
});

describe('resident shell holder applies the model-side 32k char cap', () => {
  it('caps a huge output to OUTPUT_CAP_CHARS and flags truncation', async () => {
    const holder = createHostShellHolder();
    const req = { command: emitMarked(200_000) };
    const pending = holder.run(req);
    if (pending === null) {
      // Windows cmd-only / detached / gitbash 会退回 oneshot —— 那不是本用例的对象。
      return;
    }
    const r = await pending;
    holder.close();
    // 常驻路径必须与 oneshot 同口径：字符层截到 32k（外加中间一行省略标记），
    // 而不是把 ~1MiB 的 accumulator head/tail 直接塞进 tool payload。保头留尾：
    // 命令的报错通常在末尾。
    expect(r.truncated).toBe(true);
    expect(r.stdout.length).toBeLessThanOrEqual(32_100);
    expect(r.stdout).toContain('HEAD');
    expect(r.stdout).toContain('TAIL');
  });

  it('leaves output under the cap untouched', async () => {
    const holder = createHostShellHolder();
    const pending = holder.run({ command: emitMarked(100) });
    if (pending === null) return;
    const r = await pending;
    holder.close();
    expect(r.truncated).toBeUndefined();
    expect(line(r.stdout).length).toBe(108);
  });
});
