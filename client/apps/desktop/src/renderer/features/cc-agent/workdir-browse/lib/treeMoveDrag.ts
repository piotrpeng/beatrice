/**
 * Tree-internal move drag payload.
 *
 * HTML5 DataTransfer hides custom MIME getData() during dragover in Chromium.
 * Keep a module-level active payload so FileTreeView can decide dropEffect
 * while the pointer is still over another row. Composer mention drag stays on
 * its own MIME and is unaffected.
 */
export const TREE_MOVE_MIME = 'application/x-kwork-tree-move';

export interface TreeMovePayload {
  relPath: string;
  name: string;
  type: 'file' | 'directory';
}

let activeTreeMove: TreeMovePayload | null = null;

export function encodeTreeMovePayload(payload: TreeMovePayload): string {
  return JSON.stringify(payload);
}

export function decodeTreeMovePayload(raw: string): TreeMovePayload | null {
  try {
    const parsed = JSON.parse(raw) as Partial<TreeMovePayload>;
    if (parsed.type !== 'file' && parsed.type !== 'directory') return null;
    if (typeof parsed.relPath !== 'string' || parsed.relPath.length === 0) return null;
    if (typeof parsed.name !== 'string' || parsed.name.length === 0) return null;
    return { type: parsed.type, relPath: parsed.relPath, name: parsed.name };
  } catch {
    return null;
  }
}

export function beginTreeMove(payload: TreeMovePayload): void {
  activeTreeMove = payload;
}

export function peekTreeMove(): TreeMovePayload | null {
  return activeTreeMove;
}

export function endTreeMove(): void {
  activeTreeMove = null;
}

export function hasTreeMoveType(types: ArrayLike<string> | undefined): boolean {
  if (!types) return false;
  for (let i = 0; i < types.length; i++) {
    if (types[i] === TREE_MOVE_MIME) return true;
  }
  return false;
}
