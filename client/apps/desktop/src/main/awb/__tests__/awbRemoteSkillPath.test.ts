/**
 * isAwbSharedAgentsSkillPath —— `.agents/skills` 是两个引擎共享的 skill 目录。
 *
 * 列表侧已经不靠它分流了:Server 的 `list_agent_skills` 按 `agent` 参数选目录集。
 * 这条判据留给安装侧 —— skill 安装(单文件与 zip 包都一样)把真身放在
 * `.agents/skills/<name>`,再建符号链接指回 `.claude/skills/<name>` 迁就 Claude,
 * 命中即代表两个引擎都读得到。
 */
import { describe, expect, it } from 'vitest';

import { isAwbSharedAgentsSkillPath } from '../fsBridge';

describe('isAwbSharedAgentsSkillPath', () => {
  it('matches an .agents/skills path (installed, shared with codex)', () => {
    expect(
      isAwbSharedAgentsSkillPath('/data/operators/bob/home/.agents/skills/my-skill/SKILL.md'),
    ).toBe(true);
  });

  it('does not match a .claude/skills-only path (hand-authored, no .agents symlink)', () => {
    expect(
      isAwbSharedAgentsSkillPath('/data/operators/bob/home/.claude/skills/my-skill/SKILL.md'),
    ).toBe(false);
  });

  it('does not match .claude/commands (Server never scans .agents/commands)', () => {
    expect(
      isAwbSharedAgentsSkillPath('/data/operators/bob/home/.claude/commands/my-command.md'),
    ).toBe(false);
  });

  it('handles backslashes and missing paths', () => {
    expect(
      isAwbSharedAgentsSkillPath('C:\\ops\\bob\\home\\.agents\\skills\\my-skill\\SKILL.md'),
    ).toBe(true);
    expect(isAwbSharedAgentsSkillPath(undefined)).toBe(false);
    expect(isAwbSharedAgentsSkillPath(null)).toBe(false);
  });
});
