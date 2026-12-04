// Modified by the Kwork project.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => path.join(os.tmpdir(), 'xdt-learn-profile-test', 'userData')) },
}));
vi.mock('../../appSessionState', () => ({
  ownerScopedUserDataPath: (...parts: string[]) =>
    `${path.join(os.tmpdir(), 'xdt-learn-profile-test')}/userData/owners/test-owner/${parts.join('/')}`,
}));
vi.mock('../../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
const exportAll = vi.fn(async () => [] as unknown[]);
vi.mock('../../maker-host/server-memory', () => ({
  getServerMemoryBackend: () => ({ exportAll }),
}));
vi.mock('../../maker-host/memory-settings-store', () => ({
  readMemorySettings: vi.fn(() => ({ maker: true, claudeCode: true, codex: true, pi: true })),
}));

import {
  collectUserProfile,
  formatProfileBlock,
  PROFILE_TOTAL_CHAR_BUDGET,
  type ProfileShard,
} from '../profile';
import { readMemorySettings } from '../../maker-host/memory-settings-store';

const TEST_ROOT = path.join(os.tmpdir(), 'xdt-learn-profile-test');

const shard = (over: Partial<ProfileShard> = {}): ProfileShard => ({
  type: 'user',
  title: 'Chris 的偏好',
  body: '简洁高效,中文交流',
  sourceLabel: '',
  ...over,
});

beforeEach(async () => {
  await fs.promises.rm(TEST_ROOT, { recursive: true, force: true });
  exportAll.mockReset();
  exportAll.mockResolvedValue([]);
  vi.mocked(readMemorySettings).mockReturnValue({ maker: true, claudeCode: true, codex: true, pi: true });
});

describe('formatProfileBlock', () => {
  it('renders user shards without a project label, scoped shards with one', () => {
    const block = formatProfileBlock([
      shard(),
      shard({ type: 'feedback', title: 'PR 跟进', body: '要查 reviewThreads', sourceLabel: 'xdt-maker' }),
    ]);
    expect(block).toContain('--- Chris 的偏好 (user) ---');
    expect(block).toContain('--- PR 跟进 (feedback, project: xdt-maker) ---');
    expect(block).toContain('要查 reviewThreads');
  });

  it('returns empty string for no shards', () => {
    expect(formatProfileBlock([])).toBe('');
  });

  it('stops at the total char budget instead of overflowing', () => {
    const big = 'x'.repeat(1200);
    const many = Array.from({ length: 20 }, (_, i) => shard({ title: `t${i}`, body: big }));
    const block = formatProfileBlock(many);
    expect(block.length).toBeLessThanOrEqual(PROFILE_TOTAL_CHAR_BUDGET + 100);
  });

  it('redacts sensitive title and source label metadata', () => {
    const block = formatProfileBlock([
      shard({
        title: 'alice@example.com',
        sourceLabel: 'ops.internal',
      }),
    ]);
    expect(block).not.toContain('alice@example.com');
    expect(block).not.toContain('ops.internal');
    expect(block).toContain('[REDACTED:email]');
    expect(block).toContain('[REDACTED:internal-address]');
  });
});

describe('collectUserProfile', () => {
  it('returns empty when Maker Memory is disabled', async () => {
    vi.mocked(readMemorySettings).mockReturnValue({ maker: false, claudeCode: true, codex: true, pi: true });

    const profile = await collectUserProfile(null);

    expect(profile).toEqual({ block: '', used: false });
  });

  it('redacts shard frontmatter titles before building the prompt block', async () => {
    const dir = path.join(
      TEST_ROOT,
      'userData',
      'owners',
      'test-owner',
      'maker-memory',
      'workdir',
    );
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.writeFile(
      path.join(dir, 'user_contact.md'),
      '---\ntitle: "contact alice@example.com"\n---\nPrefers short replies.\n',
      'utf8',
    );

    const profile = await collectUserProfile(null);

    expect(profile.used).toBe(true);
    expect(profile.block).not.toContain('alice@example.com');
    expect(profile.block).toContain('[REDACTED:email]');
    expect(profile.block).toContain('Prefers short replies.');
  });

  it('reads Server-side memory: user shards from every partition, project rules only from the session project', async () => {
    const rec = (filename: string, title: string, body: string, updatedAt = '2026-05-01T00:00:00.000Z') => ({
      filename,
      frontmatter: { title, description: 'd', type: filename.split('_')[0]!, updatedAt },
      body,
    });
    exportAll.mockResolvedValue([
      {
        scope: 'ssh:awb:awb://chip-a',
        records: [rec('user_role.md', '芯片验证工程师', 'works on DV'), rec('project_clock.md', 'A 时钟', '500MHz')],
      },
      {
        scope: 'ssh:box:ssh://box/srv/chip-b',
        records: [rec('project_ip.md', 'B 客户限制', '不能用某 IP')],
      },
    ]);

    const profile = await collectUserProfile('awb://chip-a');

    expect(profile.block).toContain('芯片验证工程师');
    expect(profile.block).toContain('--- A 时钟 (project, project: chip-a) ---');
    // 别的项目的项目事实不串进来
    expect(profile.block).not.toContain('B 客户限制');
  });

  it('matches ssh:// projects by the workdir inside the scope key', async () => {
    exportAll.mockResolvedValue([
      {
        scope: 'ssh:box:ssh://box/srv/chip-b',
        records: [
          {
            filename: 'feedback_sim.md',
            frontmatter: { title: '先看 license', description: 'd', type: 'feedback', updatedAt: '2026-05-01T00:00:00.000Z' },
            body: '跑仿真前先看 license',
          },
        ],
      },
    ]);
    const profile = await collectUserProfile('ssh://box/srv/chip-b');
    expect(profile.block).toContain('跑仿真前先看 license');
  });

  it('continues with local memory when the Server is unreachable', async () => {
    exportAll.mockRejectedValue(new Error('offline'));
    const dir = path.join(TEST_ROOT, 'userData', 'owners', 'test-owner', 'maker-memory', 'workdir');
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.writeFile(path.join(dir, 'user_x.md'), '---\ntitle: local\n---\nlocal body\n', 'utf8');
    const profile = await collectUserProfile(null);
    expect(profile.block).toContain('local body');
  });
});
