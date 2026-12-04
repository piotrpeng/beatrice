/**
 * profile.ts —— learn 的用户画像证据层(Maker Memory 分片 → prompt 画像块)。
 *
 * 与 evidence.ts(按主题检索历史会话片段)互补:画像回答"这个用户是谁、
 * 偏好什么、在做什么",让蒸馏产物真正为该用户改写,而不是程序化裁剪。
 *
 * 来源边界(防跨项目张冠李戴 —— 实测踩过:把别的项目的 build 禁令写进
 * Kwork skill):
 *   - user_* 分片:person 级事实,取自**所有** workdir 的 memory 目录
 *   - feedback_* / project_* 分片:项目域规则,只取**触发会话所在 workdir**
 *     的 memory 目录,且格式化时标注来源,prompt 里禁止跨项目移植
 *   - AWB / ssh:// 项目的分区在 Server 上(server-memory.ts),同一套规则
 *
 * 规则 9:取哪些分片、多少、什么顺序、怎么截断全部代码钉死;每条过 redact。
 */
// Modified by the Kwork project.

import { promises as fs } from 'node:fs';
import path from 'node:path';
import matter from 'gray-matter';

import { memoryScopeWorkdir, sanitizeWorkdir } from '@cindy/maker-core';

import { ownerScopedUserDataPath } from '../appSessionState';
import { createLogger } from '../logger';
import { getServerMemoryBackend } from '../maker-host/server-memory';
import { readMemorySettings } from '../maker-host/memory-settings-store';
import { redactSensitive } from './redaction';

const log = createLogger('learn-host:profile');

/** 单分片正文字符上限(超出截尾)。 */
export const PROFILE_PER_SHARD_CHAR_CAP = 1200;
/** 画像块总字符预算。 */
export const PROFILE_TOTAL_CHAR_BUDGET = 6000;
/** 分片数上限(user 优先,其次 feedback,再 project;组内按 mtime 新→旧)。 */
export const PROFILE_MAX_SHARDS = 12;

export interface ProfileShard {
  /** 'user' | 'feedback' | 'project'(其余 memory type 不进画像)。 */
  type: string;
  /** frontmatter title(缺失回退 slug)。 */
  title: string;
  /** 正文(已 redact、已截断)。 */
  body: string;
  /** 来源 workdir 的展示名('user' 类为空 —— person 级,与项目无关)。 */
  sourceLabel: string;
}

export interface ProfileBundle {
  /** 渲染进 prompt 的画像块(空串 = 无画像)。 */
  block: string;
  /** 是否实际注入了画像内容(⇒ provenance.personal,与会话证据同责)。 */
  used: boolean;
}

function memoryRoot(): string {
  return ownerScopedUserDataPath('maker-memory');
}

function redactProfileLabel(value: string): string {
  return redactSensitive(value).text.trim();
}

/** 一条候选分片:本机文件或 Server 上的记录,统一按 at(新→旧)排序挑选。 */
interface ShardCandidate {
  type: 'user' | 'feedback' | 'project';
  title: string;
  body: string;
  at: number;
  sourceLabel: string;
}

/** 截断 + redact → ProfileShard(正文为空返 null,画像是尽力而为)。 */
function toProfileShard(c: ShardCandidate): ProfileShard | null {
  const body = c.body.trim();
  const clipped =
    body.length > PROFILE_PER_SHARD_CHAR_CAP
      ? `${body.slice(0, PROFILE_PER_SHARD_CHAR_CAP)}\n[...truncated]`
      : body;
  const { text } = redactSensitive(clipped);
  if (!text) return null;
  return {
    type: c.type,
    title: redactProfileLabel(c.title),
    body: text,
    sourceLabel: redactProfileLabel(c.sourceLabel),
  };
}

const PROFILE_TYPES = ['user', 'feedback', 'project'] as const;

function profileTypeOf(filename: string): ShardCandidate['type'] | null {
  return PROFILE_TYPES.find((t) => filename.startsWith(`${t}_`)) ?? null;
}

/** 某 memory 目录下指定类型的分片(解析失败的跳过)。 */
async function readLocalShards(
  dir: string,
  types: ReadonlyArray<ShardCandidate['type']>,
  sourceLabel: string,
): Promise<ShardCandidate[]> {
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch {
    return [];
  }
  const out: ShardCandidate[] = [];
  for (const name of entries) {
    if (!name.endsWith('.md') || name === 'MEMORY.md') continue;
    const type = profileTypeOf(name);
    if (!type || !types.includes(type)) continue;
    const full = path.join(dir, name);
    try {
      const [raw, stat] = await Promise.all([fs.readFile(full, 'utf8'), fs.stat(full)]);
      const parsed = matter(raw);
      const title =
        String((parsed.data as Record<string, unknown>).title ?? '').trim() ||
        path.basename(name, '.md').replace(/^[a-z]+_/, '');
      out.push({ type, title, body: parsed.content, at: stat.mtimeMs, sourceLabel });
    } catch {
      /* skip */
    }
  }
  return out;
}

/**
 * AWB / ssh:// 项目的记忆在 Server 上:user 分片来自全部分区,feedback / project 只来自
 * 触发会话所在的那个分区(按分区键里的工作目录对上)。
 */
async function readServerShards(originWorkdir: string | null): Promise<ShardCandidate[]> {
  const backend = getServerMemoryBackend();
  if (!backend) return [];
  let partitions;
  try {
    partitions = await backend.exportAll();
  } catch {
    return [];
  }
  const label = originWorkdir ? path.basename(originWorkdir) : '';
  const out: ShardCandidate[] = [];
  for (const partition of partitions) {
    for (const rec of partition.records) {
      const type = profileTypeOf(rec.filename);
      if (!type) continue;
      if (type !== 'user' && (!originWorkdir || memoryScopeWorkdir(partition.scope) !== originWorkdir)) {
        continue;
      }
      out.push({
        type,
        title: rec.frontmatter.title || rec.filename.replace(/\.md$/, '').replace(/^[a-z]+_/, ''),
        body: rec.body,
        at: Date.parse(rec.frontmatter.updatedAt) || 0,
        sourceLabel: type === 'user' ? '' : label,
      });
    }
  }
  return out;
}

/** 纯格式化:分片 → prompt 画像块(供单测;空分片返回空串)。 */
export function formatProfileBlock(shards: ProfileShard[]): string {
  if (shards.length === 0) return '';
  const sections: string[] = [];
  let used = 0;
  for (const s of shards) {
    const title = redactProfileLabel(s.title);
    const sourceLabel = redactProfileLabel(s.sourceLabel);
    const origin = sourceLabel ? `, project: ${sourceLabel}` : '';
    const section = `--- ${title} (${s.type}${origin}) ---\n${s.body}`;
    if (used + section.length > PROFILE_TOTAL_CHAR_BUDGET) break;
    sections.push(section);
    used += section.length;
  }
  return sections.join('\n\n');
}

/**
 * 收集用户画像:全局 user 分片 + 触发 workdir 的 feedback/project 分片。
 * 任何 IO 失败静默降级(画像缺失不阻断蒸馏)。
 */
export async function collectUserProfile(originWorkdir: string | null): Promise<ProfileBundle> {
  try {
    if (!readMemorySettings().maker) return { block: '', used: false };

    const root = memoryRoot();
    let dirs: string[] = [];
    try {
      dirs = (await fs.readdir(root, { withFileTypes: true }))
        .filter((e) => e.isDirectory())
        .map((e) => path.join(root, e.name));
    } catch {
      /* 本机没有记忆目录 */
    }

    const candidates: ShardCandidate[] = [];
    // user_* 来自所有 workdir(person 级)
    for (const dir of dirs) candidates.push(...(await readLocalShards(dir, ['user'], '')));
    // feedback_* / project_* 只来自触发 workdir 的 memory 目录
    if (originWorkdir) {
      candidates.push(
        ...(await readLocalShards(
          path.join(root, sanitizeWorkdir(originWorkdir)),
          ['feedback', 'project'],
          path.basename(originWorkdir),
        )),
      );
    }
    candidates.push(...(await readServerShards(originWorkdir)));

    // user 优先,其次 feedback / project;组内新→旧
    const byRecency = (a: ShardCandidate, b: ShardCandidate) => b.at - a.at;
    const ordered = [
      ...candidates.filter((c) => c.type === 'user').sort(byRecency),
      ...candidates.filter((c) => c.type !== 'user').sort(byRecency),
    ];
    const shards: ProfileShard[] = [];
    for (const candidate of ordered) {
      if (shards.length >= PROFILE_MAX_SHARDS) break;
      const shard = toProfileShard(candidate);
      if (shard) shards.push(shard);
    }

    const block = formatProfileBlock(shards);
    return { block, used: block.length > 0 };
  } catch (err) {
    log.warn('collectUserProfile failed (continuing without profile):', err);
    return { block: '', used: false };
  }
}
