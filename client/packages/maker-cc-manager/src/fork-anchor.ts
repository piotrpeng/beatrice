/**
 * 让「从某条消息分叉」(resume + resumeSessionAt + forkSession)在宿主压缩过上下文后仍然成立。
 *
 * Claude CLI 续接时从时间最新的那条消息顺 parentUuid 往回走,压缩断点的 parentUuid 是 null,
 * 走到最近一次压缩就停;resumeSessionAt 只在这段链上找锚点。锚点在更早的压缩之前时,CLI 直接
 * 以 `No message found with message.uuid of: <锚点>` 失败,分叉出来的会话每次发送都重演一遍。
 *
 * 这种情况下改由这里把宿主转录按文件顺序截到锚点(含)、另存成一个新会话,然后 resume 这份新
 * 转录,不再带 resumeSessionAt / forkSession。消息 uuid 原样保留 —— CLI 自己的 forkSession
 * 也不换 uuid,桌面存下的消息锚点(rewind / 再分叉)继续有效。锚点在链上时什么都不动,照旧
 * 走 CLI 原生分叉。
 */

import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

interface TranscriptEntry {
  type?: string;
  uuid?: string;
  parentUuid?: string | null;
  isSidechain?: boolean;
  timestamp?: string;
  sessionId?: string;
}

export interface ForkResumeOptions {
  resume?: string;
  extraOptions?: Record<string, unknown>;
}

/** 按 CLI 的口径找会话转录:先 cwd 的转码目录,再全目录扫描(超长 cwd 的转码带私有 hash)。 */
function findTranscript(projectsRoot: string, cwd: string, sessionId: string): string | null {
  const name = `${sessionId}.jsonl`;
  const dirs = [cwd.replace(/[^a-zA-Z0-9]/g, '-')];
  try {
    dirs.push(...readdirSync(projectsRoot));
  } catch {
    return null;
  }
  for (const dir of dirs) {
    const file = join(projectsRoot, dir, name);
    try {
      if (statSync(file).isFile()) return file;
    } catch {
      // 不在这个目录
    }
  }
  return null;
}

function parse(line: string): TranscriptEntry | null {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === 'object' && value !== null ? (value as TranscriptEntry) : null;
  } catch {
    return null;
  }
}

/** CLI 续接时能走到的那段链:时间最新的叶子(user / assistant)顺 parentUuid 往回。 */
function liveChain(entries: readonly (TranscriptEntry | null)[]): Set<string> {
  const byUuid = new Map<string, TranscriptEntry>();
  const parents = new Set<string>();
  for (const e of entries) {
    if (!e || e.isSidechain) continue;
    if (e.uuid) byUuid.set(e.uuid, e);
    if (e.parentUuid) parents.add(e.parentUuid);
  }
  let leaf: TranscriptEntry | undefined;
  for (const e of byUuid.values()) {
    if ((e.type !== 'user' && e.type !== 'assistant') || parents.has(e.uuid!)) continue;
    if (!leaf || Date.parse(e.timestamp ?? '') > Date.parse(leaf.timestamp ?? '')) leaf = e;
  }
  const chain = new Set<string>();
  for (let cur = leaf; cur && !chain.has(cur.uuid!); cur = cur.parentUuid ? byUuid.get(cur.parentUuid) : undefined) {
    chain.add(cur.uuid!);
  }
  return chain;
}

/**
 * 锚点已不在宿主的续接链上时,截出一份到锚点为止的新转录并改为 resume 它;否则原样返回。
 * 找不到宿主转录或锚点时也原样返回,交给 CLI 照常报错。
 */
export function rebaseForkOntoAnchor(
  projectsRoot: string,
  cwd: string,
  opts: ForkResumeOptions,
): ForkResumeOptions {
  const anchor = opts.extraOptions?.resumeSessionAt;
  if (!opts.resume || opts.extraOptions?.forkSession !== true || typeof anchor !== 'string') return opts;
  const source = findTranscript(projectsRoot, cwd, opts.resume);
  if (!source) return opts;

  // ponytail: 同步整读宿主转录(几十 MB 也只是一次性的几百毫秒),分叉首启才走到这里。
  const lines = readFileSync(source, 'utf8').split('\n').filter((line) => line.trim());
  const entries = lines.map(parse);
  const anchorIndex = entries.findIndex((e) => e?.uuid === anchor && !e.isSidechain);
  if (anchorIndex < 0 || liveChain(entries).has(anchor)) return opts;

  const forkedId = randomUUID();
  const out = entries.slice(0, anchorIndex + 1).flatMap((e) => {
    if (!e) return [];
    return [JSON.stringify(e.sessionId === opts.resume ? { ...e, sessionId: forkedId } : e)];
  });
  writeFileSync(join(source, '..', `${forkedId}.jsonl`), out.join('\n') + '\n', { mode: 0o600, flag: 'wx' });

  const { resumeSessionAt: _anchor, forkSession: _fork, ...extraOptions } = opts.extraOptions!;
  return { resume: forkedId, extraOptions };
}
