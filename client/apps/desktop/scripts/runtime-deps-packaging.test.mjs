// Modified by the Kwork project.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { it, expect } from 'vitest';
import { copyRuntimeDependencyTrees } from '../forge-runtime-deps';
import {
  pruneNodePtyPrebuilds,
  prunePackagedMigrationSnapshots,
  prunePackagedRuntime,
} from '../forge-prune-runtime';
import { createMigrationRuntimeManifest } from '../src/main/localDb/migrationRunner';

it('reuses exact visible packages, preserves shadowed versions and terminates cycles', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-dependency-layout-'));
  try {
    const sources = path.join(root, 'sources');
    const make = (id, name, dependencies, code) => {
      const dir = path.join(sources, id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({ name, main: 'index.js', dependencies }),
      );
      fs.writeFileSync(path.join(dir, 'index.js'), code);
      return fs.realpathSync(dir);
    };
    const common1 = make('common1', 'common', {}, "module.exports = 'v1'");
    const common2 = make('common2', 'common', {}, "module.exports = 'v2'");
    const child = make(
      'child',
      'child',
      { common: '*', leaf: '*' },
      "module.exports = [require('common'), require('leaf')]",
    );
    const leaf = make(
      'leaf',
      'leaf',
      { common: '*', parent: '*' },
      "module.exports = require('common')",
    );
    const parent = make(
      'parent',
      'parent',
      { common: '*', child: '*' },
      "module.exports = [require('common'), require('child')]",
    );
    const resolve = (name, from) => {
      if (name === 'common') return from?.[0] === child ? common2 : common1;
      return { parent, child, leaf }[name];
    };
    const modules = path.join(root, 'output', 'node_modules');
    copyRuntimeDependencyTrees(['parent', 'common'], modules, resolve);
    const require = createRequire(path.join(root, 'output', 'probe.cjs'));
    expect(require('parent')).toEqual(['v1', ['v2', 'v1']]);
    expect(fs.existsSync(path.join(modules, 'parent', 'node_modules', 'common'))).toBe(false);
    const childModules = path.join(modules, 'parent', 'node_modules', 'child', 'node_modules');
    expect(fs.existsSync(path.join(childModules, 'common'))).toBe(true);
    // A nearer v2 shadows root v1, so leaf needs its own v1 even though root has it.
    expect(fs.existsSync(path.join(childModules, 'leaf', 'node_modules', 'common'))).toBe(true);
    expect(fs.existsSync(path.join(childModules, 'leaf', 'node_modules', 'parent'))).toBe(false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('removes only generated snapshots from the packaged migration metadata', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-migration-package-'));
  try {
    const source = path.resolve('drizzle');
    const target = path.join(root, 'drizzle');
    fs.cpSync(source, target, { recursive: true });
    const original = new Map();
    function collect(dir, relative = '') {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const key = path.join(relative, entry.name);
        if (entry.isDirectory()) collect(path.join(dir, entry.name), key);
        else original.set(key, fs.readFileSync(path.join(dir, entry.name)));
      }
    }
    collect(source);
    prunePackagedMigrationSnapshots(root);
    prunePackagedMigrationSnapshots(root);
    let removed = 0;
    for (const [relative, bytes] of original) {
      if (
        path.dirname(relative) === 'meta' &&
        /^\d{4}_snapshot\.json$/.test(path.basename(relative))
      ) {
        expect(fs.existsSync(path.join(target, relative))).toBe(false);
        removed++;
      } else expect(fs.readFileSync(path.join(target, relative)).equals(bytes)).toBe(true);
      expect(fs.readFileSync(path.join(source, relative)).equals(bytes)).toBe(true);
    }
    expect(removed).toBeGreaterThan(0);
    expect(createMigrationRuntimeManifest(target)).toEqual(createMigrationRuntimeManifest(source));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('prunes build-only SQLite files, ExcelJS browser bundles and foreign node-pty prebuilds', () => {
  const buildPath = fs.mkdtempSync(path.join(os.tmpdir(), 'kwork-prune-runtime-'));
  try {
    const modules = path.join(buildPath, 'node_modules');
    const removed = [
      ['better-sqlite3', 'deps', 'sqlite3', 'sqlite3.c'],
      ['better-sqlite3', 'src', 'better_sqlite3.cpp'],
      ['better-sqlite3', 'build', 'Release', 'obj', 'better_sqlite3', 'better_sqlite3.obj'],
      ['better-sqlite3', 'build', 'Release', 'obj.target', 'sqlite3.o'],
      ['better-sqlite3', 'build', 'Release', 'sqlite3.a'],
      ['exceljs', 'dist', 'exceljs.js.map'],
      ['node-pty', 'prebuilds', 'win32-arm64', 'pty.node'],
      ['node-pty', 'prebuilds', 'darwin-arm64', 'pty.node'],
    ];
    // Everything a packaged win32-x64 app loads at runtime must survive.
    const kept = [
      ['better-sqlite3', 'build', 'Release', 'better_sqlite3.node'],
      ['better-sqlite3', 'lib', 'database.js'],
      ['better-sqlite3', 'LICENSE'],
      ['exceljs', 'excel.js'],
      ['exceljs', 'lib', 'exceljs.nodejs.js'],
      ['exceljs', 'LICENSE'],
      ['node-pty', 'build', 'Release', 'pty.node'],
      ['node-pty', 'build', 'Release', 'conpty.node'],
      ['node-pty', 'prebuilds', 'win32-x64', 'pty.node'],
      ['node-pty', 'prebuilds', 'win32-x64', 'conpty', 'OpenConsole.exe'],
      ['node-pty', 'prebuilds', 'LICENSE'],
    ];
    for (const parts of [...removed, ...kept]) {
      const file = path.join(modules, ...parts);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'fixture');
    }
    for (let i = 0; i < 2; i++) {
      prunePackagedRuntime(buildPath);
      pruneNodePtyPrebuilds(buildPath, 'win32-x64');
    }
    for (const parts of removed) expect(fs.existsSync(path.join(modules, ...parts))).toBe(false);
    for (const parts of kept)
      expect(fs.readFileSync(path.join(modules, ...parts), 'utf8')).toBe('fixture');
  } finally {
    fs.rmSync(buildPath, { recursive: true, force: true });
  }
});
