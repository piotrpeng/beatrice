import { describe, expect, it } from 'vitest';

import {
  canMoveEntry,
  findEntryByRelPath,
  isValidEntryName,
  migrateExpandedPaths,
  migratePathPrefix,
  movedPath,
  mutationAffectsSelectedFile,
  parentRelPath,
  renamedSiblingPath,
  resolveTreeMoveDestDir,
} from '../fileMutationPaths';

describe('fileMutationPaths', () => {
  it('recognizes a selected file affected by file or directory mutation', () => {
    expect(mutationAffectsSelectedFile('src/a.ts', 'src/a.ts')).toBe(true);
    expect(mutationAffectsSelectedFile('src', 'src/a.ts')).toBe(true);
    expect(mutationAffectsSelectedFile('source', 'src/a.ts')).toBe(false);
    expect(mutationAffectsSelectedFile('src', null)).toBe(false);
  });

  it('migrates exact and descendant selections without touching siblings', () => {
    expect(migratePathPrefix('src', 'src', 'lib')).toBe('lib');
    expect(migratePathPrefix('src/a.ts', 'src', 'lib')).toBe('lib/a.ts');
    expect(migratePathPrefix('source/a.ts', 'src', 'lib')).toBe('source/a.ts');
  });

  it('builds a renamed sibling path and validates a basename', () => {
    expect(renamedSiblingPath('src/a.ts', 'b.ts')).toBe('src/b.ts');
    expect(renamedSiblingPath('a.ts', 'b.ts')).toBe('b.ts');
    expect(isValidEntryName('b.ts')).toBe(true);
    expect(isValidEntryName('.')).toBe(false);
    expect(isValidEntryName('../b.ts')).toBe(false);
    expect(isValidEntryName('a\\b.ts')).toBe(false);
  });

  it('resolves parent and destination paths for a tree move', () => {
    expect(parentRelPath('src/a.ts')).toBe('src');
    expect(parentRelPath('a.ts')).toBe('');
    expect(movedPath('src/a.ts', 'lib')).toBe('lib/a.ts');
    expect(movedPath('src/a.ts', '')).toBe('a.ts');
    expect(movedPath('a.ts', 'src')).toBe('src/a.ts');
  });

  it('rejects self, descendant, and same-parent tree moves', () => {
    expect(canMoveEntry('src', 'src')).toBe(false);
    expect(canMoveEntry('src', 'src/nested')).toBe(false);
    expect(canMoveEntry('src/a.ts', 'src')).toBe(false);
    expect(canMoveEntry('', 'lib')).toBe(false);
    expect(canMoveEntry('src/a.ts', 'lib')).toBe(true);
    expect(canMoveEntry('src/a.ts', '')).toBe(true);
  });

  it('maps a hover target to a valid destination folder', () => {
    expect(resolveTreeMoveDestDir('src/a.ts', { type: 'directory', relPath: 'lib' })).toBe('lib');
    expect(resolveTreeMoveDestDir('src/a.ts', { type: 'file', relPath: 'lib/b.ts' })).toBe('lib');
    expect(resolveTreeMoveDestDir('src/a.ts', { type: 'root' })).toBe('');
    expect(resolveTreeMoveDestDir('src/a.ts', { type: 'file', relPath: 'src/b.ts' })).toBeNull();
    expect(resolveTreeMoveDestDir('src', { type: 'directory', relPath: 'src/nested' })).toBeNull();
  });

  it('rewrites expanded folder prefixes after a move', () => {
    expect(migrateExpandedPaths(['src', 'src/nested', 'lib'], 'src', 'pkg')).toEqual({
      next: new Set(['pkg', 'pkg/nested', 'lib']),
      dirty: true,
    });
    expect(migrateExpandedPaths(['lib'], 'src', 'pkg')).toEqual({
      next: new Set(['lib']),
      dirty: false,
    });
  });

  it('finds a visible tree entry by relPath', () => {
    const entries = new Map([
      ['', [{ relPath: 'src' }, { relPath: 'README.md' }]],
      ['src', [{ relPath: 'src/a.ts' }]],
    ]);
    expect(findEntryByRelPath(entries, 'src/a.ts')).toEqual({ relPath: 'src/a.ts' });
    expect(findEntryByRelPath(entries, 'missing.ts')).toBeNull();
  });
});
