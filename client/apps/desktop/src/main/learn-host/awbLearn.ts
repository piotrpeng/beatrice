/**
 * awbLearn.ts —— AWB 会话 /learn 的 Server 侧适配。
 *
 * 本机 /learn 的蒸馏会话 cwd 是本机 staging 目录，产物直接落 ~/.agents/skills。
 * AWB 会话的工作区在 Server 上，桌面没有网关密钥也不该在本机 spawn Claude。
 * 本模块把 learn 管线对接到 Server：
 *
 *   - 蒸馏会话 cwd = Server 工作区隔离目录 `.awb-learn/<runId>/`（不碰用户项目）
 *   - 产物经 fs_tree/fs_read 拉回本地 staging，diff 审查 UI 照常跑在本机
 *   - apply 时把本地冻结提案 zip 后走 skill_install_package 装进 operator HOME
 *   - 已有同名 skill 拉回本地缓存做 diff 基线（升级时能看出改了什么）
 */

import fs from 'node:fs';
import path from 'node:path';

import { awbServerWorkdir } from '../../shared/awbProfile.js';
import { getAwbClientOrThrow, parseAwbWorkdirParts } from '../awb/fsBridge.js';
import { awbInstallSkillPackage, awbListSkillFiles, awbListAllSkills, awbReadSkillFile } from '../awb/fsBridge.js';

/** 独立蒸馏工作区名前缀（顶层 workspace，不挂在用户项目下）。 */
export const AWB_LEARN_WORKSPACE_PREFIX = 'learn-';

/** 把 runId 压成 Server 合法工作区名：`learn-<12hex>`。 */
export function awbLearnWorkspaceName(runId: string): string {
  const compact = runId.replace(/[^a-zA-Z0-9]/g, '').toLowerCase().slice(0, 12) || 'run';
  return `${AWB_LEARN_WORKSPACE_PREFIX}${compact}`;
}

export interface AwbLearnTarget {
  workspace: string;
  /** worktree 子路径（'' 表示普通工作区）。 */
  rel: string;
}

export function awbLearnTarget(workdir: string): AwbLearnTarget {
  // ssh:// 项目先换算成它在 Server 上的 scratch 工作区, 否则会取路径最后一段
  // 当工作区名, 落到别人的工作区上。
  const { workspace, rel } = parseAwbWorkdirParts(awbServerWorkdir(workdir) ?? workdir);
  return { workspace, rel };
}

/** Server 相对路径（含 rel 前缀）→ 无前缀的工作区相对路径。 */
function serverRel(rel: string, p: string): string {
  if (!rel) return p;
  const prefix = `${rel}/`;
  return p.startsWith(prefix) ? p.slice(prefix.length) : p;
}

/** 蒸馏会话的逻辑 workdir（独立工作区根，不挂用户项目）。 */
export function awbLearnWorkdir(_target: AwbLearnTarget, runId: string): string {
  return `awb://${awbLearnWorkspaceName(runId)}`;
}

/** 蒸馏产物在 Server 上的扫描根（独立工作区根目录）。 */
export function awbLearnServerDir(_target: AwbLearnTarget, _runId: string): string {
  return '';
}

/** 确保独立蒸馏工作区存在（cc-mgr 的 SDK cwd 必须是已存在目录）。 */
export async function ensureAwbLearnServerDir(
  _target: AwbLearnTarget,
  runId: string,
): Promise<string> {
  const { awbEnsureWorkspaceNamed } = await import('../awb/fsBridge.js');
  const name = awbLearnWorkspaceName(runId);
  await awbEnsureWorkspaceNamed(name, { createIfMissing: true });
  const { broadcastAwbWorkspaceChanged } = await import('../awb/ipc.js');
  broadcastAwbWorkspaceChanged();
  return name;
}

/** 递归拉取 Server 目录到本地（产物审查 / skill 缓存共用）。 */
export async function syncAwbDirToLocal(
  workdir: string,
  serverDir: string,
  localDir: string,
): Promise<void> {
  const client = getAwbClientOrThrow();
  await fs.promises.mkdir(localDir, { recursive: true });
  const workspace = parseAwbWorkdirParts(workdir).workspace;
  const res = await client.rpc<{
    items?: Array<{ type?: string; relPath?: string }>;
    truncated?: boolean;
  }>('fs_tree', { workspace, path: serverDir, cap: 2000, max_depth: 20 });
  const items = Array.isArray(res.items) ? res.items : [];
  for (const item of items) {
    const relPath = String(item?.relPath ?? '').replace(/\\/g, '/');
    if (!relPath) continue;
    if (item.type === 'dir' || item.type === 'directory') continue;
    const rel = serverRel(serverDir, relPath);
    const dest = path.join(localDir, rel.split('/').join(path.sep));
    await fs.promises.mkdir(path.dirname(dest), { recursive: true });
    // fs_read 文本读取；二进制/失败时跳过（审查与 skill 缓存不需要完整二进制）。
    try {
      const text = await client.rpc<{ content?: string }>('fs_read', {
        workspace: parseAwbWorkdirParts(workdir).workspace,
        path: relPath,
      });
      if (typeof text?.content === 'string') {
        await fs.promises.writeFile(dest, text.content, 'utf8');
      }
    } catch {
      // 二进制文件：跳过（diff/审查用文本足够）。
    }
  }
}

/** 蒸馏结束：删独立工作区账本行和磁盘。只对 learn-* 生效。 */
export async function cleanupAwbLearnServerDir(_target: AwbLearnTarget, runId: string): Promise<void> {
  const workspace = awbLearnWorkspaceName(runId);
  const client = getAwbClientOrThrow();
  await client
    .rpc('workspace_delete', { name: workspace, confirm_name: workspace })
    .catch(() => undefined);
  const { broadcastAwbWorkspaceChanged } = await import('../awb/ipc.js');
  broadcastAwbWorkspaceChanged();
}

/** AWB 个人技能清单，给蒸馏 prompt 当「改 vs 加」依据。 */
export async function listAwbInstalledSkillsIndex(): Promise<{
  entries: Array<{ name: string; description: string; absolutePath: string }>;
  truncatedCount: number;
}> {
  const remote = await awbListAllSkills('awb://default').catch(() => []);
  const entries = remote
    .filter((s) => s.kind !== 'command')
    .map((s) => ({
      name: s.name,
      description: s.description ?? '',
      absolutePath: s.path ?? `awb://personal/.claude/skills/${s.name}`,
    }));
  return { entries, truncatedCount: 0 };
}

/** 拉取 operator HOME 上已装 skill 到本地缓存目录；返回缓存路径，无则 null。 */
export async function pullAwbSkillToCache(
  name: string,
  cacheDir: string,
): Promise<string | null> {
  const client = getAwbClientOrThrow();
  const remote = await awbListAllSkills('awb://default').catch(() => []);
  const skill = remote.find((s) => s.name === name);
  if (!skill || !skill.path) return null;
  await fs.promises.mkdir(cacheDir, { recursive: true });

  const baseRemote = skill.path.replace(/\\/g, '/').replace(/\/+$/, '');
  // 递归列文件（skill_list_files 只列一层，逐层展开）。
  const seen = new Set<string>();
  const queue = [baseRemote];
  while (queue.length > 0) {
    const dir = queue.shift()!;
    if (seen.has(dir)) continue;
    seen.add(dir);
    const entries = await awbListSkillFiles(dir).catch(() => []);
    for (const entry of entries) {
      const remotePath = `${dir}/${entry.name}`;
      if (entry.kind === 'dir') {
        queue.push(remotePath);
        continue;
      }
      const rel = remotePath.startsWith(`${baseRemote}/`)
        ? remotePath.slice(baseRemote.length + 1)
        : entry.name;
      const dest = path.join(cacheDir, rel.split('/').join(path.sep));
      await fs.promises.mkdir(path.dirname(dest), { recursive: true });
      try {
        const { content } = await awbReadSkillFile(remotePath);
        await fs.promises.writeFile(dest, content, 'utf8');
      } catch {
        // 二进制等读取失败跳过。
      }
    }
  }
  return cacheDir;
}

/** zip 本地提案目录 → skill_install_package 装进 operator HOME。 */
export async function installAwbLearnedSkill(
  proposalDir: string,
  name: string,
): Promise<{ name: string; absolutePath: string }> {
  const { zipDirectoryContents } = await import('../skillhub/zipDirectory.js');
  const zipBytes = await zipDirectoryContents(proposalDir);
  const out = await awbInstallSkillPackage({ zipBytes, name, overwrite: true });
  return {
    name: out.name || name,
    absolutePath: out.path ?? `awb://personal/.claude/skills/${out.name || name}`,
  };
}
