/**
 * host-search —— kwork_host 的「看一层目录」「按名字找文件」与「按内容搜」。
 *
 * 主实现走**打包在应用里的 ripgrep**(与 file-browser 的搜索同一份二进制,
 * 见 maker-host/runtime-configs 的 getRipgrepBinaryPath),因为只有它才认
 * `.gitignore`:纯 Node 遍历只能靠一份固定跳过名单,会把被 gitignore 的产物、
 * 生成文件也搜出来回给模型,而工具的说明是「形态与本机 Grep 一致」。
 *
 * rg 的几处选择,都是实测定的:
 *   - `--hidden` + `--iglob '!.*\/'`:跳过点目录,但**保留点文件**(与原来的
 *     Node 遍历同口径 —— 原实现只跳点目录)。不加 `--hidden` 会把点文件也丢掉。
 *   - `--no-require-git`:默认 rg 只在 git 仓库里认 `.gitignore`,非仓库目录会
 *     照搜不误;加这个之后在任意目录都按 `.gitignore` 过滤,符合 grep 的预期。
 *   - 忽略名单用 `--iglob '!<name>'`(裸名字在任意深度生效),include 的 glob
 *     必须排在这些排除项**前面** —— rg 后出现的 glob 优先级更高,反过来写会把
 *     排除项重新放进来。
 *   - 内容搜索用 `--json`:路径不再是 `path:line:content` 这种带分隔符的文本,
 *     Windows 盘符里的 `C:` 不会把解析带偏,非 UTF-8 路径也走 bytes 字段。
 *
 * rg 缺失时(开发机忘跑 `bun run install:ripgrep`)回落到纯 Node 遍历。打包版在
 * 启动期就会 fail-fast 检查 rg,所以这条回落实际上只服务 dev / 测试。
 */

import { spawn } from 'node:child_process';
import { lstat, readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';

import { DEFAULT_IGNORE_DIRS } from '../pathResolver.js';
import { decodeOutputBuffer } from '../commands/decodeOutput.js';

/** 遍历上限,防止在 C:\ 这种地方把自己走死。 */
const MAX_VISITED_FILES = 20_000;
const MAX_DEPTH = 12;
/** 单个文件超过这个大小就不搜内容了 —— 多半是构建产物或日志。 */
const MAX_GREP_FILE_BYTES = 4 * 1024 * 1024;
/** rg 一次输出的上限,兜底防止超大目录把内存打爆。 */
const RG_MAX_BUFFER = 64 * 1024 * 1024;

export type GrepOutputMode = 'content' | 'files_with_matches' | 'count';

/**
 * glob → RegExp。只认 `*`(不跨目录)、`**`(跨目录)、`?`,够覆盖 `*.ts` /
 * `src/**\/*.py` 这类用法,不引依赖。**不区分大小写**,与 rg 侧的 `--iglob`
 * 同口径 —— 两边必须给一样的匹配集合。
 *
 * 不含 `/` 的模式只匹配文件名,与本机 Glob 工具以及 ssh_glob 的口径一致 ——
 * `*.ts` 应该在任意深度都命中。
 */
export function globToRegExp(pattern: string): RegExp {
  const nameOnly = !pattern.includes('/');
  let out = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        // `**/` 表示「任意层目录,含零层」,所以把紧跟的斜杠一并吃掉。
        i += 1;
        if (pattern[i + 1] === '/') i += 1;
        out += '(?:.*/)?';
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else {
      out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(nameOnly ? `(?:^|/)${out}$` : `^${out}$`, 'i');
}

/* ------------------------------ rg 执行 ------------------------------ */

interface RgRun {
  stdout: string;
  stderr: string;
  code: number | null;
}

/** rg 的字节输出按仓库惯例解码(UTF-8 优先,失败退 GB18030)。 */
function runRg(rgPath: string, args: string[], cwd: string): Promise<RgRun> {
  return new Promise((resolve, reject) => {
    // stdin 必须是 /dev/null,不能是管道:rg 在**没有给出路径参数**时会从 stdin
    // 读搜索内容,而 execFile 会一直开着 stdin 管道,于是它等输入等到天荒地老。
    // (glob 用的是 --files,不吃 stdin,才显得正常。)spawn + stdio ignore 从根上
    // 断掉这个坑,调用方仍会显式传 `.`。
    const child = spawn(rgPath, args, {
      cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out: Buffer[] = [];
    const errOut: Buffer[] = [];
    let outLen = 0;
    child.stdout.on('data', (chunk: Buffer) => {
      outLen += chunk.length;
      if (outLen > RG_MAX_BUFFER) {
        child.kill('SIGKILL');
        return;
      }
      out.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => errOut.push(chunk));
    child.on('error', (err) => reject(err)); // ENOENT 等:code 是字符串,调用方据此回落
    child.on('close', (code) => {
      resolve({
        stdout: decodeOutputBuffer(Buffer.concat(out)),
        stderr: decodeOutputBuffer(Buffer.concat(errOut)),
        code,
      });
    });
  });
}

/** rg 路径归一化成「相对 root、`/` 分隔」,两个平台一致。 */
function toRel(raw: string): string {
  const normalized = raw.replace(/\\/g, '/');
  return normalized.startsWith('./') ? normalized.slice(2) : normalized;
}

/** 除内置忽略名单外,再跳过点目录(保留点文件),对齐原来的 Node 遍历。 */
function ignoreArgs(): string[] {
  const args: string[] = ['--iglob', '!.*/'];
  for (const dir of DEFAULT_IGNORE_DIRS) args.push('--iglob', `!${dir}`);
  return args;
}

function maxDepthOf(value: number | undefined): number {
  return Math.min(Math.max(1, Math.floor(Number(value) || MAX_DEPTH)), MAX_DEPTH);
}

/** rg 退出码 2 且 stderr 是正则错误时,翻成与 Node 路径一致的措辞。 */
function throwIfRegexError(run: RgRun): void {
  if (run.code !== 2) return;
  const first = run.stderr.trim().split('\n').find((l) => l.trim()) ?? '';
  throw new Error(`invalid regular expression: ${first || '(rg rejected the pattern)'}`);
}

/* ------------------------------ list ------------------------------ */

export interface HostDirEntry {
  name: string;
  /** 符号链接按它指向的东西算;指向目录 / 普通文件以外(或断链)才是 link。 */
  type: 'file' | 'dir' | 'link';
  size: number;
  /** 秒级,与 ssh_list 同口径。 */
  mtime: number;
}

/** 列一层目录,形态与 ssh_list 一致:名字不区分大小写排序,不跳过任何条目。 */
export async function listHostDir(dir: string): Promise<{ path: string; entries: HostDirEntry[] }> {
  const names = await readdir(dir);
  const entries = await Promise.all(
    names.map(async (name): Promise<HostDirEntry> => {
      const full = path.join(dir, name);
      try {
        const st = await lstat(full);
        let type: HostDirEntry['type'] = st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'link';
        if (st.isSymbolicLink()) {
          const target = await stat(full).catch(() => null);
          type = target?.isDirectory() ? 'dir' : target?.isFile() ? 'file' : 'link';
        }
        return { name, type, size: st.size, mtime: Math.floor(st.mtimeMs / 1000) };
      } catch {
        return { name, type: 'file', size: 0, mtime: 0 };
      }
    }),
  );
  entries.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  return { path: dir, entries };
}

/* ------------------------------ glob ------------------------------ */

export interface GlobResult {
  root: string;
  files: string[];
  truncated: boolean;
}

export interface GlobOptions {
  cap?: number;
  maxDepth?: number;
  /** 打包的 rg 绝对路径;缺省或用不了时回落到纯 Node 遍历。 */
  rgPath?: string;
}

export async function globHostFiles(
  root: string,
  pattern: string,
  opts: GlobOptions = {},
): Promise<GlobResult> {
  const info = await stat(root);
  if (!info.isDirectory()) throw new Error(`not a directory: ${root}`);
  const cap = Math.max(1, Math.min(Number(opts.cap) || 500, 2000));

  if (opts.rgPath) {
    try {
      const files = await globViaRg(opts.rgPath, root, pattern, cap, opts.maxDepth);
      return { root, ...files };
    } catch (err) {
      if (!isRgUnavailable(err)) throw err;
      // 回落
    }
  }
  const { files, truncated } = await walkFiles(root, { glob: pattern, cap, maxDepth: opts.maxDepth });
  files.sort();
  return { root, files, truncated };
}

async function globViaRg(
  rgPath: string,
  root: string,
  pattern: string,
  cap: number,
  maxDepth: number | undefined,
): Promise<{ files: string[]; truncated: boolean }> {
  // include 在前,排除在后(后者优先级更高)。见文件头注释。
  const args = [
    '--files',
    '--no-messages',
    '--no-require-git',
    '--hidden',
    '--max-depth',
    String(maxDepthOf(maxDepth)),
    '--iglob',
    pattern,
    ...ignoreArgs(),
    // 显式 `.`:不给路径 rg 会去读 stdin(见 runRg 的注释)。
    '.',
  ];
  const run = await runRg(rgPath, args, root);
  throwIfRegexError(run);
  const all = run.stdout
    .split('\n')
    .map((l) => toRel(l.trim()))
    .filter(Boolean);
  const truncated = all.length > cap;
  return { files: all.slice(0, cap).sort(), truncated };
}

/* ------------------------------ grep ------------------------------ */

export interface GrepOptions {
  maxMatches?: number;
  outputMode?: GrepOutputMode;
  before?: number;
  after?: number;
  caseInsensitive?: boolean;
  /** 把 pattern 当字面量而不是正则。 */
  fixedStrings?: boolean;
  /** 只搜路径匹配这个 glob 的文件。 */
  glob?: string;
  maxDepth?: number;
  /** 打包的 rg 绝对路径;缺省或用不了时回落到纯 Node 遍历。 */
  rgPath?: string;
}

export interface GrepResult {
  root: string;
  matches: string[];
  truncated: boolean;
  outputMode: GrepOutputMode;
}

const CONTEXT_MAX = 20;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 搜文件内容,输出形态与 ssh_grep 一致:content 回 `路径:行号:内容`,
 * files_with_matches 只回路径,count 回 `路径:命中数`。
 */
export async function grepHostFiles(
  root: string,
  pattern: string,
  opts: GrepOptions = {},
): Promise<GrepResult> {
  const info = await stat(root);
  if (!info.isDirectory()) throw new Error(`not a directory: ${root}`);
  const mode: GrepOutputMode = opts.outputMode ?? 'content';
  const max = Math.max(1, Math.min(Number(opts.maxMatches) || 200, 2000));

  if (opts.rgPath) {
    try {
      const rg = await grepViaRg(opts.rgPath, root, pattern, mode, max, opts);
      return { root, outputMode: mode, ...rg };
    } catch (err) {
      if (!isRgUnavailable(err)) throw err;
      // 回落
    }
  }
  return grepViaWalk(root, pattern, opts, mode, max);
}

/** spawn 失败(rg 不在)才是「用不了」;正则错误等业务错误要照抛。 */
function isRgUnavailable(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string';
}

interface GrepEntry {
  file: string;
  line: number;
  text: string;
  kind: 'match' | 'context';
}

async function grepViaRg(
  rgPath: string,
  root: string,
  pattern: string,
  mode: GrepOutputMode,
  max: number,
  opts: GrepOptions,
): Promise<{ matches: string[]; truncated: boolean }> {
  const clamp = (n: number | undefined): number =>
    Math.max(0, Math.min(Math.floor(Number(n) || 0), CONTEXT_MAX));
  const before = mode === 'content' ? clamp(opts.before) : 0;
  const after = mode === 'content' ? clamp(opts.after) : 0;

  const common = [
    '--no-messages',
    '--no-require-git',
    '--hidden',
    '--max-depth',
    String(maxDepthOf(opts.maxDepth)),
    // 超大文件不搜,与回落路径的 MAX_GREP_FILE_BYTES 同口径(多半是构建产物/日志)。
    '--max-filesize',
    `${MAX_GREP_FILE_BYTES}`,
    ...(opts.glob ? ['--iglob', opts.glob] : []),
    ...ignoreArgs(),
    ...(opts.caseInsensitive ? ['-i'] : []),
    ...(opts.fixedStrings ? ['-F'] : []),
    // 每文件上限,再在 JS 里做全局截断 —— rg 没有「总共这么多条」的开关。
    '--max-count',
    String(max),
  ];

  if (mode === 'files_with_matches' || mode === 'count') {
    const flag = mode === 'files_with_matches' ? '-l' : '-c';
    // 显式 `.`:不给路径 rg 会去读 stdin(见 runRg 的注释)。
    const run = await runRg(rgPath, [...common, flag, '-e', pattern, '.'], root);
    throwIfRegexError(run);
    if (mode === 'files_with_matches') {
      const files = run.stdout
        .split('\n')
        .map((l) => toRel(l.trim()))
        .filter(Boolean)
        .sort();
      const truncated = files.length > max;
      return { matches: files.slice(0, max), truncated };
    }
    const counts: string[] = [];
    for (const line of run.stdout.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      // `path:count` —— count 是纯数字,从最后一个 `:` 切,盘符里的 `:` 不受影响。
      const cut = trimmed.lastIndexOf(':');
      if (cut < 0) continue;
      const file = toRel(trimmed.slice(0, cut));
      const n = Number(trimmed.slice(cut + 1));
      if (!file || !Number.isFinite(n) || n <= 0) continue;
      counts.push(`${file}:${n}`);
    }
    counts.sort();
    const truncated = counts.length > max;
    return { matches: counts.slice(0, max), truncated };
  }

  // content 模式:--json 给出结构化行,路径不再靠分隔符解析。
  const args = [
    '--json',
    ...common,
    ...(before ? ['-B', String(before)] : []),
    ...(after ? ['-A', String(after)] : []),
    '-e',
    pattern,
    // 显式 `.`:不给路径 rg 会去读 stdin(见 runRg 的注释)。
    '.',
  ];
  const run = await runRg(rgPath, args, root);
  throwIfRegexError(run);

  const byFile = new Map<string, GrepEntry[]>();
  for (const line of run.stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let evt: { type?: string; data?: Record<string, unknown> };
    try {
      evt = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (evt.type !== 'match' && evt.type !== 'context') continue;
    const data = evt.data ?? {};
    const file = toRel(textOf(data.path as RgText));
    const text = textOf(data.lines as RgText).replace(/\r?\n$/, '');
    const lineNo = Number(data.line_number ?? 0);
    if (!file) continue;
    const list = byFile.get(file) ?? [];
    list.push({ file, line: lineNo, text, kind: evt.type === 'match' ? 'match' : 'context' });
    byFile.set(file, list);
  }

  return formatContent(byFile, max);
}

/**
 * content 模式的最终渲染:文件排序、按行号展平、命中数到 max 截断。
 *
 * **两条传输共用这一份**,所以 rg 与回落路径给的是同一份结果。上下文行的语义
 * 也以此为准:同一行只出现一次(rg 的口径),重叠窗口不重复。
 */
function formatContent(
  byFile: Map<string, GrepEntry[]>,
  max: number,
): { matches: string[]; truncated: boolean } {
  const matches: string[] = [];
  let matchCount = 0;
  let truncated = false;
  for (const file of [...byFile.keys()].sort()) {
    if (truncated) break;
    for (const entry of byFile.get(file) ?? []) {
      if (entry.kind === 'match') {
        if (matchCount >= max) {
          truncated = true;
          break;
        }
        matchCount += 1;
        matches.push(`${entry.file}:${entry.line}:${entry.text}`);
      } else {
        matches.push(`${entry.file}-${entry.line}-${entry.text}`);
      }
    }
  }
  return { matches, truncated };
}

interface RgText {
  text?: string;
  bytes?: string;
}

/** rg --json 的路径 / 行内容字段:正常是 text,非 UTF-8 退成 base64 bytes。 */
function textOf(value: RgText | undefined): string {
  if (!value) return '';
  if (typeof value.text === 'string') return value.text;
  if (typeof value.bytes === 'string') {
    return decodeOutputBuffer(Buffer.from(value.bytes, 'base64'));
  }
  return '';
}

/* ------------------------- 纯 Node 回落实现 ------------------------- */

interface WalkOptions {
  /** 只回相对路径匹配这个 glob 的文件。 */
  glob?: string;
  maxDepth?: number;
  cap: number;
}

/** 从 root 往下走,回相对 root 的文件路径(用 `/` 分隔,两个平台一致)。 */
async function walkFiles(
  root: string,
  opts: WalkOptions,
): Promise<{ files: string[]; truncated: boolean }> {
  const match = opts.glob ? globToRegExp(opts.glob) : null;
  const maxDepth = Math.min(opts.maxDepth ?? MAX_DEPTH, MAX_DEPTH);
  const files: string[] = [];
  let visited = 0;
  let truncated = false;

  const walk = async (dir: string, rel: string, depth: number): Promise<void> => {
    if (truncated || depth > maxDepth) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return; // 权限不足或路径消失:跳过,不让整次搜索失败
    }
    for (const entry of entries) {
      if (truncated) return;
      // 点目录与重目录一律跳过,和工作区扫描同口径。
      if (entry.isDirectory()) {
        if (DEFAULT_IGNORE_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
        await walk(path.join(dir, entry.name), rel ? `${rel}/${entry.name}` : entry.name, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      visited += 1;
      if (visited > MAX_VISITED_FILES) {
        truncated = true;
        return;
      }
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (match && !match.test(relPath)) continue;
      files.push(relPath);
      if (files.length >= opts.cap) {
        truncated = true;
        return;
      }
    }
  };

  await walk(root, '', 1);
  return { files, truncated };
}

async function grepViaWalk(
  root: string,
  pattern: string,
  opts: GrepOptions,
  mode: GrepOutputMode,
  max: number,
): Promise<GrepResult> {
  const clamp = (n: number | undefined): number =>
    Math.max(0, Math.min(Math.floor(Number(n) || 0), CONTEXT_MAX));
  const before = mode === 'content' ? clamp(opts.before) : 0;
  const after = mode === 'content' ? clamp(opts.after) : 0;

  let re: RegExp;
  try {
    re = new RegExp(
      opts.fixedStrings ? escapeRegExp(pattern) : pattern,
      opts.caseInsensitive ? 'i' : '',
    );
  } catch (err) {
    throw new Error(`invalid regular expression: ${err instanceof Error ? err.message : err}`);
  }

  // 文件数上限给得比 max 宽:max 限的是命中条数,不是扫过的文件数。
  const { files, truncated: walkTruncated } = await walkFiles(root, {
    glob: opts.glob,
    cap: MAX_VISITED_FILES,
    maxDepth: opts.maxDepth,
  });
  files.sort();

  const matches: string[] = [];
  let truncated = walkTruncated;
  // content 模式的两条传输必须给同一份结果,所以这里也按「文件 → 有序行」组织,
  // 再交给与 rg 路径共用的 formatContent。窗口重叠的行只出现一次(rg 口径)。
  const byFile = new Map<string, GrepEntry[]>();

  for (const rel of files) {
    const abs = path.join(root, rel);
    let buf: Buffer;
    try {
      const st = await stat(abs);
      if (st.size > MAX_GREP_FILE_BYTES) continue;
      buf = await readFile(abs);
    } catch {
      continue;
    }
    // 二进制跳过而不是吐乱码,与 host_read 同口径。
    if (buf.includes(0)) continue;
    const text = decodeOutputBuffer(buf);
    // 结尾换行会 split 出一个空元素,不是真的一行;去掉它,行号才与 rg 一致。
    const endsWithNewline = text.endsWith('\n');
    const lines = text.split(/\r?\n/);
    if (endsWithNewline) lines.pop();

    if (mode === 'files_with_matches') {
      if (lines.some((l) => re.test(l))) matches.push(rel);
      continue;
    }
    if (mode === 'count') {
      const n = lines.reduce((acc, l) => acc + (re.test(l) ? 1 : 0), 0);
      if (n > 0) matches.push(`${rel}:${n}`);
      continue;
    }
    byFile.set(rel, contentEntries(rel, lines, re, before, after));
  }

  if (mode === 'content') {
    const formatted = formatContent(byFile, max);
    return {
      root,
      matches: formatted.matches,
      truncated: formatted.truncated || truncated,
      outputMode: mode,
    };
  }

  // files_with_matches / count 也与 rg 路径同口径:排序后按 max 截断。
  const listTruncated = matches.length > max;
  return {
    root,
    matches: matches.slice(0, max),
    truncated: listTruncated || truncated,
    outputMode: mode,
  };
}

/**
 * 一个文件的 content 模式条目:命中行 + 其前后上下文,按行号升序、每行只出现
 * 一次。等价于 rg 的 -B/-A 输出(重叠窗口不重复同一行)。
 */
function contentEntries(
  file: string,
  lines: string[],
  re: RegExp,
  before: number,
  after: number,
): GrepEntry[] {
  const isMatch = lines.map((l) => re.test(l));
  const entries: GrepEntry[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    let include = isMatch[i];
    if (!include) {
      // 上下文:落在某个命中行的窗口内才包含。
      for (let m = Math.max(0, i - after); m <= Math.min(lines.length - 1, i + before); m += 1) {
        if (isMatch[m]) {
          include = true;
          break;
        }
      }
    }
    if (!include) continue;
    entries.push({ file, line: i + 1, text: lines[i], kind: isMatch[i] ? 'match' : 'context' });
  }
  return entries;
}
