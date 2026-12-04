/**
 * mapAwbSkillsToSkillhub 的引擎归属回归:`.agents/skills` 是 Claude 与 Codex 共享
 * 的目录(skill 安装把真身放在这里,再建符号链接回 `.claude/skills` 迁就 Claude),
 * 命中它的 skill 条目应该同时挂 codex —— 之前无条件只挂 claude-code,会让 codex
 * 会话里明明能读到的共享技能在 SkillHub 里显示成"仅 Claude"。
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../awb/ipc.js', () => ({
  getAwbHttpClientOrNull: () => null,
}));
vi.mock('../../shared/awbProductMode.js', () => ({
  isAwbProductModeEnabled: () => false,
}));
vi.mock('../../awb/fsBridge.js', () => ({
  awbInstallSkill: vi.fn(),
  awbInstallSkillPackage: vi.fn(),
  awbListSkillFiles: vi.fn(),
  awbListSkills: vi.fn(),
  awbReadSkillFile: vi.fn(),
  awbSetSkillEnabled: vi.fn(),
  awbUninstallSkill: vi.fn(),
  awbWriteSkillFile: vi.fn(),
  isAwbRemoteSkillPath: () => false,
  isAwbSharedAgentsSkillPath: (p: string | undefined | null) =>
    (p ?? '').replace(/\\/g, '/').includes('/.agents/skills/'),
}));

import { mapAwbSkillsToSkillhub } from '../awbRemoteInstall.js';

describe('mapAwbSkillsToSkillhub', () => {
  it('carries the on/off state only for personal skills', () => {
    const [off, project, legacy] = mapAwbSkillsToSkillhub([
      { name: 'a', source: 'skill', scope: 'user', kind: 'skill', path: '/h/.agents/skills/a/SKILL.md', enabled: false },
      { name: 'b', source: 'skill', scope: 'project', kind: 'skill', path: '/w/.agents/skills/b/SKILL.md', enabled: false },
      { name: 'c', source: 'skill', scope: 'user', kind: 'skill', path: '/h/.agents/skills/c/SKILL.md' },
    ]);
    expect(off!.cindyEnabled).toBe(false);
    expect(project!.cindyEnabled).toBeUndefined();
    // 旧 Server 不回 enabled：不显示开关，而不是显示成「开着」
    expect(legacy!.cindyEnabled).toBeUndefined();
  });

  it('marks a skill discovered under .agents/skills as shared with codex', () => {
    const [skill] = mapAwbSkillsToSkillhub([
      {
        name: 'my-skill',
        source: 'skill',
        scope: 'user',
        kind: 'skill',
        path: '/data/operators/bob/home/.agents/skills/my-skill/SKILL.md',
      },
    ]);
    expect(skill!.linkedEngines.map((e) => e.engine)).toEqual(['claude-code', 'codex']);
  });

  it('keeps a .claude/skills-only entry (hand-authored, no .agents symlink) claude-only', () => {
    const [skill] = mapAwbSkillsToSkillhub([
      {
        name: 'text-only-skill',
        source: 'skill',
        scope: 'user',
        kind: 'skill',
        path: '/data/operators/bob/home/.claude/skills/text-only-skill/SKILL.md',
      },
    ]);
    expect(skill!.linkedEngines.map((e) => e.engine)).toEqual(['claude-code']);
  });

  it('keeps commands claude-only even under a shared-looking path (Server never scans .agents/commands)', () => {
    const [skill] = mapAwbSkillsToSkillhub([
      {
        name: 'my-command',
        source: 'user',
        scope: 'user',
        kind: 'command',
        path: '/data/operators/bob/home/.claude/commands/my-command.md',
      },
    ]);
    expect(skill!.linkedEngines.map((e) => e.engine)).toEqual(['claude-code']);
  });
});
