/**
 * SkillHub → AWB remote personal HOME.
 * Product mode: no local ~/.agents install when an AWB session is connected.
 */
import fs from 'node:fs';
import path from 'node:path';

import { isAwbProductModeEnabled } from '../../shared/awbProductMode.js';
import { getAwbHttpClientOrNull } from '../awb/ipc.js';
import {
  awbInstallSkill,
  awbInstallSkillPackage,
  awbListSkillFiles,
  awbListAllSkills,
  awbReadSkillFile,
  awbSetSkillEnabled,
  awbUninstallSkill,
  awbWriteSkillFile,
  isAwbRemoteSkillPath,
  isAwbSharedAgentsSkillPath,
} from '../awb/fsBridge.js';
import type { Skill } from './scanner.js';
import { findSkillPackageRoot, zipDirectoryContents } from './zipDirectory.js';

export { isAwbRemoteSkillPath };

export function isAwbRemoteSkillTarget(): boolean {
  return getAwbHttpClientOrNull() !== null;
}

export function requireAwbRemoteSkillTarget(): void {
  if (isAwbRemoteSkillTarget()) return;
  if (isAwbProductModeEnabled()) {
    throw new Error('需要先连接 AWB 才能安装 Skill（已取消本机安装）');
  }
}

export function mapAwbSkillsToSkillhub(remote: Awaited<ReturnType<typeof awbListAllSkills>>): Skill[] {
  return remote.map((item) => {
    const kind = item.kind === 'command' ? 'command' : 'skill';
    const scope = item.scope === 'project' ? 'project' : 'global';
    const urlKey = `${kind}:${scope}:${item.name}`;
    const abs = item.path || `awb://personal/.claude/${kind === 'command' ? 'commands' : 'skills'}/${item.name}`;
    const mdPath = item.path || abs;
    // commands 永远是 Claude 专属(Server 从不扫 .agents/commands)。skill 目录里
    // 只有落在共享的 .agents/skills 下(zip 包和单个 skill_md 文本安装都会把真身
    // 放在这里,再建符号链接回 .claude/skills 迁就不认识 .agents/ 的 Claude)才是
    // Codex 也读得到的。engine 保留 'claude-code' 不变(discovery 走的是 Claude
    // 取向的 skill_list RPC),linkedEngines 才是"谁能用"的真实来源。
    const sharedWithCodex = kind === 'skill' && isAwbSharedAgentsSkillPath(item.path);
    return {
      id: `claude-code:${urlKey}`,
      urlKey,
      engine: 'claude-code',
      linkedEngines: sharedWithCodex
        ? [
            { engine: 'claude-code', label: 'Claude' },
            { engine: 'codex', label: 'Codex' },
          ]
        : [{ engine: 'claude-code', label: 'Claude' }],
      kind,
      scope,
      name: item.name,
      description: item.description,
      absolutePath: kind === 'skill' ? path.posix.dirname(mdPath.replace(/\\/g, '/')) : mdPath,
      discoveredPath: mdPath,
      mdPath,
      files: [],
      registryEntry: {
        version: '',
        authorId: '',
        folderHash: '',
        installedAt: 0,
        updatedAt: 0,
        origin: 'imported',
      },
      ...(kind === 'skill' && scope === 'global' && typeof item.enabled === 'boolean'
        ? { cindyEnabled: item.enabled }
        : {}),
      ...(kind === 'skill' && item.sourceUrl ? { sourceUrl: item.sourceUrl } : {}),
    } satisfies Skill;
  });
}

export async function scanAwbRemoteSkills(): Promise<{ skills: Skill[]; sources: unknown[] }> {
  const remote = await awbListAllSkills('awb://default');
  return { skills: mapAwbSkillsToSkillhub(remote), sources: [] };
}

export async function importLocalFileToAwb(filePath: string, force?: boolean): Promise<{
  name: string;
  description: string;
  version: string;
  absolutePath: string;
}> {
  requireAwbRemoteSkillTarget();
  const st = await fs.promises.stat(filePath);
  if (st.isDirectory()) {
    const root = await findSkillPackageRoot(filePath);
    const zipBytes = await zipDirectoryContents(root);
    const out = await awbInstallSkillPackage({ zipBytes, overwrite: Boolean(force) });
    return {
      name: out.name,
      description: '',
      version: '',
      absolutePath: out.path ?? `awb://personal/.agents/skills/${out.name}`,
    };
  }
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.zip') {
    const zipBytes = await fs.promises.readFile(filePath);
    const out = await awbInstallSkillPackage({ zipBytes, overwrite: Boolean(force) });
    return {
      name: out.name,
      description: '',
      version: '',
      absolutePath: out.path ?? `awb://personal/.agents/skills/${out.name}`,
    };
  }
  const skillMd = await fs.promises.readFile(filePath, 'utf8');
  const out = await awbInstallSkill({ skillMd, overwrite: Boolean(force) });
  return {
    name: out.name,
    description: '',
    version: '',
    absolutePath: out.path ?? `awb://personal/.agents/skills/${out.name}`,
  };
}

export async function installMarketZipToAwb(opts: {
  zipBytes: Uint8Array;
  name: string;
  overwrite?: boolean;
}): Promise<{ name: string; absolutePath: string }> {
  requireAwbRemoteSkillTarget();
  const out = await awbInstallSkillPackage({
    zipBytes: opts.zipBytes,
    name: opts.name,
    overwrite: opts.overwrite,
  });
  return {
    name: out.name,
    absolutePath: out.path ?? `awb://personal/.agents/skills/${out.name}`,
  };
}

export function awbSkillGrantRoot(skillPath: string): string {
  const n = skillPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const lower = n.toLowerCase();
  if (lower.endsWith('/skill.md') || lower.endsWith('.md')) {
    return n.slice(0, n.lastIndexOf('/'));
  }
  return n;
}

export function isAwbSkillPathGranted(targetPath: string, grantedRoots: Iterable<string>): boolean {
  const target = targetPath.replace(/\\/g, '/');
  if (!isAwbRemoteSkillPath(target)) return false;
  for (const root of grantedRoots) {
    const r = root.replace(/\\/g, '/').replace(/\/+$/, '');
    if (target === r || target.startsWith(`${r}/`)) return true;
  }
  return false;
}

export async function readAwbSkillHubFile(
  remotePath: string,
  opts?: { stripFrontmatter?: boolean },
): Promise<{ success: true; content: string } | { success: false; error: string }> {
  try {
    const res = await awbReadSkillFile(remotePath, opts);
    return { success: true, content: res.content };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function listAwbSkillHubDir(
  remotePath: string,
): Promise<{ success: true; entries: Array<{ name: string; kind: 'file' | 'dir' }> } | { success: false; error: string }> {
  try {
    const entries = await awbListSkillFiles(remotePath);
    return { success: true, entries };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function writeAwbSkillHubFile(
  remotePath: string,
  content: string,
): Promise<{ success: true } | { success: false; error: string }> {
  try {
    await awbWriteSkillFile(remotePath, content);
    return { success: true };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function setAwbSkillEnabled(name: string, enabled: boolean): Promise<void> {
  requireAwbRemoteSkillTarget();
  await awbSetSkillEnabled(name, enabled);
}

export async function uninstallAwbSkillByPathOrName(absolutePath: string): Promise<void> {
  requireAwbRemoteSkillTarget();
  const normalized = absolutePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const base = normalized.split('/').filter(Boolean).pop() || '';
  const name = base.toLowerCase() === 'skill.md' || base.toLowerCase().endsWith('.md')
    ? (normalized.split('/').filter(Boolean).at(-2) ?? base.replace(/\.md$/i, ''))
    : base;
  if (!name) throw new Error('无法从路径解析 skill 名');
  await awbUninstallSkill(name);
}
