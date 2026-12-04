/** Pure helpers shared by doc-mode and right-sidebar file mutations. */
export function isValidEntryName(name: string): boolean {
  return name.length > 0 && name !== '.' && name !== '..' && !/[\\/]/.test(name);
}

/** True when mutating entryPath also mutates the selected file itself. */
export function mutationAffectsSelectedFile(
  entryPath: string,
  selectedFilePath: string | null,
): boolean {
  return (
    selectedFilePath !== null &&
    (selectedFilePath === entryPath || selectedFilePath.startsWith(`${entryPath}/`))
  );
}

/** Move a selected path along with a renamed file or directory prefix. */
export function migratePathPrefix(
  selectedFilePath: string,
  oldPrefix: string,
  newPrefix: string,
): string {
  if (selectedFilePath === oldPrefix) return newPrefix;
  if (selectedFilePath.startsWith(`${oldPrefix}/`)) {
    return `${newPrefix}/${selectedFilePath.slice(oldPrefix.length + 1)}`;
  }
  return selectedFilePath;
}

export function renamedSiblingPath(oldPath: string, newName: string): string {
  const slashIndex = oldPath.lastIndexOf('/');
  return slashIndex < 0 ? newName : `${oldPath.slice(0, slashIndex)}/${newName}`;
}

/** Parent folder relPath. Root-level entries return ''. */
export function parentRelPath(relPath: string): string {
  const slashIndex = relPath.lastIndexOf('/');
  return slashIndex < 0 ? '' : relPath.slice(0, slashIndex);
}

export function findEntryByRelPath<T extends { relPath: string }>(
  entries: ReadonlyMap<string, readonly T[]>,
  relPath: string,
): T | null {
  const list = entries.get(parentRelPath(relPath));
  if (!list) return null;
  return list.find((entry) => entry.relPath === relPath) ?? null;
}

/** Destination path after moving `fromRel` into `destDirRel` ('' = workdir root). */
export function movedPath(fromRel: string, destDirRel: string): string {
  const slashIndex = fromRel.lastIndexOf('/');
  const name = slashIndex < 0 ? fromRel : fromRel.slice(slashIndex + 1);
  return destDirRel === '' ? name : `${destDirRel}/${name}`;
}

/**
 * True when `fromRel` can be moved into `destDirRel`.
 * Rejects: empty source, drop onto self, drop a folder into itself / a descendant,
 * and no-op moves that stay in the same parent.
 */
export function canMoveEntry(fromRel: string, destDirRel: string): boolean {
  if (!fromRel) return false;
  if (fromRel === destDirRel) return false;
  if (destDirRel === fromRel || destDirRel.startsWith(`${fromRel}/`)) return false;
  return parentRelPath(fromRel) !== destDirRel;
}

export type TreeMoveDropTarget =
  | { type: 'root' }
  | { type: 'file' | 'directory'; relPath: string };

/** Resolve a hover/drop target to a destination folder, or null if invalid. */
export function resolveTreeMoveDestDir(
  fromRel: string,
  target: TreeMoveDropTarget,
): string | null {
  const destDirRel =
    target.type === 'root'
      ? ''
      : target.type === 'directory'
        ? target.relPath
        : parentRelPath(target.relPath);
  return canMoveEntry(fromRel, destDirRel) ? destDirRel : null;
}

/** Remap a persisted/live expanded set after a file or folder path prefix change. */
export function migrateExpandedPaths(
  expanded: Iterable<string>,
  oldPrefix: string,
  newPrefix: string,
): { next: Set<string>; dirty: boolean } {
  const next = new Set<string>();
  let dirty = false;
  for (const path of expanded) {
    if (path === oldPrefix) {
      next.add(newPrefix);
      dirty = true;
    } else if (path.startsWith(`${oldPrefix}/`)) {
      next.add(`${newPrefix}/${path.slice(oldPrefix.length + 1)}`);
      dirty = true;
    } else {
      next.add(path);
    }
  }
  return { next, dirty };
}
