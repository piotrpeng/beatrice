/**
 * 增量游标存储的锁。
 *
 * 游标是「不重传」的唯一依据，坏掉的两种后果都不致命但都烦人：读坏当成空 ⇒ 多传一段；
 * 回退 ⇒ 同一段反复重传。这里钉住归一化与「只前进不后退」。
 */
import { describe, expect, it, vi } from 'vitest';

import {
  AutoUploadCursor,
  normalizeState,
  pruneState,
  type CursorFs,
} from '../uploadCursor';

function memoryFs(initial: string | null = null): CursorFs & { written: string[] } {
  let content = initial;
  const written: string[] = [];
  return {
    written,
    readFile: () => content,
    writeFileAtomic: (_path, data) => {
      written.push(data);
      content = data;
    },
  };
}

describe('normalizeState', () => {
  it('只收白名单文件名与有限非负整数偏移', () => {
    const state = normalizeState({
      version: 1,
      lastUploadDate: '2026-09-15',
      files: {
        'main-2026-09-15.log': 128,
        'agent-2026-09-15.ndjson': 0,
        '../evil.log': 10, // 不在白名单
        '/etc/passwd': 10, // 不在白名单
        'main-2026-09-15.log.bak': 10, // 不在白名单
        'main-2026-09-14.log': -5, // 负偏移
        'main-2026-09-13.log': Number.NaN, // 非数
      },
    });
    expect(state.files).toEqual({ 'main-2026-09-15.log': 128, 'agent-2026-09-15.ndjson': 0 });
    expect(state.lastUploadDate).toBe('2026-09-15');
  });

  it('坏形状一律回落成空（最坏只是多传一段，不丢）', () => {
    for (const bad of [null, 42, 'x', [], { files: 'nope' }, { lastUploadDate: 'not-a-date' }]) {
      const state = normalizeState(bad);
      expect(state.files).toEqual({});
      expect(state.lastUploadDate).toBe('');
    }
  });
});

describe('pruneState', () => {
  it('删掉保留期之外的条目，保留期内的留下', () => {
    const state = normalizeState({
      files: { 'main-2026-01-01.log': 1, 'main-2026-09-15.log': 2 },
    });
    const pruned = pruneState(state, '2026-09-15');
    expect(Object.keys(pruned.files)).toEqual(['main-2026-09-15.log']);
  });
});

describe('AutoUploadCursor', () => {
  it('没有文件 ⇒ 空状态，偏移缺省为 0', () => {
    const cursor = new AutoUploadCursor({ filePath: '/x', fs: memoryFs(null), warn: vi.fn() });
    expect(cursor.offsets()).toEqual({});
    expect(cursor.lastUploadDate()).toBe('');
  });

  it('坏 JSON ⇒ 当成空并告警，不抛', () => {
    const warn = vi.fn();
    const cursor = new AutoUploadCursor({ filePath: '/x', fs: memoryFs('{bad'), warn });
    expect(cursor.offsets()).toEqual({});
    expect(warn).toHaveBeenCalled();
  });

  it('markUploaded 记账并落盘', () => {
    const fs = memoryFs(null);
    const cursor = new AutoUploadCursor({ filePath: '/x', fs, warn: vi.fn() });
    cursor.markUploaded({ 'main-2026-09-15.log': 512 }, '2026-09-15');

    expect(cursor.offsets()).toEqual({ 'main-2026-09-15.log': 512 });
    expect(cursor.lastUploadDate()).toBe('2026-09-15');
    expect(JSON.parse(fs.written[0]).files['main-2026-09-15.log']).toBe(512);
  });

  it('⚠️ 只前进不后退：另一个实例推到更后面时，本次较小值不覆盖', () => {
    const fs = memoryFs(
      JSON.stringify({ version: 1, lastUploadDate: '2026-09-15', files: { 'main-2026-09-15.log': 900 } }),
    );
    const cursor = new AutoUploadCursor({ filePath: '/x', fs, warn: vi.fn() });
    cursor.markUploaded({ 'main-2026-09-15.log': 100 }, '2026-09-15');
    expect(cursor.offsets()['main-2026-09-15.log']).toBe(900);
  });

  it('落盘失败只告警，不让调用方失败', () => {
    const warn = vi.fn();
    const cursor = new AutoUploadCursor({
      filePath: '/x',
      fs: { readFile: () => null, writeFileAtomic: () => { throw new Error('EACCES'); } },
      warn,
    });
    expect(() => cursor.markUploaded({ 'main-2026-09-15.log': 1 }, '2026-09-15')).not.toThrow();
    expect(warn).toHaveBeenCalled();
  });
});
