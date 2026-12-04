/**
 * chatFile.test.ts — 聊天文件远程取回编排(chat-file.ts)契约。
 * ---------------------------------------------------------------------------
 * 锁四件事:
 *  1. toWorkdirRel 的 POSIX / Windows 两风格换算与 `..` 逃逸拒绝;
 *  2. ssh:workdir 内走 stat + fetchBigFile,workdir 外走绝对路径通道
 *     (statOutside / fetchOutside),只有远端说不在范围内才 OUTSIDE_SCOPE;
 *  3. device:workdir 内走 deviceStat + fetchBigFile,workdir 外走 media:fetch
 *     任意绝对路径通道落缓存;
 *  4. 失败语义:stat 失败 → NOT_FOUND;取回失败 → stale 兜底命中回历史副本
 *     (stale:true),miss 回 FETCH_FAILED。
 */
// Modified by the Kwork project.
import os from 'node:os';

import { describe, expect, it, vi } from 'vitest';

// chat-file 经 ssh-media 传递依赖 electron / SSH pool 的模块链,单测全走注入,
// 这里把生产默认依赖链切断(同 sshMedia.test.ts)。
vi.mock('electron', () => ({
  protocol: { handle: vi.fn(), registerSchemesAsPrivileged: vi.fn() },
  app: { getPath: () => os.tmpdir(), getAppPath: () => os.tmpdir() },
}));
vi.mock('../remote-deps.js', () => ({ getRemoteFileBrowser: vi.fn() }));
vi.mock('../../logger', () => ({
  createLogger: () => ({ trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import {
  buildDevicePathUrl,
  fetchChatFile,
  statChatFile,
  toWorkdirRel,
  type ChatFileDeps,
} from '../chat-file';

function makeDeps(overrides: Partial<ChatFileDeps> = {}): ChatFileDeps {
  return {
    sshStat: vi.fn().mockResolvedValue({ type: 'file', size: 10, mtimeMs: 1000 }),
    deviceStat: vi.fn().mockResolvedValue({ type: 'file', size: 10, mtimeMs: 1000 }),
    statOutside: vi.fn().mockResolvedValue({ type: 'file', size: 7, mtimeMs: 2000 }),
    fetchOutside: vi.fn().mockResolvedValue('/cache/outside.bin'),
    fetchBigFile: vi.fn().mockResolvedValue('/cache/copy.bin'),
    deviceMediaFetch: vi.fn().mockResolvedValue({ ossKey: 'k1', size: 20 }),
    downloadToFile: vi.fn().mockResolvedValue(undefined),
    removeRemote: vi.fn(),
    fetchToCache: vi.fn(async (_id, executor) => {
      await executor('/cache/tmp.part', () => undefined);
      return '/cache/out.bin';
    }) as unknown as ChatFileDeps['fetchToCache'],
    findStale: vi.fn().mockResolvedValue(null),
    cacheEndpointId: (origin) =>
      origin.kind === 'ssh' && origin.remoteHostId === 'awb'
        ? 'awb:profile-a'
        : origin.kind === 'ssh'
          ? origin.remoteHostId
          : origin.deviceId,
    ...overrides,
  };
}

const noop = () => undefined;

describe('toWorkdirRel', () => {
  it('POSIX:workdir 内出相对路径,外/逃逸/自身 → null', () => {
    expect(toWorkdirRel('/w/proj', '/w/proj/a/b.txt')).toBe('a/b.txt');
    expect(toWorkdirRel('/w/proj/', '/w/proj/a.txt')).toBe('a.txt');
    expect(toWorkdirRel('/w/proj', '/w/other/a.txt')).toBeNull();
    expect(toWorkdirRel('/w/proj', '/w/proj/../up.txt')).toBeNull();
    expect(toWorkdirRel('/w/proj', '/w/proj')).toBeNull();
    // 前缀相似但不同目录不误判
    expect(toWorkdirRel('/w/proj', '/w/proj2/a.txt')).toBeNull();
  });

  it('`.` 段归一:`/w/./a` 与 `/w/a` 同形(chip join 会保留 ./ 前缀)', () => {
    expect(toWorkdirRel('/w/proj', '/w/proj/./Skills/a.md')).toBe('Skills/a.md');
    expect(toWorkdirRel('C:\\w', 'C:\\w\\.\\a.txt')).toBe('a.txt');
  });

  it('Windows:大小写不敏感前缀 + 反斜杠归一,输出 POSIX 相对路径', () => {
    expect(toWorkdirRel('C:\\Users\\me\\proj', 'C:\\Users\\me\\proj\\out\\a.png')).toBe('out/a.png');
    expect(toWorkdirRel('c:/users/me/proj', 'C:\\USERS\\ME\\PROJ\\a.txt')).toBe('a.txt');
    expect(toWorkdirRel('C:\\w', 'D:\\w\\a.txt')).toBeNull();
    expect(toWorkdirRel('C:\\w', 'C:\\w\\..\\a.txt')).toBeNull();
    // 风格不匹配(POSIX workdir + Windows 路径)→ null
    expect(toWorkdirRel('/w', 'C:\\w\\a.txt')).toBeNull();
  });

  it('AWB:awb://workspace / bare name + Server abs path → workspace rel', () => {
    const abs = '/data/operators/alice/workspaces/default/项目总结.md';
    expect(toWorkdirRel('awb://default', abs)).toBe('项目总结.md');
    expect(toWorkdirRel('default', abs)).toBe('项目总结.md');
    expect(toWorkdirRel('awb://default', '/data/operators/alice/workspaces/default/docs/a.md')).toBe(
      'docs/a.md',
    );
    // already relative
    expect(toWorkdirRel('awb://default', '项目总结.md')).toBe('项目总结.md');
    // resolveToolFilePath join form
    expect(toWorkdirRel('awb://default', 'awb://default/项目总结.md')).toBe('项目总结.md');
    expect(toWorkdirRel('awb://default', 'awb://default/docs/a.md')).toBe('docs/a.md');
    // other workspace / escape / root → null
    expect(toWorkdirRel('awb://default', '/data/operators/alice/workspaces/other/a.md')).toBeNull();
    expect(toWorkdirRel('awb://default', '/data/operators/alice/workspaces/default/../secret')).toBeNull();
    expect(toWorkdirRel('awb://default', '/data/operators/alice/workspaces/default')).toBeNull();
    expect(toWorkdirRel('awb://default', 'awb://other/a.md')).toBeNull();
    // operator HOME 里的文件不在任何 workspace 内 → 走 workdir 外分支
    expect(
      toWorkdirRel('awb://default', '/data/operators/alice/home/.claude/skills/foo/SKILL.md'),
    ).toBeNull();
  });

  it('SSH 项目:ssh://host/dir workdir + 远端裸绝对路径 → 项目内相对路径', () => {
    expect(toWorkdirRel('ssh://web-1/srv/app', '/srv/app/conf/a.yml')).toBe('conf/a.yml');
    expect(toWorkdirRel('ssh://web-1/srv/app/', '/srv/app/a.txt')).toBe('a.txt');
    expect(toWorkdirRel('ssh://web-1/srv/app', '/srv/app/./a.txt')).toBe('a.txt');
    // join 回 scheme 形态(resolveToolFilePath)
    expect(toWorkdirRel('ssh://web-1/srv/app', 'ssh://web-1/srv/app/a.txt')).toBe('a.txt');
    // 项目目录外 / 别的主机 / 逃逸 / 目录自身 → null(交给 workdir 外分支)
    expect(toWorkdirRel('ssh://web-1/srv/app', '/etc/nginx/nginx.conf')).toBeNull();
    expect(toWorkdirRel('ssh://web-1/srv/app', 'ssh://web-2/srv/app/a.txt')).toBeNull();
    expect(toWorkdirRel('ssh://web-1/srv/app', '/srv/app/../secret')).toBeNull();
    expect(toWorkdirRel('ssh://web-1/srv/app', '/srv/app')).toBeNull();
    // 前缀相似但不同目录不误判
    expect(toWorkdirRel('ssh://web-1/srv/app', '/srv/app2/a.txt')).toBeNull();
  });
});

describe('statChatFile / fetchChatFile — AWB workdir (ssh origin + awb://)', () => {
  const origin = { kind: 'ssh', remoteHostId: 'awb' } as const;
  const abs = '/data/operators/alice/workspaces/default/项目总结.md';

  it('stat: awb:// workdir 内出 file,不因 toWorkdirRel null 变 nonfile', async () => {
    const deps = makeDeps({
      sshStat: vi.fn().mockResolvedValue({ type: 'file', size: 42, mtimeMs: 1000 }),
    });
    await expect(statChatFile({ origin, workdir: 'awb://default', absPath: abs }, deps)).resolves.toBe(
      'file',
    );
    expect(deps.sshStat).toHaveBeenCalledWith('awb', 'awb://default', '项目总结.md');
  });

  it('fetch: awb:// workdir 内走 sshStat + fetchBigFile(rel=basename)', async () => {
    const deps = makeDeps();
    const res = await fetchChatFile(
      { origin, workdir: 'awb://default', absPath: abs },
      noop,
      deps,
    );
    expect(res).toEqual({ ok: true, cachePath: '/cache/copy.bin', stale: false, size: 10 });
    expect(deps.sshStat).toHaveBeenCalledWith('awb', 'awb://default', '项目总结.md');
    expect(deps.fetchBigFile).toHaveBeenCalledWith(
      expect.objectContaining({
        workdir: 'awb://default',
        relPath: '项目总结.md',
        remoteHostId: 'awb',
      }),
      noop,
      undefined,
    );
  });

  it('uses the profile endpoint fingerprint for AWB stale-cache lookup', async () => {
    const linkDown = Object.assign(new Error('channel closed'), { code: 'CHANNEL_CLOSED' });
    const deps = makeDeps({
      sshStat: vi.fn().mockRejectedValue(linkDown),
      findStale: vi.fn().mockResolvedValue('/cache/profile-a-old.md'),
    });

    await expect(
      fetchChatFile({ origin, workdir: 'awb://default', absPath: abs }, noop, deps),
    ).resolves.toEqual({
      ok: true,
      cachePath: '/cache/profile-a-old.md',
      stale: true,
      size: -1,
    });
    expect(deps.findStale).toHaveBeenCalledWith({
      transport: 'ssh',
      endpointId: 'awb:profile-a',
      workdir: 'awb://default',
      relPath: '项目总结.md',
    });
  });

  it('工作区之外但仍在个人目录内(~/.claude/skills):照常 stat + 取回', async () => {
    const skill = '/data/operators/alice/home/.claude/skills/foo/SKILL.md';
    const deps = makeDeps();
    const res = await fetchChatFile({ origin, workdir: 'awb://default', absPath: skill }, noop, deps);
    expect(res).toEqual({ ok: true, cachePath: '/cache/outside.bin', stale: false, size: 7 });
    expect(deps.statOutside).toHaveBeenCalledWith(origin, 'awb://default', skill);
    expect(deps.sshStat).not.toHaveBeenCalled();
    expect(await statChatFile({ origin, workdir: 'awb://default', absPath: skill }, deps)).toBe('file');
  });

  it('别的 operator / state 运行时目录:Server 拒绝 → OUTSIDE_SCOPE,chip 不点亮', async () => {
    const deps = makeDeps({ statOutside: vi.fn().mockResolvedValue(null) });
    const other = '/data/operators/bob/home/notes.txt';
    expect(await fetchChatFile({ origin, workdir: 'awb://default', absPath: other }, noop, deps)).toEqual({
      ok: false,
      code: 'OUTSIDE_SCOPE',
    });
    expect(await statChatFile({ origin, workdir: 'awb://default', absPath: other }, deps)).toBe('nonfile');
  });
});

describe('statChatFile / fetchChatFile — SSH 项目(ssh://host/dir)', () => {
  const origin = { kind: 'ssh', remoteHostId: 'web-1' } as const;
  const workdir = 'ssh://web-1/srv/app';

  it('POSIX SSH 项目里的 Windows 文件示例不触发跨项目 stat 或下载', async () => {
    const deps = makeDeps();
    const args = { origin, workdir, absPath: 'C:/docs/test.md' };
    expect(await statChatFile(args, deps)).toBe('nonfile');
    expect(await fetchChatFile(args, noop, deps)).toEqual({ ok: false, code: 'OUTSIDE_SCOPE' });
    expect(deps.statOutside).not.toHaveBeenCalled();
  });

  it('节点明确拒绝路径格式时结束重查', async () => {
    const deps = makeDeps();
    const error = Object.assign(new Error('remote path must be absolute'), { code: 'bad_params' });
    vi.mocked(deps.statOutside).mockRejectedValueOnce(error);
    expect(await statChatFile({ origin, workdir, absPath: '/~/doc' }, deps)).toBe('nonfile');
  });

  it('远程文件服务明确返回路径不存在时结束重查', async () => {
    const deps = makeDeps();
    vi.mocked(deps.sshStat).mockRejectedValueOnce(new Error('remote file not found: /srv/app/a.txt'));
    expect(await statChatFile({ origin, workdir, absPath: '/srv/app/a.txt' }, deps)).toBe('nonfile');
  });

  it('项目目录内:走 workdir 相对链路(与侧边栏共用缓存桶)', async () => {
    const deps = makeDeps();
    const res = await fetchChatFile({ origin, workdir, absPath: '/srv/app/conf/a.yml' }, noop, deps);
    expect(res).toEqual({ ok: true, cachePath: '/cache/copy.bin', stale: false, size: 10 });
    expect(deps.sshStat).toHaveBeenCalledWith('web-1', workdir, 'conf/a.yml');
    expect(deps.statOutside).not.toHaveBeenCalled();
  });

  it('项目目录外(Claude 改的系统配置):走绝对路径通道', async () => {
    const deps = makeDeps();
    const res = await fetchChatFile({ origin, workdir, absPath: '/etc/nginx/nginx.conf' }, noop, deps);
    expect(res).toEqual({ ok: true, cachePath: '/cache/outside.bin', stale: false, size: 7 });
    expect(deps.statOutside).toHaveBeenCalledWith(origin, workdir, '/etc/nginx/nginx.conf');
    expect(deps.sshStat).not.toHaveBeenCalled();
    expect(await statChatFile({ origin, workdir, absPath: '/etc/nginx/nginx.conf' }, deps)).toBe('file');
  });
});

describe('fetchChatFile — ssh 来源', () => {
  const origin = { kind: 'ssh', remoteHostId: 'h1' } as const;

  it('workdir 内:stat + fetchBigFile(remoteHostId 分支)', async () => {
    const deps = makeDeps();
    const res = await fetchChatFile({ origin, workdir: '/w', absPath: '/w/a.txt' }, noop, deps);
    expect(res).toEqual({ ok: true, cachePath: '/cache/copy.bin', stale: false, size: 10 });
    expect(deps.sshStat).toHaveBeenCalledWith('h1', '/w', 'a.txt');
    expect(deps.fetchBigFile).toHaveBeenCalledWith(
      expect.objectContaining({ relPath: 'a.txt', remoteHostId: 'h1' }),
      noop,
      undefined,
    );
  });

  it('workdir 外:走绝对路径通道取回(Claude 常往项目目录外写文件)', async () => {
    const deps = makeDeps();
    const res = await fetchChatFile({ origin, workdir: '/w', absPath: '/etc/nginx/a.conf' }, noop, deps);
    expect(res).toEqual({ ok: true, cachePath: '/cache/outside.bin', stale: false, size: 7 });
    expect(deps.statOutside).toHaveBeenCalledWith(origin, '/w', '/etc/nginx/a.conf');
    expect(deps.fetchOutside).toHaveBeenCalledWith(
      { origin, workdir: '/w', absPath: '/etc/nginx/a.conf', size: 7, mtimeMs: 2000 },
      noop,
      undefined,
    );
    // workdir 相对的那条链路一步都不该走
    expect(deps.sshStat).not.toHaveBeenCalled();
    expect(deps.fetchBigFile).not.toHaveBeenCalled();
  });

  it('workdir 外 + 远端说不在范围内 → OUTSIDE_SCOPE,不取回', async () => {
    const deps = makeDeps({ statOutside: vi.fn().mockResolvedValue(null) });
    const res = await fetchChatFile({ origin, workdir: '/w', absPath: '/etc/shadow' }, noop, deps);
    expect(res).toEqual({ ok: false, code: 'OUTSIDE_SCOPE' });
    expect(deps.fetchOutside).not.toHaveBeenCalled();
  });

  it('workdir 外:stat 不存在 → NOT_FOUND;链路断 → stale 兜底(缓存 identity 用绝对路径)', async () => {
    const enoent = makeDeps({
      statOutside: vi.fn().mockRejectedValue(new Error('ENOENT: no such file or directory')),
      findStale: vi.fn().mockResolvedValue('/cache/old.conf'),
    });
    expect(
      await fetchChatFile({ origin, workdir: '/w', absPath: '/etc/nginx/a.conf' }, noop, enoent),
    ).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect(enoent.findStale).not.toHaveBeenCalled();

    const linkDown = makeDeps({
      statOutside: vi
        .fn()
        .mockRejectedValue(Object.assign(new Error('channel closed'), { code: 'CHANNEL_CLOSED' })),
      findStale: vi.fn().mockResolvedValue('/cache/old.conf'),
    });
    expect(
      await fetchChatFile({ origin, workdir: '/w', absPath: '/etc/nginx/a.conf' }, noop, linkDown),
    ).toEqual({ ok: true, cachePath: '/cache/old.conf', stale: true, size: -1 });
    expect(linkDown.findStale).toHaveBeenCalledWith({
      transport: 'ssh',
      endpointId: 'h1',
      workdir: '',
      relPath: '/etc/nginx/a.conf',
    });
  });

  it('stat 真 ENOENT / 目录 → NOT_FOUND(不走 stale)', async () => {
    const deps = makeDeps({
      sshStat: vi.fn().mockRejectedValue(new Error('ENOENT: no such file or directory')),
      findStale: vi.fn().mockResolvedValue('/cache/old.bin'),
    });
    const res = await fetchChatFile({ origin, workdir: '/w', absPath: '/w/a.txt' }, noop, deps);
    expect(res).toMatchObject({ ok: false, code: 'NOT_FOUND' });

    const dirDeps = makeDeps({
      sshStat: vi.fn().mockResolvedValue({ type: 'directory', size: 0, mtimeMs: 0 }),
    });
    const res2 = await fetchChatFile({ origin, workdir: '/w', absPath: '/w/dir' }, noop, dirDeps);
    expect(res2).toEqual({ ok: false, code: 'NOT_FOUND' });
  });

  it('stat 传输类失败(非 ENOENT):stale 命中回历史副本,miss 回 FETCH_FAILED', async () => {
    const linkDown = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('channel closed'), { code: 'CHANNEL_CLOSED' }));
    const hit = makeDeps({ sshStat: linkDown, findStale: vi.fn().mockResolvedValue('/cache/old.bin') });
    const res = await fetchChatFile({ origin, workdir: '/w', absPath: '/w/a.txt' }, noop, hit);
    expect(res).toEqual({ ok: true, cachePath: '/cache/old.bin', stale: true, size: -1 });

    const miss = makeDeps({ sshStat: linkDown });
    const res2 = await fetchChatFile({ origin, workdir: '/w', absPath: '/w/a.txt' }, noop, miss);
    expect(res2).toMatchObject({ ok: false, code: 'FETCH_FAILED' });
  });

  it('取回失败:stale 命中回历史副本,miss 回 FETCH_FAILED', async () => {
    const failFetch = vi.fn().mockRejectedValue(new Error('link down'));
    const hit = makeDeps({
      fetchBigFile: failFetch,
      findStale: vi.fn().mockResolvedValue('/cache/old.bin'),
    });
    const res = await fetchChatFile({ origin, workdir: '/w', absPath: '/w/a.txt' }, noop, hit);
    expect(res).toEqual({ ok: true, cachePath: '/cache/old.bin', stale: true, size: -1 });

    const miss = makeDeps({ fetchBigFile: failFetch });
    const res2 = await fetchChatFile({ origin, workdir: '/w', absPath: '/w/a.txt' }, noop, miss);
    expect(res2).toMatchObject({ ok: false, code: 'FETCH_FAILED' });
  });
});

describe('fetchChatFile — device 来源', () => {
  const origin = { kind: 'device', deviceId: 'd1' } as const;

  it('workdir 内:deviceStat + fetchBigFile(deviceId 分支)', async () => {
    const deps = makeDeps();
    const res = await fetchChatFile({ origin, workdir: '/w', absPath: '/w/x/b.png' }, noop, deps);
    expect(res).toEqual({ ok: true, cachePath: '/cache/copy.bin', stale: false, size: 10 });
    expect(deps.deviceStat).toHaveBeenCalledWith('d1', '/w', 'x/b.png');
    expect(deps.fetchBigFile).toHaveBeenCalledWith(
      expect.objectContaining({ relPath: 'x/b.png', deviceId: 'd1' }),
      noop,
      undefined,
    );
    expect(deps.deviceMediaFetch).not.toHaveBeenCalled();
  });

  it('Windows 被控端 workdir 内路径正确换算', async () => {
    const deps = makeDeps();
    await fetchChatFile(
      { origin, workdir: 'C:\\Users\\me\\proj', absPath: 'C:\\Users\\me\\proj\\out\\a.png' },
      noop,
      deps,
    );
    expect(deps.deviceStat).toHaveBeenCalledWith('d1', 'C:\\Users\\me\\proj', 'out/a.png');
  });

  it('workdir 外:media:fetch 任意绝对路径通道 → OSS 直下落缓存', async () => {
    const deps = makeDeps();
    const res = await fetchChatFile({ origin, workdir: '/w', absPath: '/other/c.pdf' }, noop, deps);
    expect(res).toEqual({ ok: true, cachePath: '/cache/out.bin', stale: false, size: 20 });
    expect(deps.deviceMediaFetch).toHaveBeenCalledWith('d1', buildDevicePathUrl('/other/c.pdf'));
    expect(deps.downloadToFile).toHaveBeenCalledWith(
      'k1',
      '/cache/tmp.part',
      undefined,
      expect.any(Function),
      undefined,
    );
    // 用后删 OSS 对象
    expect(deps.removeRemote).toHaveBeenCalledWith('k1');
    expect(deps.deviceStat).not.toHaveBeenCalled();
  });

  it('workdir 内 stat 传输类失败:走 stale 兜底(deviceStat 同 ssh 语义)', async () => {
    const linkDown = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('device offline'), { code: 'DEVICE_OFFLINE' }));
    const hit = makeDeps({ deviceStat: linkDown, findStale: vi.fn().mockResolvedValue('/cache/old.png') });
    const res = await fetchChatFile({ origin, workdir: '/w', absPath: '/w/x/b.png' }, noop, hit);
    expect(res).toEqual({ ok: true, cachePath: '/cache/old.png', stale: true, size: -1 });
    // 真 ENOENT 仍是 NOT_FOUND,不走 stale
    const enoent = makeDeps({
      deviceStat: vi.fn().mockRejectedValue(new Error('ENOENT: no such file or directory')),
      findStale: vi.fn().mockResolvedValue('/cache/old.png'),
    });
    const res2 = await fetchChatFile({ origin, workdir: '/w', absPath: '/w/x/b.png' }, noop, enoent);
    expect(res2).toMatchObject({ ok: false, code: 'NOT_FOUND' });
  });

  it('workdir 外缓存命中(executor 被跳过):仍必须删掉本次上传的 OSS 对象', async () => {
    // fetchToCache 模拟命中:不调 executor 直接回缓存路径。
    const deps = makeDeps({
      fetchToCache: vi.fn(async () => '/cache/hit.pdf') as unknown as ChatFileDeps['fetchToCache'],
    });
    const res = await fetchChatFile({ origin, workdir: '/w', absPath: '/other/c.pdf' }, noop, deps);
    expect(res).toEqual({ ok: true, cachePath: '/cache/hit.pdf', stale: false, size: 20 });
    expect(deps.downloadToFile).not.toHaveBeenCalled();
    // 命中路径没有消费 ossKey,必须补删,否则每次命中泄漏一个对象。
    expect(deps.removeRemote).toHaveBeenCalledWith('k1');
  });

  it('workdir 外:fetchToCache 在 executor 执行前抛错 → 补删已上传的 OSS 对象(泄漏回归)', async () => {
    const deps = makeDeps({
      // executor 从未被调用就拒绝(缓存目录准备失败 / 并发去重 promise 被拒等)
      fetchToCache: vi.fn().mockRejectedValue(new Error('disk full')) as unknown as ChatFileDeps['fetchToCache'],
    });
    const res = await fetchChatFile({ origin, workdir: '/w', absPath: '/other/c.pdf' }, noop, deps);
    expect(res).toMatchObject({ ok: false, code: 'FETCH_FAILED' });
    // media:fetch 已让被控端上传 k1,catch 路径必须 best-effort 补删
    expect(deps.removeRemote).toHaveBeenCalledWith('k1');
  });

  it('workdir 外 media:fetch 失败:stale 兜底 / FETCH_FAILED', async () => {
    const fail = vi.fn().mockRejectedValue(new Error('offline'));
    const hit = makeDeps({
      deviceMediaFetch: fail,
      findStale: vi.fn().mockResolvedValue('/cache/old.pdf'),
    });
    const res = await fetchChatFile({ origin, workdir: '/w', absPath: '/other/c.pdf' }, noop, hit);
    expect(res).toEqual({ ok: true, cachePath: '/cache/old.pdf', stale: true, size: -1 });

    const miss = makeDeps({ deviceMediaFetch: fail });
    const res2 = await fetchChatFile({ origin, workdir: '/w', absPath: '/other/c.pdf' }, noop, miss);
    expect(res2).toMatchObject({ ok: false, code: 'FETCH_FAILED' });
  });
});

describe('statChatFile — chip 点亮预检', () => {
  const ssh = { kind: 'ssh', remoteHostId: 'h1' } as const;
  const dev = { kind: 'device', deviceId: 'd1' } as const;

  it('文件 → file;目录 → directory(chip 点亮,点击定位侧边栏文件浏览器)', async () => {
    const deps = makeDeps();
    expect(await statChatFile({ origin: ssh, workdir: '/w', absPath: '/w/a.txt' }, deps)).toBe('file');
    const dirDeps = makeDeps({
      sshStat: vi.fn().mockResolvedValue({ type: 'directory', size: 0, mtimeMs: 0 }),
      deviceStat: vi.fn().mockResolvedValue({ type: 'directory', size: 0, mtimeMs: 0 }),
    });
    expect(await statChatFile({ origin: ssh, workdir: '/w', absPath: '/w/Skills' }, dirDeps)).toBe('directory');
    expect(await statChatFile({ origin: dev, workdir: '/w', absPath: '/w/Skills' }, dirDeps)).toBe('directory');
  });

  it('`./目录` 形态(截图案例):join 后带 . 段归一,判 directory', async () => {
    const dirDeps = makeDeps({
      deviceStat: vi.fn().mockResolvedValue({ type: 'directory', size: 0, mtimeMs: 0 }),
    });
    const verdict = await statChatFile({ origin: dev, workdir: '/w', absPath: '/w/./Skills' }, dirDeps);
    expect(verdict).toBe('directory');
    expect(dirDeps.deviceStat).toHaveBeenCalledWith('d1', '/w', 'Skills');
  });

  it('不存在(ENOENT/NOT_FOUND)→ nonfile;传输类错误 → unknown(乐观点亮)', async () => {
    const enoent = makeDeps({
      sshStat: vi.fn().mockRejectedValue(new Error('ENOENT: no such file or directory')),
    });
    expect(await statChatFile({ origin: ssh, workdir: '/w', absPath: '/w/x.txt' }, enoent)).toBe('nonfile');

    const linkDown = makeDeps({
      sshStat: vi.fn().mockRejectedValue(Object.assign(new Error('channel closed'), { code: 'CHANNEL_CLOSED' })),
    });
    expect(await statChatFile({ origin: ssh, workdir: '/w', absPath: '/w/x.txt' }, linkDown)).toBe('unknown');
  });

  it('ssh workdir 外:绝对路径 stat 到就点亮;device workdir 外 → unknown(无 stat 通道)', async () => {
    const deps = makeDeps();
    expect(await statChatFile({ origin: ssh, workdir: '/w', absPath: '/etc/nginx/a.conf' }, deps)).toBe('file');
    expect(deps.statOutside).toHaveBeenCalledWith(ssh, '/w', '/etc/nginx/a.conf');
    expect(await statChatFile({ origin: dev, workdir: '/w', absPath: '/etc/hosts' }, deps)).toBe('unknown');
    expect(deps.sshStat).not.toHaveBeenCalled();
    expect(deps.deviceStat).not.toHaveBeenCalled();
  });

  it('ssh workdir 外:远端说不在范围内 → nonfile;链路断 → unknown(乐观点亮)', async () => {
    const denied = makeDeps({ statOutside: vi.fn().mockResolvedValue(null) });
    expect(await statChatFile({ origin: ssh, workdir: '/w', absPath: '/etc/shadow' }, denied)).toBe('nonfile');

    const linkDown = makeDeps({
      statOutside: vi
        .fn()
        .mockRejectedValue(Object.assign(new Error('channel closed'), { code: 'CHANNEL_CLOSED' })),
    });
    expect(await statChatFile({ origin: ssh, workdir: '/w', absPath: '/etc/nginx/a.conf' }, linkDown)).toBe(
      'unknown',
    );
  });
});

describe('fetchChatFile — 参数校验', () => {
  it('缺 workdir / absPath / origin 形态非法 → BAD_ARGS', async () => {
    const deps = makeDeps();
    const ssh = { kind: 'ssh', remoteHostId: 'h1' } as const;
    expect(await fetchChatFile({ origin: ssh, workdir: '', absPath: '/a' }, noop, deps)).toEqual({
      ok: false,
      code: 'BAD_ARGS',
    });
    expect(await fetchChatFile({ origin: ssh, workdir: '/w', absPath: '' }, noop, deps)).toEqual({
      ok: false,
      code: 'BAD_ARGS',
    });
    expect(
      await fetchChatFile(
        { origin: { kind: 'ssh', remoteHostId: '' }, workdir: '/w', absPath: '/a' },
        noop,
        deps,
      ),
    ).toEqual({ ok: false, code: 'BAD_ARGS' });
    expect(
      await fetchChatFile(
        // @ts-expect-error 非法 origin 形态(线上来自 renderer,防御校验)
        { origin: { kind: 'local' }, workdir: '/w', absPath: '/a' },
        noop,
        deps,
      ),
    ).toEqual({ ok: false, code: 'BAD_ARGS' });
  });
});

describe('fetchChatFile — 取消', () => {
  it('signal 传到 AWB / SSH 项目的 workdir 内外取回,取消后不拿历史副本顶上', async () => {
    const cancelled = vi.fn().mockRejectedValue(new Error('FETCH_CANCELLED'));
    const findStale = vi.fn().mockResolvedValue('/cache/old.bin');
    const abort = new AbortController();
    for (const [workdir, inside, outside] of [
      ['awb://default', '/data/operators/alice/workspaces/default/a.bin', '/data/operators/alice/home/x.bin'],
      ['ssh://web-1/srv/app', '/srv/app/a.bin', '/etc/x.bin'],
    ] as const) {
      const remoteHostId = workdir.startsWith('awb://') ? 'awb' : 'web-1';
      const deps = makeDeps({ fetchBigFile: cancelled, fetchOutside: cancelled, findStale });
      const origin = { kind: 'ssh' as const, remoteHostId };
      for (const absPath of [inside, outside]) {
        const res = await fetchChatFile({ origin, workdir, absPath }, noop, deps, abort.signal);
        expect(res).toMatchObject({ ok: false, code: 'FETCH_FAILED' });
      }
      expect(cancelled.mock.calls.every((call) => call[2] === abort.signal)).toBe(true);
    }
    expect(findStale).not.toHaveBeenCalled();
  });
});
