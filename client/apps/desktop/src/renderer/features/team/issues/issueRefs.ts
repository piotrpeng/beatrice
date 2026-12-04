/**
 * 只读渲染里的裸任务编号（照 Multica preprocessIssueIdentifiers）：渲染前扫正文里的 `ABC-12`，查得到的换成任务提及
 * （点开是任务、悬停是卡片），查不到原样；查询结果按「团队空间 + 编号」缓存，不每次渲染都请求。
 * 跳过：代码围栏、行内代码、公式、已有链接 / 图片 / HTML 标签、网址 / 邮箱、`ABC-12.ts` 这类文件名、`FOO-1/bar` 这类路径。
 */
import { queryOptions, useQuery } from '@tanstack/react-query';
import { useMemo, useSyncExternalStore } from 'react';
import { useParams } from 'react-router-dom';

import { teamApi } from '../api';
import { teamQueryClient } from '../query/client';
import { spaceListOptions } from '../query/queries';
import { useIssueCatalog } from './catalog';
import type { TeamIssue } from './types';

const IDENTIFIER_RE = /(?<![A-Za-z0-9_-])([A-Z][A-Z0-9]*-\d+)(?![A-Za-z0-9_-])/g;
const SKIP_RES = [
  /^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[ \t]*\1[`~]*[ \t]*$|(?![\s\S]))/gm, // 围栏（没闭合的算到结尾）
  /\$\$[\s\S]*?\$\$/g,
  /(?<!\$)\$(?!\$)[^$\n]+\$(?!\$)/g,
  /(?<!`)`(?!`)[^`\n]+`(?!`)/g,
  /!?\[[^\]\n]*\]\([^)\n]*\)/g, // 链接 / 图片（含已有的提及）
  /!?\[[^\]\n]*\]\[[^\]\n]*\]/g,
  /<[^>\n]+>/g,
  /\b(?:https?:\/\/|www\.)[^\s<>)\]]+/g,
  /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g,
];

/** 正文里可能是任务编号的位置（已去掉代码、链接等） */
export function findIssueIdentifiers(text: string): { identifier: string; from: number; to: number }[] {
  if (!/[A-Z][A-Z0-9]*-\d/.test(text)) return [];
  const skip: [number, number][] = [];
  for (const re of SKIP_RES) for (const m of text.matchAll(re)) skip.push([m.index!, m.index! + m[0].length]);
  const out: { identifier: string; from: number; to: number }[] = [];
  for (const m of text.matchAll(IDENTIFIER_RE)) {
    const from = m.index!;
    const to = from + m[1].length;
    if (skip.some(([a, b]) => from < b && to > a)) continue;
    const after = text[to];
    // 文件名（ABC-1.ts）、路径（FOO-1/bar、foo/BAR-1）、file.ABC-1：句末的「.」后跟空白仍算编号
    if (after === '.' && /[A-Za-z0-9]/.test(text[to + 1] ?? '')) continue;
    if (after === '/' || text[from - 1] === '/' || text[from - 1] === '.') continue;
    out.push({ identifier: m[1], from, to });
  }
  return out;
}

/** 把 `hits` 里查到的编号换成任务提及，其余原样 */
export function linkIssueIdentifiers(text: string, hits: ReadonlyMap<string, string>): string {
  let out = '';
  let last = 0;
  for (const c of findIssueIdentifiers(text)) {
    const id = hits.get(c.identifier);
    if (!id) continue;
    out += text.slice(last, c.from) + `[${c.identifier}](mention://issue/${id})`;
    last = c.to;
  }
  return last ? out + text.slice(last) : text;
}

// ponytail: 命中永久缓存（编号不会换任务），没查到的 30 秒后允许重查；不跟实时事件失效
const MISS_TTL_MS = 30_000;
const MAX_LOOKUPS = 30;
const cache = new Map<string, { at: number; id: string | null } | Promise<void>>();
const listeners = new Set<() => void>();
let revision = 0;
const notify = () => {
  revision++;
  listeners.forEach((fn) => fn());
};
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};

/** 测试用 */
export function resetIssueRefCacheForTest() {
  cache.clear();
}

function peek(spaceId: string, identifier: string): string | null | undefined {
  const hit = cache.get(`${spaceId}:${identifier}`);
  return hit && !(hit instanceof Promise) ? hit.id : undefined;
}

function fetchMissing(spaceId: string, identifier: string) {
  const key = `${spaceId}:${identifier}`;
  const hit = cache.get(key);
  if (hit instanceof Promise || (hit && (hit.id || Date.now() - hit.at < MISS_TTL_MS))) return;
  const pending = Promise.resolve()
    .then(() => teamApi.get<{ issues: TeamIssue[] }>(`/team/v1/spaces/${spaceId}/issues?q=${encodeURIComponent(identifier)}&limit=5`))
    .then((res) => {
      const issue = res.issues?.find((i) => i.identifier === identifier);
      // 去重标题要用：查编号时顺手记下，不再按 id 取一次
      if (issue?.title) teamQueryClient.setQueryData(teamRefOptions('issue', issue.id).queryKey, { spaceId, title: issue.title });
      return issue?.id ?? null;
    })
    .catch(() => null)
    .then((id) => {
      cache.set(key, { at: Date.now(), id });
      notify();
    });
  cache.set(key, pending);
}

/** 编号查询有结果时变：渲染里调了 {@link linkKnownIssueIdentifiers} 的组件靠它重渲染 */
export function useIssueRefRevision(): number {
  return useSyncExternalStore(subscribe, () => revision);
}

/**
 * 查过的编号换成任务提及，没查过的发起查询（回来后 {@link useIssueRefRevision} 变）。
 * `spaceOf` 给出编号去哪个空间查，给不出就原样。可以在渲染里调：查询按「空间 + 编号」去重。
 */
export function linkKnownIssueIdentifiers(content: string, spaceOf: (identifier: string) => string | undefined): string {
  const hits = new Map<string, string>();
  const candidates = [...new Set(findIssueIdentifiers(content).map((c) => c.identifier))].slice(0, MAX_LOOKUPS);
  for (const identifier of candidates) {
    const spaceId = spaceOf(identifier);
    if (!spaceId) continue;
    fetchMissing(spaceId, identifier);
    const id = peek(spaceId, identifier);
    if (id) hits.set(identifier, id);
  }
  return hits.size ? linkIssueIdentifiers(content, hits) : content;
}

export type TeamRefKind = 'issue' | 'project' | 'goal';
const REF_DETAIL: Record<TeamRefKind, string> = { issue: 'issues', project: 'projects', goal: 'goals' };

/** 按 id 取引用对象所在的空间和标题：Solo 里的卡片靠它找空间，去掉重复标题靠它拿标题 */
export const teamRefOptions = (kind: TeamRefKind, id: string) =>
  queryOptions({
    queryKey: ['team-ref', kind, id] as const,
    queryFn: async () => {
      const r = await teamApi.get<{ space_id: string; title: string }>(`/team/v1/${REF_DETAIL[kind]}/${encodeURIComponent(id)}`);
      return { spaceId: r.space_id, title: r.title };
    },
    retry: false,
  });

/** 取过的标题直接给；没取过的发起一次（回来后 {@link useIssueRefRevision} 变），这次先当不知道 */
function knownRefTitle(kind: TeamRefKind, id: string): string | undefined {
  const options = teamRefOptions(kind, id);
  const hit = teamQueryClient.getQueryData(options.queryKey);
  if (hit) return hit.title;
  if (!teamQueryClient.getQueryState(options.queryKey)) void teamQueryClient.fetchQuery(options).catch(() => {}).finally(notify);
  return undefined;
}

const REF_LINK_RE = /\[[^\]\n]*\]\(mention:\/\/(issue|project|goal)\/([0-9A-Za-z_-]+)\)/g;
const esc = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const PUNCT = '\\s|，。,.;；:：!！?？、';
const AFTER_ECHO = `(?=$|[${PUNCT})）\\]」』”"*])`;
const BEFORE_ECHO = `(?:^|(?<=[${PUNCT}(（\\[「『“"*]))`;
const SEP = '[ \\t]*(?:[：:\\-–—][ \\t]*)?';
const WRAPS: [string, string][] = [['', ''], ['（', '）'], ['(', ')'], ['「', '」'], ['『', '』'], ['“', '”'], ['"', '"'], ['《', '》'], ['**', '**']];

/**
 * 卡片已经显示标题，正文里紧挨着的同一标题去掉：卡片后面隔着空格 / 冒号 / 破折号、或用括号引号包着的（`DEMO-5：标题`），
 * 和写在卡片前面的（`标题（DEMO-5）`、`标题：DEMO-5`）。标题要完全一样、前后是词的边界才去，改写过的说法原样留着。
 */
export function dropEchoedTitles(content: string, titleOf: (kind: TeamRefKind, id: string) => string | undefined): string {
  if (!content.includes('mention://')) return content;
  let out = '';
  let last = 0;
  for (const m of content.matchAll(REF_LINK_RE)) {
    const start = m.index!;
    const end = start + m[0].length;
    let before = content.slice(last, start);
    let next = end;
    const title = titleOf(m[1] as TeamRefKind, m[2])?.trim();
    if (title) {
      const t = esc(title);
      const lead = new RegExp(`${BEFORE_ECHO}${t}[ \\t]*([（(]|[：:\\-–—][ \\t]*)$`).exec(before);
      const paren = !!lead && /[（(]/.test(lead[1]);
      const closing = paren ? /^[ \t]*[)）]/.exec(content.slice(end)) : null;
      if (lead && (!paren || closing)) {
        before = before.slice(0, lead.index);
        if (closing) next = end + closing[0].length;
      } else {
        for (const [open, close] of WRAPS) {
          const echo = new RegExp(`^${SEP}${esc(open)}${t}${esc(close)}${close ? '' : AFTER_ECHO}`).exec(content.slice(end));
          if (echo) {
            next = end + echo[0].length;
            break;
          }
        }
      }
    }
    out += before + m[0];
    last = next;
  }
  return out + content.slice(last);
}

/** 裸编号换成任务提及（`spaceOf` 见 {@link linkKnownIssueIdentifiers}），再去掉卡片旁重复的标题 */
export function linkTeamRefs(content: string, spaceOf: (identifier: string) => string | undefined): string {
  return dropEchoedTitles(linkKnownIssueIdentifiers(content, spaceOf), knownRefTitle);
}

/** 正文里的裸任务编号换成当前空间的任务提及、去掉卡片旁重复的标题；查询回来前原样显示，回来后自动换 */
export function useIssueIdentifierLinks(content: string): string {
  const routeSpace = useParams<{ spaceId: string }>().spaceId ?? '';
  const spaceId = useIssueCatalog().spaceId || routeSpace;
  useIssueRefRevision();
  return linkTeamRefs(content, () => spaceId || undefined);
}

/** 前缀 → 空间；两个空间用同一个前缀时这个前缀不算（分不清是哪个空间的任务） */
export function spacesByUniquePrefix(spaces: readonly { id: string; issue_prefix: string }[]): Map<string, string> {
  const seen = new Map<string, string | null>();
  for (const s of spaces) if (s.issue_prefix) seen.set(s.issue_prefix, seen.has(s.issue_prefix) ? null : s.id);
  return new Map([...seen].filter((e): e is [string, string] => e[1] !== null));
}

/**
 * Solo 回复里的团队引用：裸任务编号没有「当前空间」，按编号前缀找我加入的空间，只有一个空间用这个前缀时才去查
 * （正文里没有像编号的东西时不取空间列表）；再去掉卡片旁重复的标题。
 */
export function useSoloIssueIdentifierLinks(content: string, enabled: boolean): string {
  const active = enabled && /[A-Z][A-Z0-9]*-\d/.test(content);
  const spaces = useQuery({ ...spaceListOptions(), enabled: active }, teamQueryClient).data;
  const byPrefix = useMemo(() => spacesByUniquePrefix(spaces ?? []), [spaces]);
  useIssueRefRevision();
  if (!enabled) return content;
  return linkTeamRefs(content, (identifier) => byPrefix.get(identifier.slice(0, identifier.lastIndexOf('-'))));
}
