import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { afterEach, describe, expect, it } from 'vitest';

import {
  findPluginPackageRoot,
  findSkillPackageRoot,
  zipDirectoryContents,
  zipDirectoryContentsToFile,
} from '../zipDirectory';

const tmpDirs: string[] = [];

function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'awb-zipdir-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('zipDirectory', () => {
  it('zips folder contents and finds SKILL.md one level down', async () => {
    const root = tmp();
    const skill = path.join(root, 'demo-skill');
    fs.mkdirSync(skill);
    fs.writeFileSync(path.join(skill, 'SKILL.md'), '---\nname: demo-skill\n---\n');
    fs.writeFileSync(path.join(skill, 'helper.py'), 'print(1)\n');
    expect(await findSkillPackageRoot(root)).toBe(skill);
    const buf = await zipDirectoryContents(skill);
    const zip = await JSZip.loadAsync(buf);
    expect(Object.keys(zip.files).sort()).toEqual(['SKILL.md', 'helper.py']);
  });

  it('streams the zip to a file without producing an in-memory archive buffer', async () => {
    const root = tmp();
    const skill = path.join(root, 'demo-skill');
    fs.mkdirSync(skill);
    fs.writeFileSync(path.join(skill, 'SKILL.md'), '---\nname: demo-skill\n---\n');
    fs.writeFileSync(path.join(skill, 'helper.py'), 'print(1)\n');
    const destination = path.join(root, 'package.zip');

    const size = await zipDirectoryContentsToFile(skill, destination);
    expect(size).toBe(fs.statSync(destination).size);
    const zip = await JSZip.loadAsync(fs.readFileSync(destination));
    expect(Object.keys(zip.files).sort()).toEqual(['SKILL.md', 'helper.py']);
    expect(await zip.file('SKILL.md')?.async('string')).toContain('name: demo-skill');
  });

  it('finds plugin.json under .claude-plugin', async () => {
    const root = tmp();
    const plugin = path.join(root, 'demo-plugin');
    fs.mkdirSync(path.join(plugin, '.claude-plugin'), { recursive: true });
    fs.writeFileSync(path.join(plugin, '.claude-plugin', 'plugin.json'), '{"name":"demo-plugin"}');
    expect(await findPluginPackageRoot(root)).toBe(plugin);
  });
});
