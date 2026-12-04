/**
 * 「添加」对话框 main 侧：扫本机已装的技能 / 插件、手动创建的 SKILL.md、URL 下载失败的提示。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { afterEach, describe, expect, it, vi } from 'vitest';

const installSkillPackage = vi.hoisted(() => vi.fn());

vi.mock('../fsBridge.js', () => ({
  awbInstallPluginPackage: vi.fn(),
  awbInstallSkill: vi.fn(),
  awbInstallSkillPackage: installSkillPackage,
}));

import { TeamHttpError } from '../../team/teamHttp.js';
import {
  addPackage,
  buildSkillMd,
  fetchErrorText,
  listLocalPlugins,
  listLocalSkills,
} from '../packageAdd';

const homes: string[] = [];

function home(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg-add-'));
  homes.push(root);
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  return root;
}

afterEach(() => {
  for (const dir of homes.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe('listLocalSkills', () => {
  it('扫 .claude / .codex / .agents 三处，同名取先扫到的，点目录和没有 SKILL.md 的跳过', async () => {
    const h = home({
      '.claude/skills/review/SKILL.md': '---\nname: review\ndescription: "Review code"\n---\nbody',
      '.codex/skills/review/SKILL.md': '---\nname: review\ndescription: codex copy\n---\n',
      '.codex/skills/.system/foo/SKILL.md': '---\nname: foo\n---\n',
      '.agents/skills/notes/SKILL.md': 'no frontmatter',
      '.agents/skills/empty/README.md': 'x',
    });
    vi.stubEnv('CODEX_HOME', '');
    const list = await listLocalSkills(h);
    expect(list.map((s) => [s.name, s.description, s.source])).toEqual([
      ['notes', '', '~/.agents/skills'],
      ['review', 'Review code', '~/.claude/skills'],
    ]);
  });
});

describe('listLocalPlugins', () => {
  it('Claude 读 installed_plugins.json 的安装目录，名字和描述取 plugin.json', async () => {
    const h = home({
      '.claude/plugins/cache/mkt/fmt/1.0.0/.claude-plugin/plugin.json': '{"name":"fmt","description":"Format"}',
    });
    fs.writeFileSync(
      path.join(h, '.claude/plugins/installed_plugins.json'),
      JSON.stringify({
        version: 2,
        plugins: { 'fmt@mkt': [{ scope: 'user', installPath: path.join(h, '.claude/plugins/cache/mkt/fmt/1.0.0') }] },
      }),
    );
    expect(await listLocalPlugins('claude-code', h)).toEqual([
      { name: 'fmt', description: 'Format', path: path.join(h, '.claude/plugins/cache/mkt/fmt/1.0.0'), source: 'mkt' },
    ]);
    expect(await listLocalPlugins('codex', h)).toEqual([]);
  });

  it('Codex 扫 $CODEX_HOME/plugins/cache/<市场>/<插件>/<版本>，只认 .codex-plugin 清单', async () => {
    const h = home({
      'ch/plugins/cache/kwork-local/lint/local/.codex-plugin/plugin.json': '{"name":"lint","description":"L"}',
      'ch/plugins/cache/kwork-local/other/local/.claude-plugin/plugin.json': '{"name":"other"}',
    });
    vi.stubEnv('CODEX_HOME', path.join(h, 'ch'));
    const list = await listLocalPlugins('codex', h);
    expect(list.map((p) => [p.name, p.source])).toEqual([['lint', 'kwork-local']]);
  });
});

describe('addPackage', () => {
  it('packages a local skill to a temp zip and installs by path, not by base64 bytes', async () => {
    const h = home({
      '.claude/skills/demo/SKILL.md': '---\nname: demo\ndescription: Demo\n---\nbody',
    });
    const homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(h);
    let stagedZipPath = '';
    installSkillPackage.mockImplementationOnce(async (opts: { zipPath?: string }) => {
      stagedZipPath = opts.zipPath ?? '';
      expect(fs.existsSync(stagedZipPath)).toBe(true);
      const zip = await JSZip.loadAsync(fs.readFileSync(stagedZipPath));
      expect(Object.keys(zip.files)).toEqual(['SKILL.md']);
      return { name: 'demo', installed: true };
    });

    try {
      const result = await addPackage({
        kind: 'skill',
        source: 'local',
        path: path.join(h, '.claude', 'skills', 'demo'),
      });

      expect(result).toEqual({ conflict: false, name: 'demo' });
      expect(installSkillPackage).toHaveBeenCalledTimes(1);
      const opts = installSkillPackage.mock.calls[0]![0] as Record<string, unknown>;
      expect(opts).toMatchObject({ zipPath: expect.any(String) });
      expect(opts).not.toHaveProperty('zipBytes');
      // 安装结束临时目录已删。
      expect(fs.existsSync(path.dirname(stagedZipPath))).toBe(false);
    } finally {
      homedirSpy.mockRestore();
      installSkillPackage.mockReset();
    }
  });
});

describe('buildSkillMd', () => {
  it('头里写 name / description，正文里用户自己带的头被替换', () => {
    expect(buildSkillMd('code-review', 'Review\nPRs', '---\nname: x\n---\n## Steps')).toBe(
      '---\nname: "code-review"\ndescription: "Review PRs"\n---\n\n## Steps',
    );
  });
});

describe('fetchErrorText', () => {
  it('控制面的错误码换成用户看得懂的话，链接指错时保留服务端原话', () => {
    expect(fetchErrorText(new TeamHttpError('x', 'team_skill_import_unsupported', 400), 'plugin')).toBe(
      '插件只支持 github.com 上的插件文件夹链接。',
    );
    expect(fetchErrorText(new TeamHttpError('acme/kit has 2 skills', 'team_skill_import_invalid', 400), 'skill')).toBe(
      '这个链接没有指向单个Skill：acme/kit has 2 skills',
    );
    expect(fetchErrorText(new Error('boom'), 'skill')).toBe('boom');
  });
});
