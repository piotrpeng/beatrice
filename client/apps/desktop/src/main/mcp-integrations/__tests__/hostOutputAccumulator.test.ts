import { describe, expect, it } from 'vitest';

import { HostOutputAccumulator, MarkerFramer, MAX_OUTPUT_BYTES } from '../hostOutputAccumulator';

/**
 * E8 —— host 命令输出的 8 MiB 增量 accumulator + 增量 marker 框架（resident /
 * oneshot 共用）。
 *
 * 冻结决策：上限 8 MiB；超限继续排空并让命令执行完，结果标记「输出已截断」，
 * 不终止进程。判据（执行计划「性能结构判据」）：accumulator 内存有界、命令执行完
 * 且结果标记截断、下一条命令可正常执行。
 *
 * 结果形态选择（对应审计「读现有 32k cap 的结果形态选一个与现有消费端兼容的」）：
 * 未超限 → 全量返回；超限 → **保 head + tail、丢中间**，中间插入省略标记。
 * 消费端（模型读 {stdout, stderr, exitCode, truncated}）形状不变，且命令结尾
 * （报错最常在的地方）保得住。
 *
 * 本文件只测纯行为；进程级行为（超限后命令跑完、下一条正常）在
 * hostShellOverflow.test.ts / hostExecOverflow.test.ts 用真外壳验。
 */

describe('HostOutputAccumulator', () => {
  it('caps at 8 MiB', () => {
    expect(MAX_OUTPUT_BYTES).toBe(8 * 1024 * 1024);
  });

  it('returns small output verbatim', () => {
    const acc = new HostOutputAccumulator();
    acc.push(Buffer.from('hello\n'));
    const r = acc.result();
    expect(r.bytes).toBe(6);
    expect(r.truncated).toBe(false);
    expect(r.text.toString('utf8')).toBe('hello\n');
  });

  it('returns everything when total stays under the cap', () => {
    const acc = new HostOutputAccumulator(64);
    acc.push(Buffer.from('abcdefgh'));
    acc.push(Buffer.from('ijklmnop'));
    const r = acc.result();
    expect(r.text.toString('utf8')).toBe('abcdefghijklmnop');
    expect(r.truncated).toBe(false);
  });

  it('keeps head and tail when output exceeds the cap, marking truncation', () => {
    // cap=64：head 窗口 32 字节、tail 窗口 32 字节，中间 120 字节被丢。
    const acc = new HostOutputAccumulator(64);
    const body = 'a'.repeat(16) + 'M'.repeat(120) + 'z'.repeat(16);
    acc.push(Buffer.from(body, 'utf8'));
    const r = acc.result();
    expect(r.truncated).toBe(true);
    expect(r.bytes).toBe(body.length);
    const text = r.text.toString('utf8');
    expect(text).toContain('aaaaaaaaaaaaaaaa');
    expect(text).toContain('zzzzzzzzzzzzzzzz');
    // 中间只可能剩 head/tail 窗口里那点 M，不可能成段保留
    expect(text).not.toContain('M'.repeat(40));
    // head/tail 之间有省略标记，消费端能看出中间被丢了
    expect(text).toMatch(/\.\.\./);
  });

  it('stays bounded even when a single chunk dwarfs the cap', () => {
    // 单个 3×cap 的 chunk：内存峰值必须仍与 cap 同级，不能整块持有。
    const acc = new HostOutputAccumulator(1024);
    acc.push(Buffer.alloc(3 * 1024, 0x61));
    const r = acc.result();
    expect(r.truncated).toBe(true);
    expect(r.text.length).toBeLessThanOrEqual(1024 + 64);
  });

  it('drains chunks that arrive after the cap was exceeded', () => {
    const acc = new HostOutputAccumulator(32);
    acc.push(Buffer.alloc(64, 0x61)); // 超限
    acc.push(Buffer.from('last words', 'utf8')); // 继续排空
    const r = acc.result();
    expect(r.truncated).toBe(true);
    expect(r.text.toString('utf8').endsWith('last words')).toBe(true);
  });

  it('preserves a multibyte UTF-8 tail split across chunks', () => {
    // 「中」= 3 字节 E4 B8 AD，切在两个 chunk 之间；未超限必须原样收齐。
    const acc = new HostOutputAccumulator(4);
    const zh = Buffer.from('中', 'utf8');
    acc.push(zh.subarray(0, 2));
    acc.push(zh.subarray(2));
    const r = acc.result();
    expect(r.truncated).toBe(false);
    expect(r.text.toString('utf8')).toBe('中');
  });

  it('cuts only at UTF-8 character boundaries when truncating multibyte output', () => {
    // cap=8：head 窗口 4 字节（「中」+「文」的首字节）、tail 窗口 4 字节。
    // 两个切点都要回退/前进到字符边界，不允许吐 U+FFFD。
    const acc = new HostOutputAccumulator(8);
    acc.push(Buffer.from('中文中文中文中文', 'utf8'));
    const r = acc.result();
    expect(r.truncated).toBe(true);
    const text = r.text.toString('utf8');
    expect(text).not.toContain('\uFFFD');
    expect(text).toContain('中');
    expect(text).toContain('文');
  });

  it('never corrupts a valid UTF-8 stream split arbitrarily across chunks', () => {
    const text = 'bea中文 salida ñ 中文 end';
    const bytes = Buffer.from(text, 'utf8');
    const acc = new HostOutputAccumulator(bytes.length * 4); // 不会超限
    for (let i = 0; i < bytes.length; i += 3) {
      acc.push(bytes.subarray(i, i + 3));
    }
    const r = acc.result();
    expect(r.text.toString('utf8')).toBe(text);
    expect(r.truncated).toBe(false);
  });
});

describe('MarkerFramer', () => {
  const marker = Buffer.from('__kwork_m__', 'ascii');

  function collect(withExitCode: boolean) {
    const body: Buffer[] = [];
    const framer = new MarkerFramer(marker, { withExitCode, onBody: (b) => body.push(b) });
    return { framer, body, all: () => Buffer.concat(body).toString('utf8') };
  }

  it('feeds body bytes and excludes the marker line and its preceding newline', () => {
    const { framer, all } = collect(false);
    framer.push(Buffer.from('out-1\nout-2\n', 'utf8'));
    framer.push(Buffer.concat([Buffer.from('\n', 'ascii'), marker, Buffer.from('\n', 'ascii')]));
    expect(framer.resolved).toBe(true);
    expect(all()).toBe('out-1\nout-2\n');
  });

  it('finds a marker split across chunks without misfiring on partials', () => {
    const { framer, all } = collect(false);
    framer.push(Buffer.from('body', 'utf8'));
    framer.push(marker.subarray(0, 7));
    expect(framer.resolved).toBe(false);
    framer.push(marker.subarray(7));
    expect(framer.resolved).toBe(true);
    expect(all()).toBe('body');
  });

  it('does not mistake bytes that merely prefix the marker', () => {
    const { framer, all } = collect(false);
    framer.push(Buffer.from('__kwork_', 'ascii'));
    expect(framer.resolved).toBe(false);
    framer.push(Buffer.from('X is not the marker\n', 'ascii'));
    expect(framer.resolved).toBe(false);
    framer.push(Buffer.concat([Buffer.from('\n', 'ascii'), marker, Buffer.from('\n', 'ascii')]));
    expect(framer.resolved).toBe(true);
    expect(all()).toBe('__kwork_X is not the marker\n');
  });

  it('parses the exit code that follows the stdout marker', () => {
    const { framer, all } = collect(true);
    framer.push(Buffer.from('output\n', 'utf8'));
    framer.push(
      Buffer.concat([Buffer.from('\n', 'ascii'), marker, Buffer.from('3\n', 'ascii')]),
    );
    expect(framer.resolved).toBe(true);
    expect(framer.exitCode).toBe(3);
    expect(all()).toBe('output\n');
  });

  it('waits for the exit code when the chunk boundary lands right after the marker', () => {
    const { framer, all } = collect(true);
    framer.push(Buffer.concat([Buffer.from('\n', 'ascii'), marker]));
    expect(framer.resolved).toBe(false);
    framer.push(Buffer.from('0\n', 'ascii'));
    expect(framer.resolved).toBe(true);
    expect(framer.exitCode).toBe(0);
    expect(all()).toBe('');
  });

  it('reports a null exit code when the digits never arrive before the newline', () => {
    const { framer } = collect(true);
    framer.push(Buffer.concat([marker, Buffer.from('\n', 'ascii')]));
    expect(framer.resolved).toBe(true);
    expect(framer.exitCode).toBeNull();
  });

  it('drops whatever comes after the marker line', () => {
    const { framer, all } = collect(false);
    framer.push(Buffer.from('body\n', 'utf8'));
    framer.push(
      Buffer.concat([marker, Buffer.from('\n', 'ascii'), Buffer.from('POST-MARKER\n', 'ascii')]),
    );
    expect(framer.resolved).toBe(true);
    framer.push(Buffer.from('even more\n', 'ascii'));
    expect(all()).toBe('body');
  });
});
