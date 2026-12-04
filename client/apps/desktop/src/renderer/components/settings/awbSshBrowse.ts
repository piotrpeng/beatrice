/**
 * AWB SSH directory-browser helpers.
 *
 * Settings can list remote dirs through `ssh_fs_list` (node helper) and turn
 * the current directory into a sidebar project. Path joining stays POSIX: AWB
 * SSH remotes are Linux/macOS hosts, never Windows.
 */

import { posixJoin, posixParent } from '@/components/new-chat/remoteBrowseAdapters';

export interface AwbSshBrowseEntry {
  name: string;
  kind: 'dir' | 'symlink';
  childPath: string;
}

export interface AwbSshListResult {
  path: string;
  entries: Array<{ name?: unknown; type?: unknown }>;
}

export function isHiddenName(name: string): boolean {
  return name.startsWith('.') && name !== '.' && name !== '..';
}

export function normalizeProjectDir(path: string): string {
  const trimmed = path.trim();
  if (!trimmed) return '';
  if (trimmed === '/') return '/';
  return trimmed.replace(/\/+$/, '');
}

export { sshProjectBasename as defaultProjectName, sshProjectDisplayName as displayProjectName } from '../../../shared/awbProfile';

export function alreadyAdded(existing: readonly string[], path: string): boolean {
  const target = normalizeProjectDir(path);
  if (!target) return false;
  return existing.some((dir) => normalizeProjectDir(dir) === target);
}

export function parentOf(path: string): string | null {
  const current = normalizeProjectDir(path) || '/';
  if (current === '/') return null;
  const parent = posixParent(current);
  if (!parent || parent === current) return null;
  return parent;
}

export function filterBrowsableEntries(
  entries: ReadonlyArray<{ name?: unknown; type?: unknown }>,
  resolvedPath: string,
  showHidden: boolean,
): AwbSshBrowseEntry[] {
  const out: AwbSshBrowseEntry[] = [];
  for (const entry of entries) {
    const name = String(entry?.name ?? '').trim();
    if (!name || name === '.' || name === '..') continue;
    if (entry?.type !== 'dir' && entry?.type !== 'link') continue;
    if (!showHidden && isHiddenName(name)) continue;
    out.push({
      name,
      kind: entry.type === 'link' ? 'symlink' : 'dir',
      childPath: posixJoin(resolvedPath, name),
    });
  }
  return out;
}

export function parseSshListResult(raw: unknown, fallbackPath: string): AwbSshListResult {
  const rec = raw && typeof raw === 'object' ? (raw as { path?: unknown; entries?: unknown }) : {};
  return {
    path: String(rec.path ?? fallbackPath),
    entries: Array.isArray(rec.entries) ? (rec.entries as AwbSshListResult['entries']) : [],
  };
}

export interface AwbSshBrowseHost {
  id: string;
  host: string;
  port: number;
  user: string;
  projects: Array<{ dir: string }>;
}

/**
 * 解析 `ssh_host_list` 返回的 hosts,只取浏览需要的字段。新会话下拉「添加远程项目」
 * 与设置页按行打开共用同一份解析,字段缺省时给安全默认值。
 */
export function parseAwbSshBrowseHosts(raw: unknown): AwbSshBrowseHost[] {
  const rec = raw && typeof raw === 'object' ? (raw as { hosts?: unknown }) : {};
  const list = Array.isArray(rec.hosts) ? rec.hosts : [];
  const hosts: AwbSshBrowseHost[] = [];
  for (const item of list) {
    const id = String((item as { id?: unknown })?.id ?? '').trim();
    if (!id) continue;
    const projects = Array.isArray((item as { projects?: unknown })?.projects)
      ? ((item as { projects?: unknown }).projects as Array<Record<string, unknown>>)
          .map((p) => ({ dir: String(p?.dir ?? '').trim() }))
          .filter((p) => p.dir)
      : [];
    hosts.push({
      id,
      host: String((item as { host?: unknown })?.host ?? '').trim(),
      port: Number((item as { port?: unknown })?.port ?? 22),
      user: String((item as { user?: unknown })?.user ?? '').trim(),
      projects,
    });
  }
  return hosts;
}
