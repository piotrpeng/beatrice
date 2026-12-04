import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import JSZip from 'jszip';

const SKIP_DIR_NAMES = new Set(['.git', 'node_modules', '__macosx', '.ds_store']);

function shouldSkipName(name: string): boolean {
  const lower = name.toLowerCase();
  if (SKIP_DIR_NAMES.has(lower)) return true;
  return false;
}

async function addDir(zip: JSZip, dir: string, prefix: string, streamFiles = false): Promise<void> {
  const entries = await fs.promises.readdir(dir, { withFileTypes: true });
  for (const ent of entries) {
    if (shouldSkipName(ent.name)) continue;
    const full = path.join(dir, ent.name);
    const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
    if (ent.isDirectory()) {
      await addDir(zip, full, rel.replace(/\\/g, '/'), streamFiles);
      continue;
    }
    if (!ent.isFile()) continue;
    zip.file(
      rel.replace(/\\/g, '/'),
      streamFiles ? fs.createReadStream(full) : await fs.promises.readFile(full),
    );
  }
}

/** Zip a directory's contents (not the parent folder name) into a buffer. */
export async function zipDirectoryContents(rootDir: string): Promise<Buffer> {
  const zip = new JSZip();
  await addDir(zip, rootDir, '');
  const names = Object.keys(zip.files).filter((n) => !zip.files[n].dir);
  if (names.length === 0) {
    throw new Error('文件夹是空的');
  }
  return Buffer.from(await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
}

/**
 * Zip a directory's contents straight to a file (`generateNodeStream` + pipeline).
 *
 * 技能包安装用这个：整包不进主进程堆，也就不用把 Buffer 转 base64 塞进 RPC；
 * 文件内容按 entry 逐个从磁盘流入压缩流。
 */
export async function zipDirectoryContentsToFile(
  rootDir: string,
  destination: string,
): Promise<number> {
  const zip = new JSZip();
  await addDir(zip, rootDir, '', true);
  const names = Object.keys(zip.files).filter((n) => !zip.files[n].dir);
  if (names.length === 0) {
    throw new Error('文件夹是空的');
  }
  await pipeline(
    zip.generateNodeStream({
      type: 'nodebuffer',
      streamFiles: true,
      compression: 'DEFLATE',
    }),
    fs.createWriteStream(destination),
  );
  const stat = await fs.promises.stat(destination);
  return stat.size;
}

export async function findSkillPackageRoot(selected: string): Promise<string> {
  const abs = path.resolve(selected);
  const st = await fs.promises.stat(abs);
  if (st.isFile()) {
    const base = path.basename(abs);
    if (base.toLowerCase() === 'skill.md') return path.dirname(abs);
    throw new Error('请选择 Skill 文件夹、SKILL.md 或 zip');
  }
  const direct = ['SKILL.md', 'skill.md'].some((n) => fs.existsSync(path.join(abs, n)));
  if (direct) return abs;
  const kids = (await fs.promises.readdir(abs, { withFileTypes: true })).filter(
    (e) => e.isDirectory() && !shouldSkipName(e.name),
  );
  const hits: string[] = [];
  for (const kid of kids) {
    const child = path.join(abs, kid.name);
    if (['SKILL.md', 'skill.md'].some((n) => fs.existsSync(path.join(child, n)))) {
      hits.push(child);
    }
  }
  if (hits.length === 1) return hits[0];
  if (hits.length === 0) throw new Error('文件夹里没有 SKILL.md');
  throw new Error('文件夹里有多个 Skill 包，请选中其中一个 Skill 目录');
}

export async function findPluginPackageRoot(selected: string): Promise<string> {
  const abs = path.resolve(selected);
  const st = await fs.promises.stat(abs);
  if (st.isFile()) {
    throw new Error('请选择插件文件夹或 zip');
  }
  const hasManifest =
    fs.existsSync(path.join(abs, 'plugin.json')) ||
    fs.existsSync(path.join(abs, '.claude-plugin', 'plugin.json')) ||
    fs.existsSync(path.join(abs, '.claude-plugin', 'marketplace.json'));
  if (hasManifest) return abs;
  const kids = (await fs.promises.readdir(abs, { withFileTypes: true })).filter(
    (e) => e.isDirectory() && !shouldSkipName(e.name),
  );
  const hits: string[] = [];
  for (const kid of kids) {
    const child = path.join(abs, kid.name);
    if (
      fs.existsSync(path.join(child, 'plugin.json')) ||
      fs.existsSync(path.join(child, '.claude-plugin', 'plugin.json'))
    ) {
      hits.push(child);
    }
  }
  if (hits.length === 1) return hits[0];
  if (hits.length === 0) throw new Error('文件夹里没有 plugin.json');
  throw new Error('文件夹里有多个插件，请选中其中一个插件目录');
}
