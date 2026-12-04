/**
 * File-tree git decorations: kind roll-up, ghost deleted rows, changes-only filter.
 */

import type { DirEntry } from '../hooks/useFileTree';
import { parentRelPath } from './fileMutationPaths';

export const GIT_DECORATION_KINDS = [
  'untracked',
  'added',
  'modified',
  'deleted',
  'renamed',
] as const;

export type GitDecorationKind = (typeof GIT_DECORATION_KINDS)[number];

export const GIT_KIND_PRIORITY: Record<GitDecorationKind, number> = {
  untracked: 5,
  added: 4,
  deleted: 3,
  renamed: 2,
  modified: 1,
};

export const GIT_KIND_LETTER: Record<GitDecorationKind, string> = {
  untracked: 'U',
  added: 'A',
  modified: 'M',
  deleted: 'D',
  renamed: 'R',
};

export const GIT_KIND_CLASS: Record<GitDecorationKind, string> = {
  untracked: 'text-[var(--git-untracked)]',
  added: 'text-[var(--git-added)]',
  modified: 'text-[var(--git-modified)]',
  renamed: 'text-[var(--git-renamed)]',
  deleted: 'text-[var(--git-deleted)]',
};

/** ZCode `text-git-ignored` = `--color-foreground-subtlest`（浅 40% / 深 30% 灰）。 */
export const GIT_IGNORED_CLASS = 'text-[var(--git-ignored)]';

// 字母徽章:ZCode 用 text-git-*/70(70% 透明)。
export const GIT_KIND_LETTER_CLASS: Record<GitDecorationKind, string> = {
  untracked: 'text-[var(--git-untracked)] opacity-70',
  added: 'text-[var(--git-added)] opacity-70',
  modified: 'text-[var(--git-modified)] opacity-70',
  renamed: 'text-[var(--git-renamed)] opacity-70',
  deleted: 'text-[var(--git-deleted)] opacity-70',
};

// 文件夹子项变更圆点:ZCode 用 bg-git-*/60(60% 透明)。
export const GIT_KIND_DOT_CLASS: Record<GitDecorationKind, string> = {
  untracked: 'bg-[var(--git-untracked)]',
  added: 'bg-[var(--git-added)]',
  modified: 'bg-[var(--git-modified)]',
  renamed: 'bg-[var(--git-renamed)]',
  deleted: 'bg-[var(--git-deleted)]',
};

export const GIT_KIND_I18N: Record<GitDecorationKind, string> = {
  untracked: 'ccAgent.workdirBrowse.gitStatus.untracked',
  added: 'ccAgent.workdirBrowse.gitStatus.added',
  modified: 'ccAgent.workdirBrowse.gitStatus.modified',
  deleted: 'ccAgent.workdirBrowse.gitStatus.deleted',
  renamed: 'ccAgent.workdirBrowse.gitStatus.renamed',
};

export function pickGitKind(left: GitDecorationKind, right: GitDecorationKind): GitDecorationKind {
  return GIT_KIND_PRIORITY[left] >= GIT_KIND_PRIORITY[right] ? left : right;
}

export function basenameRel(relPath: string): string {
  const slash = relPath.lastIndexOf('/');
  return slash < 0 ? relPath : relPath.slice(slash + 1);
}

export function rollupFolderKinds(
  statusByPath: ReadonlyMap<string, GitDecorationKind>,
): Map<string, GitDecorationKind> {
  const folder = new Map<string, GitDecorationKind>();
  for (const [path, kind] of statusByPath) {
    let cursor = parentRelPath(path);
    for (;;) {
      const prev = folder.get(cursor);
      folder.set(cursor, prev ? pickGitKind(prev, kind) : kind);
      if (cursor === '') break;
      cursor = parentRelPath(cursor);
    }
  }
  return folder;
}

/**
 * 「某目录下有 dirty 后代」的判定,旧实现是对全 status map 逐条 startsWith 的
 * 线性扫描(O(paths) 每次询问);现在随 status 一次性预计算全部 dirty 祖先
 * (O(paths × 深度) 构建一次),行渲染时 Set.has O(1)。
 */
export function dirtyAncestorSetFromStatus(
  statusByPath: ReadonlyMap<string, GitDecorationKind>,
): ReadonlySet<string> {
  const ancestors = new Set<string>();
  for (const path of statusByPath.keys()) {
    let cursor = parentRelPath(path);
    while (cursor !== '' && !ancestors.has(cursor)) {
      ancestors.add(cursor);
      cursor = parentRelPath(cursor);
    }
  }
  return ancestors;
}

function pathHasDirtyChild(
  relPath: string,
  statusByPath: ReadonlyMap<string, GitDecorationKind>,
  dirtyAncestors?: ReadonlySet<string>,
): boolean {
  if (dirtyAncestors) return dirtyAncestors.has(relPath);
  const prefix = `${relPath}/`;
  for (const path of statusByPath.keys()) {
    if (path.startsWith(prefix)) return true;
  }
  return false;
}

/** path → 该目录直属(parentRelPath 命中)的 status 条目,由 groupStatusByParent 建一次。 */
export type GitStatusByParent = ReadonlyMap<string, ReadonlyArray<readonly [string, GitDecorationKind]>>;

/**
 * 把 statusByPath 按 parentRelPath 分桶,供 mergeGhostEntries 按目录取候选,
 * 不必每个展开目录各自把整张 statusByPath 扫一遍。调用方(FileTreeView 的
 * flattenTree)建一次,同一轮渲染里的所有 childrenOf 调用共享。
 */
export function groupStatusByParent(
  statusByPath: ReadonlyMap<string, GitDecorationKind>,
): GitStatusByParent {
  const byParent = new Map<string, Array<readonly [string, GitDecorationKind]>>();
  for (const [path, kind] of statusByPath) {
    const parent = parentRelPath(path);
    const bucket = byParent.get(parent);
    if (bucket) bucket.push([path, kind]);
    else byParent.set(parent, [[path, kind]]);
  }
  return byParent;
}

export function mergeGhostEntries(
  parentRel: string,
  listed: readonly DirEntry[],
  statusByPath: ReadonlyMap<string, GitDecorationKind>,
  dirtyAncestors?: ReadonlySet<string>,
  byParent?: GitStatusByParent,
): DirEntry[] {
  if (statusByPath.size === 0) return listed.slice();
  const listedSet = new Set(listed.map((entry) => entry.relPath));
  const extra: DirEntry[] = [];
  const candidates: Iterable<readonly [string, GitDecorationKind]> = byParent
    ? (byParent.get(parentRel) ?? [])
    : statusByPath;
  for (const [path, kind] of candidates) {
    if (!byParent && parentRelPath(path) !== parentRel) continue;
    if (listedSet.has(path)) continue;
    const isDir = kind === 'untracked' && pathHasDirtyChild(path, statusByPath, dirtyAncestors);
    extra.push({
      name: basenameRel(path) || path,
      relPath: path,
      type: isDir ? 'directory' : 'file',
      size: 0,
      mtimeMs: 0,
    });
  }
  if (extra.length === 0) return listed.slice();
  const merged = listed.concat(extra);
  merged.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });
  return merged;
}

export function normalizeGitRelPath(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

export function listedRelPaths(
  entries: ReadonlyMap<string, readonly DirEntry[]>,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const children of entries.values()) {
    for (const entry of children) {
      const path = normalizeGitRelPath(entry.relPath);
      if (!path || seen.has(path)) continue;
      seen.add(path);
      out.push(path);
    }
  }
  return out;
}

export function ignoredPathSetFromList(paths: readonly string[]): Set<string> {
  const set = new Set<string>();
  for (const raw of paths) {
    const path = normalizeGitRelPath(raw);
    if (path) set.add(path);
  }
  return set;
}

export function inheritUntrackedKind(
  relPath: string,
  statusByPath: ReadonlyMap<string, GitDecorationKind>,
): GitDecorationKind | undefined {
  const own = statusByPath.get(relPath);
  if (own) return own;
  let cursor = parentRelPath(relPath);
  for (;;) {
    if (statusByPath.get(cursor) === 'untracked') return 'untracked';
    if (cursor === '') break;
    cursor = parentRelPath(cursor);
  }
  return undefined;
}

export function shouldShowInChangesOnly(
  relPath: string,
  statusByPath: ReadonlyMap<string, GitDecorationKind>,
  folderKinds: ReadonlyMap<string, GitDecorationKind>,
): boolean {
  if (statusByPath.has(relPath) || folderKinds.has(relPath)) return true;
  return inheritUntrackedKind(relPath, statusByPath) === 'untracked';
}

/** ZCode: own porcelain wins; else ignored; Kwork still inherits U after that. */
export function resolveRowGitKind(
  relPath: string,
  statusByPath: ReadonlyMap<string, GitDecorationKind> | undefined,
  ignoredPathSet?: ReadonlySet<string>,
): GitDecorationKind | 'ignored' | undefined {
  const path = normalizeGitRelPath(relPath);
  const own = statusByPath?.get(relPath) ?? statusByPath?.get(path);
  if (own) return own;
  if (ignoredPathSet?.has(path)) return 'ignored';
  if (statusByPath) return inheritUntrackedKind(relPath, statusByPath);
  return undefined;
}

export function statusMapFromFiles(
  files: ReadonlyArray<{ path: string; kind: GitDecorationKind }>,
): Map<string, GitDecorationKind> {
  const map = new Map<string, GitDecorationKind>();
  for (const file of files) {
    const path = file.path.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!path) continue;
    const prev = map.get(path);
    map.set(path, prev ? pickGitKind(prev, file.kind) : file.kind);
  }
  return map;
}
