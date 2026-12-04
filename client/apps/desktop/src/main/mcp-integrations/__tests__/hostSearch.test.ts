/**
 * host_glob / host_grep —— Claude 在用户这台机器上「按名字找」与「按内容搜」
 * 的唯一手段(它的原生 Glob / Grep 指向的是会话所在的服务器)。
 *
 * 这里跑的是真实文件系统:遍历、忽略规则、glob 翻译和上下文行都只有在真目录上
 * 才验得准。
 *
 * 两个传输各跑一遍同一组行为断言:打包 ripgrep 可用时走 rg(主路径),取不到时
 * 回落纯 Node 遍历。两者必须给出**同一份结果** —— 这正是这套用例要锁住的东西。
 */

import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => tmpdir() } }));

import { globHostFiles, grepHostFiles, globToRegExp } from '../host-search.js';

/** 打包 ripgrep 的路径(与 file-browser 同一份二进制);CI/未下载时不存在。 */
const BUNDLED_RG = path.resolve(
  __dirname,
  '../../../../../../apps/ripgrep-bin',
  `${process.platform}-${process.arch}`,
  process.platform === 'win32' ? 'rg.exe' : 'rg',
);
const hasRg = existsSync(BUNDLED_RG);

let root: string;

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'host-search-'));
  await mkdir(path.join(root, 'src', 'deep'), { recursive: true });
  await mkdir(path.join(root, 'tests'), { recursive: true });
  await mkdir(path.join(root, 'node_modules', 'pkg'), { recursive: true });
  await mkdir(path.join(root, '.git'), { recursive: true });
  await writeFile(path.join(root, 'readme.md'), 'alpha\nBETA\n');
  await writeFile(path.join(root, 'src', 'a.ts'), 'const beta = 1;\nexport default beta;\n');
  await writeFile(path.join(root, 'src', 'b.js'), 'var x = 2;\n');
  await writeFile(path.join(root, 'src', 'deep', 'c.ts'), 'line1\nbeta here\nline3\n');
  await writeFile(path.join(root, 'tests', 'd.test.ts'), 'describe("beta", () => {});\n');
  await writeFile(path.join(root, 'node_modules', 'pkg', 'index.js'), 'beta in a dep\n');
  await writeFile(path.join(root, '.git', 'config'), 'beta in git\n');
  await writeFile(path.join(root, 'blob.bin'), Buffer.from([0x50, 0x00, 0x4b, 0x03]));
});

describe('globToRegExp', () => {
  it('matches a bare pattern at any depth, like the local Glob tool', () => {
    const re = globToRegExp('*.ts');
    expect(re.test('a.ts')).toBe(true);
    expect(re.test('src/deep/c.ts')).toBe(true);
    expect(re.test('a.js')).toBe(false);
  });

  it('treats `**/` as any number of directories, including none', () => {
    const re = globToRegExp('src/**/*.ts');
    // The zero-directory case is the one a naive translation drops.
    expect(re.test('src/a.ts')).toBe(true);
    expect(re.test('src/deep/c.ts')).toBe(true);
    expect(re.test('tests/d.ts')).toBe(false);
  });

  it('keeps a single star inside one path segment', () => {
    const re = globToRegExp('src/*.ts');
    expect(re.test('src/a.ts')).toBe(true);
    expect(re.test('src/deep/c.ts')).toBe(false);
  });

  it('does not let a dot in the pattern match any character', () => {
    expect(globToRegExp('a.ts').test('axts')).toBe(false);
  });
});

/**
 * 同一组断言在两种传输下各跑一次。`rg` 用例在没有打包二进制的环境里跳过 ——
 * 那种环境下产品也只会走回落,跳过的正是取不到的那条。
 */
const transports: Array<{ name: string; rgPath: string | undefined }> = [
  { name: 'node walk (fallback)', rgPath: undefined },
  ...(hasRg ? [{ name: 'ripgrep', rgPath: BUNDLED_RG }] : []),
];

for (const { name, rgPath } of transports) {
  describe(`globHostFiles [${name}]`, () => {
    it('finds matching files at every depth', async () => {
      const r = await globHostFiles(root, '*.ts', { rgPath });
      expect(r.files).toEqual(['src/a.ts', 'src/deep/c.ts', 'tests/d.test.ts']);
    });

    it('honours a path-shaped pattern', async () => {
      const r = await globHostFiles(root, 'src/**/*.ts', { rgPath });
      expect(r.files).toEqual(['src/a.ts', 'src/deep/c.ts']);
    });

    it('skips heavy and dot directories', async () => {
      const r = await globHostFiles(root, '*', { rgPath });
      expect(r.files.some((f) => f.startsWith('node_modules/'))).toBe(false);
      expect(r.files.some((f) => f.startsWith('.git/'))).toBe(false);
    });

    it('flags truncation instead of silently returning a short list', async () => {
      const r = await globHostFiles(root, '*', { cap: 2, rgPath });
      expect(r.files).toHaveLength(2);
      expect(r.truncated).toBe(true);
    });
  });

  describe(`grepHostFiles [${name}]`, () => {
    it('reports path, line number and the matching line', async () => {
      const r = await grepHostFiles(root, 'beta', { glob: '*.ts', rgPath });
      expect(r.matches).toContain('src/a.ts:1:const beta = 1;');
      expect(r.matches).toContain('src/deep/c.ts:2:beta here');
    });

    it('is case sensitive unless asked otherwise', async () => {
      const sensitive = await grepHostFiles(root, 'BETA', { rgPath });
      expect(sensitive.matches.some((m) => m.includes('readme.md'))).toBe(true);
      const insensitive = await grepHostFiles(root, 'BETA', { caseInsensitive: true, rgPath });
      expect(insensitive.matches.some((m) => m.includes('src/a.ts'))).toBe(true);
    });

    it('returns context lines so a second read is not needed', async () => {
      const r = await grepHostFiles(root, 'beta here', { before: 1, after: 1, rgPath });
      expect(r.matches).toEqual([
        'src/deep/c.ts-1-line1',
        'src/deep/c.ts:2:beta here',
        'src/deep/c.ts-3-line3',
      ]);
    });

    it('does not repeat a line shared by two adjacent matches (rg context semantics)', async () => {
      const dir = await mkdtemp(path.join(tmpdir(), 'host-adjacent-'));
      await writeFile(path.join(dir, 'f.txt'), 'l1\nbeta A\nbeta B\nl4\n');
      const r = await grepHostFiles(dir, 'beta', { before: 1, after: 1, rgPath });
      // Line 3 is a match, not also the after-context of line 2 — each line once.
      expect(r.matches).toEqual([
        'f.txt-1-l1',
        'f.txt:2:beta A',
        'f.txt:3:beta B',
        'f.txt-4-l4',
      ]);
    });

    it('lists only the files when asked, for scoping a search', async () => {
      const r = await grepHostFiles(root, 'beta', {
        outputMode: 'files_with_matches',
        glob: '*.ts',
        rgPath,
      });
      expect(r.matches).toEqual(['src/a.ts', 'src/deep/c.ts', 'tests/d.test.ts']);
    });

    it('counts per file, omitting files with no match', async () => {
      const r = await grepHostFiles(root, 'beta', { outputMode: 'count', glob: '*.ts', rgPath });
      expect(r.matches).toContain('src/a.ts:2');
      expect(r.matches.some((m) => m.startsWith('src/b.js'))).toBe(false);
    });

    it('treats the pattern literally when fixedStrings is set', async () => {
      expect((await grepHostFiles(root, 'b.ta', { fixedStrings: true, rgPath })).matches).toEqual([]);
      // The same pattern as a regex does match, which is what makes the flag useful.
      expect((await grepHostFiles(root, 'b.ta', { rgPath })).matches.length).toBeGreaterThan(0);
    });

    it('skips binaries and dependency directories', async () => {
      const r = await grepHostFiles(root, 'beta', { rgPath });
      expect(r.matches.some((m) => m.startsWith('node_modules/'))).toBe(false);
      expect(r.matches.some((m) => m.startsWith('blob.bin'))).toBe(false);
    });

    it('reports a bad regular expression instead of throwing something opaque', async () => {
      await expect(grepHostFiles(root, '([', { rgPath })).rejects.toThrow(
        /invalid regular expression/,
      );
    });

    it('stops at maxMatches and says so', async () => {
      const r = await grepHostFiles(root, 'beta', { maxMatches: 1, rgPath });
      expect(r.matches).toHaveLength(1);
      expect(r.truncated).toBe(true);
    });
  });
}

describe('grepHostFiles honors .gitignore (ripgrep only)', () => {
  it.runIf(hasRg)('excludes a gitignored directory the node walk would include', async () => {
    const repo = await mkdtemp(path.join(tmpdir(), 'host-gitignore-'));
    await mkdir(path.join(repo, 'generated'), { recursive: true });
    await mkdir(path.join(repo, 'src'), { recursive: true });
    await mkdir(path.join(repo, '.git'), { recursive: true });
    await writeFile(path.join(repo, 'generated', 'big.gen.ts'), 'findme-ignored\n');
    await writeFile(path.join(repo, 'src', 'a.ts'), 'findme-kept\n');
    await writeFile(path.join(repo, '.gitignore'), 'generated/\n');

    const r = await grepHostFiles(repo, 'findme', { rgPath: BUNDLED_RG });
    expect(r.matches.some((m) => m.includes('src/a.ts'))).toBe(true);
    expect(r.matches.some((m) => m.includes('generated'))).toBe(false);
  });

  it.runIf(hasRg)('honors .gitignore even outside a git repo (--no-require-git)', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'host-nogit-'));
    await mkdir(path.join(dir, 'generated'), { recursive: true });
    await writeFile(path.join(dir, 'generated', 'g.ts'), 'findme-ignored\n');
    await writeFile(path.join(dir, '.gitignore'), 'generated/\n');

    const r = await grepHostFiles(dir, 'findme', { rgPath: BUNDLED_RG });
    expect(r.matches).toEqual([]);
  });
});

describe('grepHostFiles falls back when rg cannot be spawned', () => {
  it('uses the node walk when the rg path does not exist', async () => {
    const r = await grepHostFiles(root, 'beta', {
      glob: '*.ts',
      rgPath: path.join(root, 'nope-rg'),
    });
    expect(r.matches).toContain('src/a.ts:1:const beta = 1;');
  });

  it.runIf(hasRg)('does not swallow a real regex error as a fallback', async () => {
    // A missing binary is a spawn failure (fall back); a bad pattern is a real
    // error and must surface, not silently re-run under the node engine.
    await expect(grepHostFiles(root, '([', { rgPath: BUNDLED_RG })).rejects.toThrow(
      /invalid regular expression/,
    );
  });
});
