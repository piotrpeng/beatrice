/**
 * 任务内查找（照 Multica use-in-page-find + find-bar）：任务详情里 Ctrl/Cmd+F（应用快捷键表里的「页内查找」，可改绑）
 * 打开右上角的查找条，在标题、描述、子任务和讨论正文里找字，不区分大小写，CSS Custom Highlight 标出所有命中、
 * 当前那个另一种颜色；Enter 下一个，Shift+Enter 上一个，显示「当前 / 总数」，Esc 或 × 关闭。
 * - 任务详情挂着时接管 Ctrl+F（findInPageOwnership），应用级的整页查找让位；离开任务详情就还给它，Solo 不受影响
 * - 时间线只计入当前打开的讨论正文与运行结果，查找隐藏的历史回复前先展开对应的讨论。
 *   时间线保持虚拟渲染，命中旧评论时按需加载讨论。
 * - 标题是 textarea，里面的字画不了高亮：查找条开着时在它底下垫一层同字体、透明字的镜像（FindMirror），高亮画在镜像上
 * - 匹配只在单个文本节点里找（跨加粗等元素边界的不算），和 Multica 一样
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { JSONContent } from '@tiptap/core';

import { acquireFindInPage } from '@/components/find-in-page/findInPageOwnership';
import { useAppShortcut } from '@/hooks/useAppShortcut';
import { DocSearchBar } from '@/features/cc-agent/workdir-browse/DocSearchBar';
import { markdownToDoc } from '../../comments/CommentEditor';
import { teamQueryClient } from '../../query/client';
import { issueTimelineSearchOptions, type TimelineCommentMatch } from '../../query/issueDetail';
import type { TeamRun, TimelineEntry } from '../types';
import { resolveThreadVisibility, useTimelineSearchFolds } from './threadFold';
import { jumpToTimelineRun } from './timelineNav';

const HIGHLIGHT = 'team-issue-find';
const ACTIVE_HIGHLIGHT = 'team-issue-find-active';
const MARKDOWN_TEXT_CACHE = new Map<string, string[]>();

export interface TextMatch {
  node: Text;
  start: number;
  end: number;
}

/** root 下每个文本节点里查找词（不区分大小写）的位置，按文档顺序；跳过 textarea / input 和 `[data-find-ignore]` */
export function collectTextMatches(root: HTMLElement, query: string, omitTimeline = false): TextMatch[] {
  const needle = query.toLowerCase();
  const matches: TextMatch[] = [];
  if (!needle) return matches;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent || /^(SCRIPT|STYLE|TEXTAREA|INPUT)$/.test(parent.tagName)) return NodeFilter.FILTER_REJECT;
      if (parent.closest('[data-find-ignore]')) return NodeFilter.FILTER_REJECT;
      if (omitTimeline && parent.closest('[data-timeline-find]')) return NodeFilter.FILTER_REJECT;
      return node.nodeValue?.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
    },
  });
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = (node.nodeValue ?? '').toLowerCase();
    for (let i = text.indexOf(needle); i !== -1; i = text.indexOf(needle, i + needle.length)) {
      matches.push({ node: node as Text, start: i, end: i + needle.length });
    }
  }
  return matches;
}

const highlights = () => (typeof CSS !== 'undefined' && CSS.highlights && typeof Highlight !== 'undefined' ? CSS.highlights : null);

/** 命中不在视口舒适区时，把滚动区滚到让它居中（只动正文滚动区，不用 scrollIntoView 免得带动外层） */
function scrollToRange(container: HTMLElement | null, range: Range) {
  if (!container) return;
  const rect = range.getClientRects()[0] ?? range.getBoundingClientRect();
  if (!rect || (rect.width === 0 && rect.height === 0)) return;
  const box = container.getBoundingClientRect();
  if (rect.top >= box.top + 80 && rect.bottom <= box.bottom - 80) return;
  container.scrollTop = Math.max(0, rect.top - box.top + container.scrollTop - container.clientHeight / 2 + rect.height / 2);
}

const FindQueryContext = createContext('');

/** 查找条开着且有查找词时，`texts()` 给出的文字里有没有它（收起的内容据此展开）；没在查找时不调 `texts` */
export function useFindHit(texts: () => (string | null | undefined)[]): boolean {
  const q = useContext(FindQueryContext);
  return Boolean(q) && texts().some((t) => t?.toLowerCase().includes(q));
}

function expandedRange(match: TextMatch): Range {
  const range = new Range();
  range.setStart(match.node, match.start);
  range.setEnd(match.node, match.end);
  return range;
}

function markdownTextNodes(content: string): string[] {
  const cached = MARKDOWN_TEXT_CACHE.get(content);
  if (cached) return cached;
  const texts: string[] = [];
  let entityDecoder: HTMLTextAreaElement | undefined;
  const decodeEntities = (text: string) => text.replace(/&(?:#\d+|#x[\da-f]+|[a-z][\da-z]*);/gi, (entity) => {
    entityDecoder ??= document.createElement('textarea');
    entityDecoder.innerHTML = entity;
    return entityDecoder.value;
  });
  const visit = (node: JSONContent) => {
    if (typeof node.attrs?.label === 'string') texts.push(decodeEntities(node.attrs.label).toLowerCase());
    let text = '';
    let lastMarks = '';
    const flush = () => {
      if (text) texts.push(text.toLowerCase());
      text = '';
      lastMarks = '';
    };
    for (const child of node.content ?? []) {
      if (typeof child.text !== 'string') {
        flush();
        visit(child);
        continue;
      }
      const marks = JSON.stringify(child.marks ?? []);
      if (marks !== lastMarks) flush();
      const code = node.type === 'codeBlock' || child.marks?.some((mark) => mark.type === 'code');
      text += code ? child.text : decodeEntities(child.text);
      lastMarks = marks;
    }
    flush();
  };
  visit(markdownToDoc(content, true));
  if (content.length <= 2000) {
    if (MARKDOWN_TEXT_CACHE.size >= 512) {
      const oldest = MARKDOWN_TEXT_CACHE.keys().next().value;
      if (oldest !== undefined) MARKDOWN_TEXT_CACHE.delete(oldest);
    }
    MARKDOWN_TEXT_CACHE.set(content, texts);
  }
  return texts;
}

function markdownMatchCount(content: string, needle: string): number {
  let count = 0;
  for (const source of markdownTextNodes(content)) {
    for (let index = source.indexOf(needle); index !== -1; index = source.indexOf(needle, index + needle.length)) count++;
  }
  return count;
}

interface FindUnit {
  id: string;
  kind: 'comment' | 'run';
  count: number;
  threadId?: string;
  threadAt?: string;
  runAt?: string;
}

export function timelineMatches(
  comments: readonly TimelineCommentMatch[],
  entries: readonly TimelineEntry[],
  runs: readonly TeamRun[],
  collapsed: readonly string[],
  expanded: readonly string[],
  needle: string,
): FindUnit[] {
  if (!needle) return [];
  const foldedThreads = new Set(collapsed);
  const expandedThreads = new Set(expanded);
  const loadedComments = new Map(entries.filter((entry) => entry.type === 'comment').map((entry) => [entry.id, entry]));
  const sourceRuns = new Set([...loadedComments.values()].map((comment) => comment.source_run_id));
  const units: FindUnit[] = [];
  for (const match of comments) {
    if (foldedThreads.has(match.thread_root_id)) continue;
    const root = loadedComments.get(match.thread_root_id);
    const thread = resolveThreadVisibility(
      root ? Boolean(root.resolved_at) : match.thread_resolved,
      expandedThreads.has(match.thread_root_id),
      root ? root.conclusion_comment_id : match.conclusion_comment_id,
      root ? Boolean(root.quick_action_id) : match.thread_is_quick_action,
    );
    if (thread.summaryOnly) continue;
    if (thread.onlyReplyId !== undefined && match.id !== match.thread_root_id && match.id !== thread.onlyReplyId) continue;
    const count = markdownMatchCount(match.content, needle);
    if (count) units.push({
      id: match.id, kind: 'comment', count, threadId: match.thread_root_id, threadAt: match.thread_created_at ?? undefined,
    });
  }
  for (const run of runs) {
    if (!run.timeline_output || sourceRuns.has(run.id)) continue;
    const trigger = run.trigger_comment_id && loadedComments.get(run.trigger_comment_id);
    const root = trigger && loadedComments.get(trigger.thread_root_id);
    if (root) {
      const thread = resolveThreadVisibility(Boolean(root.resolved_at), expandedThreads.has(root.id),
        root.conclusion_comment_id, Boolean(root.quick_action_id));
      if (foldedThreads.has(root.id) || thread.summaryOnly) continue;
      if (thread.onlyReplyId !== undefined && run.trigger_comment_id !== root.id && run.trigger_comment_id !== thread.onlyReplyId) continue;
    }
    const count = markdownMatchCount(run.timeline_output, needle);
    if (count) units.push({
      id: run.id, kind: 'run', count, threadId: root ? root.id : undefined, threadAt: root ? root.created_at : undefined,
      runAt: run.created_at,
    });
  }
  return units.sort((a, b) => Number(!a.threadAt) - Number(!b.threadAt)
    || (a.threadAt ?? '').localeCompare(b.threadAt ?? '') || (a.threadId ?? '').localeCompare(b.threadId ?? '')
    || a.kind.localeCompare(b.kind) || (a.runAt ?? '').localeCompare(b.runAt ?? ''));
}

function findBodies(root: HTMLElement) {
  return new Map([...root.querySelectorAll<HTMLElement>('[data-comment-content], [data-run-output]')].map((node) => [
    node.dataset.runOutput ? `run:${node.dataset.runOutput}` : `comment:${node.dataset.commentContent}`, node,
  ]));
}

export function useIssueFind(
  root: HTMLElement | null,
  scroller: HTMLElement | null,
  issueId: string,
  selectComment: (id: string | null) => void,
  entries: readonly TimelineEntry[],
  runs: readonly TeamRun[],
) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [count, setCount] = useState(0);
  const [active, setActive] = useState(-1);
  const inputRef = useRef<HTMLInputElement>(null);
  const ranges = useRef<Range[]>([]);
  const needle = open ? query.trim().toLowerCase() : '';
  const [lookup, setLookup] = useState('');
  useEffect(() => {
    if (!needle) return;
    const timer = window.setTimeout(() => setLookup(needle), 150);
    return () => window.clearTimeout(timer);
  }, [needle]);
  const search = useQuery(issueTimelineSearchOptions(issueId, needle === lookup ? lookup : ''), teamQueryClient);
  const { collapsed, expandedResolved } = useTimelineSearchFolds(issueId);
  const timelineHits = useMemo(
    () => needle === lookup ? timelineMatches(search.data ?? [], entries, runs, collapsed, expandedResolved, needle) : [],
    [needle, lookup, search.data, entries, runs, collapsed, expandedResolved],
  );
  const timelineCount = timelineHits.reduce((total, hit) => total + hit.count, 0);
  const pendingMatch = useRef<{ id: string; occurrence: number } | null>(null);
  const activeRef = useRef(active);
  activeRef.current = active;

  useEffect(() => setOpen(false), [issueId]);

  // 任务详情渲染出来以后才接管 Ctrl+F（加载中、任务不存在时仍是整页查找）
  useEffect(() => (root ? acquireFindInPage() : undefined), [root]);

  const paintActive = useCallback(
    (index: number, scroll: boolean) => {
      let occurrence = index - ranges.current.length;
      const timelineHit = occurrence >= 0 ? timelineHits.find((hit) => {
        if (occurrence < hit.count) return true;
        occurrence -= hit.count;
        return false;
      }) : undefined;
      const body = timelineHit && root ? findBodies(root).get(`${timelineHit.kind}:${timelineHit.id}`) : undefined;
      const match = body ? collectTextMatches(body, needle)[occurrence] : undefined;
      const range = index < ranges.current.length ? ranges.current[index] : (match ? expandedRange(match) : undefined);
      const reg = highlights();
      if (reg) {
        if (range) {
          const h = new Highlight(range);
          h.priority = 1;
          reg.set(ACTIVE_HIGHLIGHT, h);
        } else reg.delete(ACTIVE_HIGHLIGHT);
      }
      if (scroll) {
        pendingMatch.current = timelineHit && !range ? { id: timelineHit.id, occurrence } : null;
        selectComment(timelineHit?.kind === 'comment' ? timelineHit.id : null);
        if (timelineHit?.kind === 'run' && !range) {
          const timeline = root?.querySelector('[data-timeline-find]')?.getBoundingClientRect();
          const view = scroller?.getBoundingClientRect();
          if (scroller && timeline && view && timeline.top >= view.bottom) scroller.scrollTop += timeline.top - view.top;
          jumpToTimelineRun(issueId, timelineHit.id, false);
        }
        if (range) scrollToRange(scroller, range);
      } else if (range && pendingMatch.current?.id === timelineHit?.id
        && pendingMatch.current?.occurrence === occurrence) {
        pendingMatch.current = null;
        scrollToRange(scroller, range);
      }
    },
    [root, scroller, timelineHits, needle, selectComment, issueId],
  );

  /** 按当前 DOM 重算命中；`reset` 时从第一个开始并滚过去，否则保住当前序号（内容变了不乱跳） */
  const recompute = useCallback(
    (reset: boolean) => {
      const reg = highlights();
      const q = query.trim();
      const found = open && root && q ? collectTextMatches(root, q, true) : [];
      ranges.current = found.map(expandedRange);
      const total = found.length + timelineCount;
      setCount(total);
      if (!total) {
        reg?.delete(HIGHLIGHT);
        reg?.delete(ACTIVE_HIGHLIGHT);
        return setActive(-1);
      }
      const bodies = root ? findBodies(root) : new Map<string, HTMLElement>();
      const mountedMatches = new Set(timelineHits.map((hit) => `${hit.kind}:${hit.id}`));
      const visible = [...found];
      for (const [key, body] of bodies) {
        if (mountedMatches.has(key)) visible.push(...collectTextMatches(body, q));
      }
      reg?.set(HIGHLIGHT, new Highlight(...visible.map(expandedRange)));
      const next = reset || activeRef.current < 0 ? 0 : Math.min(activeRef.current, total - 1);
      setActive(next);
      paintActive(next, reset);
    },
    [open, query, root, timelineCount, timelineHits, paintActive],
  );
  const recomputeRef = useRef(recompute);
  recomputeRef.current = recompute;

  // 查找词变了 / 开关时从第一个开始；等一帧，让命中展开的内容先渲染出来
  useEffect(() => {
    const raf = requestAnimationFrame(() => recomputeRef.current(true));
    return () => cancelAnimationFrame(raf);
  }, [open, query, root]);

  useEffect(() => {
    const raf = requestAnimationFrame(() => recomputeRef.current(false));
    return () => cancelAnimationFrame(raf);
  }, [timelineHits]);

  // 内容变了（新评论、展开、实时推送）就重算，合并到一帧
  useEffect(() => {
    if (!open || !root) return;
    let raf = 0;
    const mo = new MutationObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => recomputeRef.current(false));
    });
    mo.observe(root, { subtree: true, childList: true, characterData: true });
    return () => {
      mo.disconnect();
      cancelAnimationFrame(raf);
    };
  }, [open, root]);

  useEffect(() => {
    if (open) paintActive(active, true);
  }, [active, open, paintActive]);

  useEffect(
    () => () => {
      highlights()?.delete(HIGHLIGHT);
      highlights()?.delete(ACTIVE_HIGHLIGHT);
    },
    [],
  );

  useAppShortcut(
    'find-in-page',
    () => {
      if (!root?.isConnected || root.getClientRects().length === 0) return false;
      setOpen(true);
      requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      });
      return true;
    },
    { stopImmediate: true },
  );

  const step = (d: 1 | -1) =>
    setActive((prev) => {
      const n = ranges.current.length + timelineCount;
      if (!n) return -1;
      return prev < 0 ? (d === 1 ? 0 : n - 1) : (prev + d + n) % n;
    });

  return {
    open,
    query,
    count,
    active,
    inputRef,
    setQuery,
    close: () => {
      selectComment(null);
      setOpen(false);
    },
    next: () => step(1),
    prev: () => step(-1),
    /** 给 useFindHit 的查找词：开着且非空才有 */
    hitQuery: open ? query.trim().toLowerCase() : '',
  };
}

export type IssueFind = ReturnType<typeof useIssueFind>;

export function FindQueryProvider({ find, children }: { find: IssueFind; children: ReactNode }) {
  return <FindQueryContext.Provider value={find.hitQuery}>{children}</FindQueryContext.Provider>;
}

/** 浮在正文栏右上角的查找条（和文档模式的查找条同一个样子） */
export function IssueFindBar({ find }: { find: IssueFind }) {
  if (!find.open) return null;
  return (
    <div className="absolute right-6 top-3 z-30" data-find-ignore data-issue-find>
      <style>{`
        ::highlight(${HIGHLIGHT}) { background-color: hsl(var(--search-match-bg)); color: hsl(var(--search-match-fg)); }
        ::highlight(${ACTIVE_HIGHLIGHT}) { background-color: hsl(var(--search-match-active-bg)); color: hsl(var(--search-match-active-fg)); }
      `}</style>
      <DocSearchBar
        ref={find.inputRef}
        query={find.query}
        total={find.count}
        activeIndex={find.active}
        onChange={find.setQuery}
        onNext={find.next}
        onPrev={find.prev}
        onClose={find.close}
      />
    </div>
  );
}

/** textarea 底下的透明字镜像：查找时高亮画在它上面（textarea 本身要透明底，字体、行高、内边距和它一致） */
export function FindMirror({ text, className }: { text: string; className: string }) {
  const q = useContext(FindQueryContext);
  if (!q) return null;
  return (
    <div aria-hidden className={`pointer-events-none absolute inset-0 whitespace-pre-wrap break-words text-transparent ${className}`}>
      {text}
    </div>
  );
}
