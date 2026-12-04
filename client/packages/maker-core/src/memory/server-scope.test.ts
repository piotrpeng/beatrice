import { describe, expect, it } from 'vitest';

import { buildMemoryScopeKey, isServerMemoryScopeKey, memoryScopeWorkdir } from './storage.js';

describe('isServerMemoryScopeKey', () => {
  it('AWB 项目与 ssh:// 项目的分区在 Server', () => {
    expect(isServerMemoryScopeKey(buildMemoryScopeKey('awb://ws', 'awb'))).toBe(true);
    expect(isServerMemoryScopeKey(buildMemoryScopeKey('ssh://box/srv/app', 'box'))).toBe(true);
    expect(isServerMemoryScopeKey(buildMemoryScopeKey('ssh://box/srv/app', 'awb'))).toBe(true);
    // remoteHostId 缺省时键就是裸 workdir
    expect(isServerMemoryScopeKey('awb://ws')).toBe(true);
    expect(isServerMemoryScopeKey('ssh://box/srv/app')).toBe(true);
  });

  it('本机目录与桌面直连的 SSH 远端仍在本机', () => {
    expect(isServerMemoryScopeKey('/home/me/proj')).toBe(false);
    expect(isServerMemoryScopeKey('E:\\work\\proj')).toBe(false);
    expect(isServerMemoryScopeKey(buildMemoryScopeKey('/home/me/proj', 'prod'))).toBe(false);
    // 路径里出现 awb:// 字样不算
    expect(isServerMemoryScopeKey(buildMemoryScopeKey('/x/awb://y', 'prod'))).toBe(false);
  });

  it('memoryScopeWorkdir 取回键里的工作目录', () => {
    expect(memoryScopeWorkdir(buildMemoryScopeKey('ssh://box/srv', 'box'))).toBe('ssh://box/srv');
    expect(memoryScopeWorkdir(buildMemoryScopeKey('awb://ws/sub', 'awb'))).toBe('awb://ws/sub');
    expect(memoryScopeWorkdir('awb://ws')).toBe('awb://ws');
    expect(memoryScopeWorkdir('ssh://box/srv')).toBe('ssh://box/srv');
    expect(memoryScopeWorkdir('/home/me')).toBe('/home/me');
  });
});
