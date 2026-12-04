/**
 * 把桌面本机的记忆分区并进 Server 上的同名分区(迁移用)。
 *
 * 同一个用户可能有几台电脑,每台各传一次;可以重复跑,结果不变。规则逐条:
 *  - Server 上没有这个文件名 → 原样写入
 *  - 分区里已有内容完全一样的文件(含之前合并时另存的那份)→ 跳过
 *  - 同名不同内容 → updatedAt 较新的保留原名,较旧的另存成 `<type>_<slug>-<n>.md`
 * 一条都不丢、不删。原样写文件(保留 frontmatter 里的 updatedAt),再让 store 重建
 * MEMORY.md 和全文索引。
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';

import matter from 'gray-matter';

import { memoryScopeDirName, parseFilename, type MakerMemoryManager } from '@cindy/maker-core/memory';

/** 单个分片文件的上限:正文硬上限 8KB,加 frontmatter 远到不了这个数。 */
const MAX_FILE_BYTES = 64 * 1024;
const MAX_SLUG_LEN = 64;

export interface ImportFile {
  filename: string;
  content: string;
}

export interface ImportPartition {
  scope: string;
  files: ImportFile[];
}

export interface ImportReport {
  scope: string;
  added: string[];
  skipped: string[];
  /** 传上来的这份较旧,另存为 to */
  keptAside: Array<{ filename: string; to: string }>;
  /** Server 上原有的那份较旧,挪到 to,原名换成传上来的 */
  replaced: Array<{ filename: string; movedExistingTo: string }>;
  rejected: Array<{ filename: string; reason: string }>;
}

export function memoryPartitionDir(stateDir: string, scope: string): string {
  return path.join(stateDir, 'maker-memory', memoryScopeDirName(scope));
}

function normalize(content: string): string {
  return content.replace(/\r\n/g, '\n');
}

function updatedAtOf(content: string): number {
  const raw = matter(content).data?.updatedAt;
  const t = raw instanceof Date ? raw.getTime() : Date.parse(String(raw ?? ''));
  return Number.isNaN(t) ? 0 : t;
}

async function writeAtomic(file: string, content: string): Promise<void> {
  const tmp = `${file}.import-${process.pid}.tmp`;
  await fs.writeFile(tmp, content, { encoding: 'utf8', mode: 0o600 });
  await fs.rename(tmp, file);
}

function asideName(type: string, slug: string, taken: Map<string, string>): string {
  for (let n = 2; ; n += 1) {
    const suffix = `-${n}`;
    const name = `${type}_${slug.slice(0, MAX_SLUG_LEN - suffix.length)}${suffix}.md`;
    if (!taken.has(name)) return name;
  }
}

export async function importPartition(
  manager: MakerMemoryManager,
  stateDir: string,
  partition: ImportPartition,
): Promise<ImportReport> {
  const report: ImportReport = {
    scope: partition.scope,
    added: [],
    skipped: [],
    keptAside: [],
    replaced: [],
    rejected: [],
  };
  const dir = memoryPartitionDir(stateDir, partition.scope);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });

  const existing = new Map<string, string>();
  for (const entry of await fs.readdir(dir)) {
    if (!parseFilename(entry)) continue;
    existing.set(entry, normalize(await fs.readFile(path.join(dir, entry), 'utf8')));
  }
  const contents = new Set(existing.values());

  for (const file of partition.files) {
    const parsed = parseFilename(file.filename);
    if (!parsed) {
      report.rejected.push({ filename: file.filename, reason: 'invalid filename' });
      continue;
    }
    const content = normalize(file.content);
    if (Buffer.byteLength(content, 'utf8') > MAX_FILE_BYTES) {
      report.rejected.push({ filename: file.filename, reason: 'file too large' });
      continue;
    }
    let incomingAt: number;
    try {
      incomingAt = updatedAtOf(content);
    } catch {
      report.rejected.push({ filename: file.filename, reason: 'invalid frontmatter' });
      continue;
    }
    if (contents.has(content)) {
      report.skipped.push(file.filename);
      continue;
    }
    const current = existing.get(file.filename);
    if (current === undefined) {
      await writeAtomic(path.join(dir, file.filename), content);
      report.added.push(file.filename);
      existing.set(file.filename, content);
    } else {
      const aside = asideName(parsed.type, parsed.slug, existing);
      if (incomingAt > updatedAtOf(current)) {
        await writeAtomic(path.join(dir, aside), current);
        await writeAtomic(path.join(dir, file.filename), content);
        existing.set(aside, current);
        existing.set(file.filename, content);
        report.replaced.push({ filename: file.filename, movedExistingTo: aside });
      } else {
        await writeAtomic(path.join(dir, aside), content);
        existing.set(aside, content);
        report.keptAside.push({ filename: file.filename, to: aside });
      }
    }
    contents.add(content);
  }

  // 重建 MEMORY.md 与全文索引,并补写 meta.json。
  await (await manager.getStore(partition.scope)).reload();
  return report;
}
