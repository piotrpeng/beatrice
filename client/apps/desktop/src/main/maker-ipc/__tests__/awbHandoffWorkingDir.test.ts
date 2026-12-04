/**
 * send_to_session create 的 working_dir 覆盖校验 —— AWB / SSH 分支。
 *
 * Kwork 产品模式下所有会话都跑在 Server 上,原来那条「remoteHostId 非空就拒」
 * 等于把功能整个关掉。这里锁住换算规则:三种拼写都收、工作区必须真实存在、
 * 工作区名互为前缀时不能反解错。
 */
import { describe, expect, it } from 'vitest';

import {
  type AwbWorkspaceProbe,
  validateAwbHandoffWorkingDir,
} from '../awbHandoffWorkingDir.js';

const WORKSPACES = [
  { name: 'epm-platform', path: '/data/operators/marcus/workspaces/epm-platform' },
  { name: 'epm-platform-2', path: '/data/operators/marcus/workspaces/epm-platform-2' },
  { name: 'kwork-repo-only', path: '/data/operators/marcus/workspaces/kwork-repo-only' },
  { name: 'ssh-home-dev', path: '/data/operators/marcus/workspaces/ssh-home-dev' },
];

function probe(overrides: Partial<AwbWorkspaceProbe> = {}): AwbWorkspaceProbe {
  return {
    listWorkspaces: async () => WORKSPACES,
    statRel: async () => ({ type: 'directory' }),
    ...overrides,
  };
}

describe('validateAwbHandoffWorkingDir', () => {
  it('awb://<ws> 原样通过', async () => {
    expect(await validateAwbHandoffWorkingDir('awb://kwork-repo-only', probe())).toEqual({
      ok: true,
      dir: 'awb://kwork-repo-only',
    });
  });

  it('Server 绝对路径 → 反解成 awb://<ws>', async () => {
    const r = await validateAwbHandoffWorkingDir(
      '/data/operators/marcus/workspaces/kwork-repo-only',
      probe(),
    );
    expect(r).toEqual({ ok: true, dir: 'awb://kwork-repo-only' });
  });

  it('工作区名互为前缀时按最长前缀反解(epm-platform vs epm-platform-2)', async () => {
    const r = await validateAwbHandoffWorkingDir(
      '/data/operators/marcus/workspaces/epm-platform-2',
      probe(),
    );
    // 顺序匹配会判成 workspace=epm-platform + rel='-2',必须是 epm-platform-2。
    expect(r).toEqual({ ok: true, dir: 'awb://epm-platform-2' });
  });

  it('绝对路径带子目录 → 保留 rel 并校验它是目录', async () => {
    const seen: Array<[string, string]> = [];
    const r = await validateAwbHandoffWorkingDir(
      '/data/operators/marcus/workspaces/epm-platform-2/epm-platform-backend',
      probe({
        statRel: async (workspace, rel) => {
          seen.push([workspace, rel]);
          return { type: 'directory' };
        },
      }),
    );
    expect(r).toEqual({ ok: true, dir: 'awb://epm-platform-2/epm-platform-backend' });
    expect(seen).toEqual([['epm-platform-2', 'epm-platform-backend']]);
  });

  it('ssh://host/dir → 换算成该项目的 scratch 工作区', async () => {
    // 非 ASCII 主机名整段折成一个 '-' 再 strip,所以 ssh://测试服务器/home/dev
    // 落到 ssh-home-dev —— 与 Server 上真实存在的那个 scratch 目录同名。
    const r = await validateAwbHandoffWorkingDir('ssh://测试服务器/home/dev', probe());
    expect(r).toEqual({ ok: true, dir: 'awb://ssh-home-dev' });
  });

  it('工作区不存在 → 拒绝并列出现有工作区', async () => {
    const r = await validateAwbHandoffWorkingDir('awb://nope', probe());
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.message).toContain('工作区不存在');
      expect(r.message).toContain('epm-platform-2');
    }
  });

  it('绝对路径不在任何工作区内 → 拒绝', async () => {
    const r = await validateAwbHandoffWorkingDir('/etc', probe());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('不在任何 Kwork 工作区内');
  });

  it('子目录不存在 → 拒绝(statRel 抛错)', async () => {
    const r = await validateAwbHandoffWorkingDir(
      'awb://epm-platform-2/nope',
      probe({
        statRel: async () => {
          throw Object.assign(new Error('path not found'), { code: 'NOT_FOUND' });
        },
      }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('不存在或不可访问');
  });

  it('子目录指向文件 → 报不是目录', async () => {
    const r = await validateAwbHandoffWorkingDir(
      'awb://epm-platform-2/README.md',
      probe({ statRel: async () => ({ type: 'file' }) }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('不是目录');
  });

  it('相对路径 → 报要求的拼写形态', async () => {
    const r = await validateAwbHandoffWorkingDir('relative/path', probe());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('awb://');
  });

  it('空串 / 纯空白 → 报不能为空', async () => {
    for (const input of ['', '   ']) {
      const r = await validateAwbHandoffWorkingDir(input, probe());
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.message).toContain('不能为空');
    }
  });

  it('工作区列表拿不到 → 拒绝,不静默放行', async () => {
    const r = await validateAwbHandoffWorkingDir(
      'awb://epm-platform-2',
      probe({
        listWorkspaces: async () => {
          throw new Error('server unreachable');
        },
      }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('无法读取');
  });

  it('工作区根不调 statRel(空 rel 时 awbStat 不问 Server,问了也没意义)', async () => {
    let called = false;
    await validateAwbHandoffWorkingDir(
      'awb://epm-platform-2',
      probe({
        statRel: async () => {
          called = true;
          return { type: 'directory' };
        },
      }),
    );
    expect(called).toBe(false);
  });
});
