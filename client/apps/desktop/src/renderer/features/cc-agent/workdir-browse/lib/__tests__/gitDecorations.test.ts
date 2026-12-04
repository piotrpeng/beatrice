import { describe, expect, it } from 'vitest';

import {
  dirtyAncestorSetFromStatus,
  groupStatusByParent,
  inheritUntrackedKind,
  mergeGhostEntries,
  resolveRowGitKind,
  rollupFolderKinds,
  shouldShowInChangesOnly,
  statusMapFromFiles,
} from '../gitDecorations';
import type { DirEntry } from '../../hooks/useFileTree';

function file(relPath: string): DirEntry {
  const name = relPath.includes('/') ? relPath.slice(relPath.lastIndexOf('/') + 1) : relPath;
  return { name, relPath, type: 'file', size: 1, mtimeMs: 1 };
}

function dir(relPath: string): DirEntry {
  const name = relPath.includes('/') ? relPath.slice(relPath.lastIndexOf('/') + 1) : relPath;
  return { name, relPath, type: 'directory', size: 0, mtimeMs: 1 };
}

describe('gitDecorations', () => {
  it('does not synthesize a tracked parent folder as untracked', () => {
    const map = statusMapFromFiles([
      { path: 'docs/开发手册-本地启动.md', kind: 'untracked' },
      { path: 'README.md', kind: 'modified' },
    ]);
    expect(map.has('docs')).toBe(false);
    expect(map.get('README.md')).toBe('modified');
    expect(inheritUntrackedKind('docs/开发手册-本地启动.md', map)).toBe('untracked');
    const folders = rollupFolderKinds(map);
    expect(folders.get('docs')).toBe('untracked');
  });

  it('inherits U onto children of an untracked folder', () => {
    const map = statusMapFromFiles([{ path: 'desktop-deploy-test', kind: 'untracked' }]);
    expect(map.get('desktop-deploy-test')).toBe('untracked');
    expect(inheritUntrackedKind('desktop-deploy-test/x.py', map)).toBe('untracked');
  });

  it('does not mark a folder untracked when a descendant is modified', () => {
    const map = statusMapFromFiles([
      { path: 'src/a.ts', kind: 'untracked' },
      { path: 'src/b.ts', kind: 'modified' },
    ]);
    expect(map.has('src')).toBe(false);
    const folders = rollupFolderKinds(map);
    expect(folders.get('src')).toBe('untracked');
  });

  it('injects deleted files missing from the listing', () => {
    const listed = [file('keep.ts')];
    const status = statusMapFromFiles([{ path: 'gone.ts', kind: 'deleted' }]);
    const merged = mergeGhostEntries('', listed, status);
    expect(merged.map((e) => e.relPath).sort()).toEqual(['gone.ts', 'keep.ts']);
    expect(merged.find((e) => e.relPath === 'gone.ts')?.type).toBe('file');
  });

  it('filters to changed files and their ancestor folders', () => {
    const status = statusMapFromFiles([{ path: 'src/app.ts', kind: 'modified' }]);
    const folders = rollupFolderKinds(status);
    expect(shouldShowInChangesOnly('src', status, folders)).toBe(true);
    expect(shouldShowInChangesOnly('src/app.ts', status, folders)).toBe(true);
    expect(shouldShowInChangesOnly('docs', status, folders)).toBe(false);
    expect(shouldShowInChangesOnly('src/other.ts', status, folders)).toBe(false);
  });

  it('keeps untracked folders in the listing when filtering changes', () => {
    const listed = [dir('desktop-deploy-test'), file('README.md'), file('AGENTS.md')];
    const status = statusMapFromFiles([{ path: 'desktop-deploy-test/x.py', kind: 'untracked' }]);
    const folders = rollupFolderKinds(status);
    const merged = mergeGhostEntries('', listed, status).filter((entry) =>
      shouldShowInChangesOnly(entry.relPath, status, folders),
    );
    expect(merged.map((e) => e.relPath)).toEqual(['desktop-deploy-test']);
  });

  it('prefers porcelain over ignored, ignored over inherited U', () => {
    const status = statusMapFromFiles([
      { path: 'scratch', kind: 'untracked' },
      { path: 'tracked.log', kind: 'modified' },
    ]);
    const ignored = new Set(['build', 'scratch/tmp.log', 'tracked.log']);
    expect(resolveRowGitKind('tracked.log', status, ignored)).toBe('modified');
    expect(resolveRowGitKind('build', status, ignored)).toBe('ignored');
    expect(resolveRowGitKind('scratch/tmp.log', status, ignored)).toBe('ignored');
    expect(resolveRowGitKind('scratch/keep.py', status, ignored)).toBe('untracked');
    expect(shouldShowInChangesOnly('build', status, rollupFolderKinds(status))).toBe(false);
  });

  it('precomputes the dirty ancestor set once and answers containment in O(1)', () => {
    const status = statusMapFromFiles([
      { path: 'src/deep/nested/mod.ts', kind: 'modified' },
      { path: 'docs/开发手册.md', kind: 'untracked' },
      { path: 'README.md', kind: 'added' },
    ]);
    const dirtyAncestors = dirtyAncestorSetFromStatus(status);

    // 全部祖先(不含叶子自身)入集
    expect(dirtyAncestors.has('src')).toBe(true);
    expect(dirtyAncestors.has('src/deep')).toBe(true);
    expect(dirtyAncestors.has('src/deep/nested')).toBe(true);
    expect(dirtyAncestors.has('docs')).toBe(true);
    expect(dirtyAncestors.has('src/deep/nested/mod.ts')).toBe(false);
    expect(dirtyAncestors.has('README.md')).toBe(false);
    expect(dirtyAncestors.has('')).toBe(false);

    // 同一 status 重复构建幂等
    const again = dirtyAncestorSetFromStatus(status);
    expect([...again].sort()).toEqual([...dirtyAncestors].sort());
  });

  it('mergeGhostEntries keeps ghost-dir typing via the precomputed dirty ancestor set', () => {
    const listed = [file('keep.ts')];
    // porcelain 含 new-dir 本身(未展开目录只有目录行进 porcelain),
    // 又有未列出的子文件 → ghost 行按「有 dirty 后代」判型为 directory。
    const status = statusMapFromFiles([
      { path: 'new-dir', kind: 'untracked' },
      { path: 'new-dir/inner.ts', kind: 'untracked' },
    ]);
    const dirtyAncestors = dirtyAncestorSetFromStatus(status);
    const merged = mergeGhostEntries('', listed, status, dirtyAncestors);
    const ghost = merged.find((e) => e.relPath === 'new-dir');
    expect(ghost?.type).toBe('directory');
  });

  it('ghost typing consults the precomputed set instead of rescanning status keys (O(1) query)', () => {
    const listed = [file('keep.ts')];
    const status = statusMapFromFiles([{ path: 'new-dir', kind: 'untracked' }]);
    const dirtyAncestors = dirtyAncestorSetFromStatus(status);
    const byParent = groupStatusByParent(status);

    // 机械判据:旧线性扫(pathHasDirtyChild)对每次 ghost 判型重新迭代整张
    // status 表(for...of keys());预计算路径只做 Set.has。Map 的 for...of 走
    // [Symbol.iterator],keys() 走 keys() —— 两个口都挂计数,主循环恰 1 次,
    // 判型不再追加迭代 = 查询 O(1)。
    class CountingMap<K, V> extends Map<K, V> {
      iterCalls = 0;
      keysCalls = 0;
      override [Symbol.iterator](): MapIterator<[K, V]> {
        this.iterCalls += 1;
        return super[Symbol.iterator]();
      }
      override keys(): MapIterator<K> {
        this.keysCalls += 1;
        return super.keys();
      }
    }
    const counted = new CountingMap(status);
    mergeGhostEntries('', listed, counted, dirtyAncestors, byParent);
    // 传了 byParent 时主循环走的是分桶数组,不是这个 Map 本身。
    expect(counted.iterCalls).toBe(0);
    expect(counted.keysCalls).toBe(0);

    // 对照组:不传预计算集合(旧线性路径)→ 主循环 + 判型各迭代一次。
    const countedOld = new CountingMap(status);
    mergeGhostEntries('', listed, countedOld);
    expect(countedOld.iterCalls).toBe(1);
    expect(countedOld.keysCalls).toBe(1);
  });

  it('groupStatusByParent 只分桶一次,多个目录的 mergeGhostEntries 调用共享它、不重扫整张 status', () => {
    const listed = [file('keep.ts')];
    const status = statusMapFromFiles([
      { path: 'dirA/new-file.ts', kind: 'untracked' },
      { path: 'dirB/gone.ts', kind: 'deleted' },
      { path: 'root-file.ts', kind: 'modified' },
    ]);

    class CountingMap<K, V> extends Map<K, V> {
      iterCalls = 0;
      override [Symbol.iterator](): MapIterator<[K, V]> {
        this.iterCalls += 1;
        return super[Symbol.iterator]();
      }
    }
    const counted = new CountingMap(status);
    const byParent = groupStatusByParent(counted);
    expect(counted.iterCalls).toBe(1);

    mergeGhostEntries('dirA', listed, status, undefined, byParent);
    mergeGhostEntries('dirB', listed, status, undefined, byParent);
    mergeGhostEntries('', listed, status, undefined, byParent);

    // 分桶只建一次;逐目录调用之后,原始 status Map 再没被完整迭代过。
    expect(counted.iterCalls).toBe(1);
  });
});
