/**
 * 快捷跳转小地图（照 Multica thread-minimap，#8135 起含任务本身）：正文栏右缘一列刻度，最上面是「概览」（标题和描述），
 * 有子任务时接着是「子任务」（带完成进度），然后每条讨论一道长刻度、每条回复一道短刻度，讨论长的地方刻度就密；
 * 正在屏幕上的刻度颜色深。悬停 / 聚焦刻度浮出整份提纲（首行文字、参与人、已解决打勾，回复列在讨论下面），
 * 点刻度或提纲行跳过去；点「子任务」先把收起的子任务区展开。没有讨论也没有子任务时不显示；
 * 超过 80 道刻度时不画回复（提纲照样全列）。
 * 时间线是虚拟列表：「在屏幕上」只看已画出来的元素，跳转目标没画出来时交给 Timeline 按索引滚过去。
 * 已解决的讨论在刻度和提纲里都只留首条（Multica 能在提纲里展开，这里不做）；没做 Multica 刻度跟着指针放大的波浪效果。
 */
import { CheckCircle2 } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { AvatarStack } from '@/components/avatar/AvatarStack';
import { cn } from '@/lib/utils';

import { ProgressRing } from '../../issue-views/display';
import { useIssueCatalog } from '../catalog';
import { ActorAvatar } from '../../avatar/ActorAvatar';
import type { TeamComment } from '../types';
import { jumpToTimelineComment } from './timelineNav';

export const MAX_RAIL_TICKS = 80;
const OPEN_DELAY_MS = 150;
const CLOSE_DELAY_MS = 150;

export interface MinimapThread {
  root: TeamComment;
  replies: TeamComment[];
}

interface CommentItem {
  kind: 'thread' | 'reply';
  id: string;
  comment: TeamComment;
  thread: MinimapThread;
}
// 每种分节单列一个成员：kind 是字面量联合时，排除掉几种后 TS 收窄不到 CommentItem
type SectionItem = { kind: 'overview'; id: string } | { kind: 'subIssues'; id: string };
type Item = CommentItem | SectionItem;

/** 子任务区的完成进度；没有子任务时不传 */
export interface MinimapSubIssues {
  done: number;
  total: number;
  onJump: () => void;
}

const isComment = (it: Item): it is CommentItem => it.kind === 'thread' || it.kind === 'reply';

/** 评论 markdown 压成一行：去掉代码块、图片 / 链接地址、列表符号和强调标记，取第一行非空文字 */
export function commentTitle(markdown: string): string {
  const line = markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .split(/\r?\n/)
    .map((l) =>
      l
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/^\s*(?:[-+*]|\d+[.)])\s+/, '')
        .replace(/[#*`>~]/g, '')
        .replace(/\s+/g, ' ')
        .trim(),
    )
    .find(Boolean);
  return (line ?? '').slice(0, 200);
}

/** 讨论 + 回复摊平成刻度 / 提纲行；已解决的讨论只留首条 */
export function minimapItems(threads: MinimapThread[]): CommentItem[] {
  return threads.flatMap((thread) => [
    { kind: 'thread' as const, id: thread.root.id, comment: thread.root, thread },
    ...(thread.root.resolved_at
      ? []
      : thread.replies.filter((r) => !r.deleted_at).map((comment) => ({ kind: 'reply' as const, id: comment.id, comment, thread }))),
  ]);
}

/** 正文里这一项的元素：概览是标题那块、子任务是子任务区，讨论是整张卡片，回复是它自己那一行 */
const anchor = (scroller: HTMLElement, item: Item) =>
  scroller.querySelector<HTMLElement>(
    item.kind === 'overview' ? '[data-outline="overview"]'
      : item.kind === 'subIssues' ? '[data-outline="sub-issues"]'
        : item.kind === 'thread' ? `[data-thread="${item.comment.id}"]` : `[data-comment-id="${item.comment.id}"]`,
  );

export function ThreadMinimap({
  issueTitle,
  threads,
  subIssues,
  scroller,
}: {
  issueTitle: string;
  threads: MinimapThread[];
  subIssues?: MinimapSubIssues;
  scroller: HTMLElement | null;
}) {
  const { t } = useTranslation('teamIssues');
  const catalog = useIssueCatalog();
  const hasSubIssues = Boolean(subIssues);
  const items = useMemo<Item[]>(
    () => [
      { kind: 'overview', id: 'overview' },
      ...(hasSubIssues ? [{ kind: 'subIssues' as const, id: 'sub-issues' }] : []),
      ...minimapItems(threads),
    ],
    [threads, hasSubIssues],
  );
  const rail = useMemo(
    () => (items.length <= MAX_RAIL_TICKS ? items.map((_, i) => i) : items.flatMap((it, i) => (it.kind === 'reply' ? [] : [i]))),
    [items],
  );
  const [visible, setVisible] = useState<Set<string>>(new Set());
  const [preview, setPreview] = useState<number | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 评论被删 / 折叠使 items 变短后，选中的序号可能越界：丢掉
  useEffect(() => {
    if (preview !== null && preview >= items.length) setPreview(null);
  }, [items.length, preview]);

  // 哪些刻度对应的评论在屏幕上：滚动 / 内容长高时按位置重算
  useEffect(() => {
    if (!scroller) return;
    let raf = 0;
    const compute = () => {
      raf = 0;
      const box = scroller.getBoundingClientRect();
      const next = new Set<string>();
      for (const i of rail) {
        const r = anchor(scroller, items[i])?.getBoundingClientRect();
        if (r && r.bottom > box.top && r.top < box.bottom) next.add(items[i].id);
      }
      setVisible((prev) => (prev.size === next.size && [...next].every((id) => prev.has(id)) ? prev : next));
    };
    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(compute);
    };
    compute();
    scroller.addEventListener('scroll', schedule, { passive: true });
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule);
    ro?.observe(scroller);
    if (scroller.firstElementChild) ro?.observe(scroller.firstElementChild);
    return () => {
      scroller.removeEventListener('scroll', schedule);
      ro?.disconnect();
      if (raf) cancelAnimationFrame(raf);
    };
  }, [scroller, items, rail]);

  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  if (threads.length === 0 && !subIssues) return null;

  const hover = (index: number) => {
    if (timer.current) clearTimeout(timer.current);
    if (preview !== null) return setPreview(index);
    timer.current = setTimeout(() => setPreview(index), OPEN_DELAY_MS);
  };
  const leave = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setPreview(null), CLOSE_DELAY_MS);
  };
  const stay = () => {
    if (timer.current) clearTimeout(timer.current);
  };
  const jump = (item: Item) => {
    if (!scroller) return;
    if (item.kind === 'overview') {
      scroller.scrollTop = 0;
      return;
    }
    if (item.kind === 'subIssues') return subIssues?.onJump();
    const el = anchor(scroller, item);
    // 时间线虚拟化：目标没挂在 DOM 里时让 Timeline 按索引滚过去
    if (!el) return jumpToTimelineComment(item.comment.issue_id, item.comment.id);
    scroller.scrollTop += el.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 16;
  };
  const name = (c: TeamComment) => catalog.actorName(c.author_type, c.author_id) || t('activity.someone');
  const title = (c: TeamComment) => (c.deleted_at ? t('comment.deleted') : commentTitle(c.content) || name(c));
  const label = (it: Item) =>
    it.kind === 'overview'
      ? t('threadNav.overview')
      : it.kind === 'subIssues'
        ? t('detail.subIssues')
        : it.kind === 'reply'
          ? t('threadNav.replyLabel', { author: name(it.comment), title: title(it.comment) })
          : it.thread.root.resolved_at
            ? t('threadNav.resolvedLabel', { title: title(it.comment) })
            : title(it.comment);
  const participants = (th: MinimapThread) => {
    const seen = new Map<string, TeamComment>();
    for (const c of [th.root, ...th.replies]) if (!c.deleted_at) seen.set(`${c.author_type}:${c.author_id}`, seen.get(`${c.author_type}:${c.author_id}`) ?? c);
    return [...seen.values()];
  };
  // 不画回复刻度时，提纲里选中回复点亮它所在讨论的刻度
  const previewed = preview === null ? undefined : items[preview];
  const litTick = preview === null ? null : rail.includes(preview) ? preview
    : previewed && previewed.kind === 'reply' ? items.findIndex((it) => it.id === previewed.thread.root.id) : null;

  return (
    <div className="pointer-events-none absolute bottom-24 right-3 top-12 z-30 flex flex-col justify-center" data-find-ignore data-thread-minimap>
      <nav
        aria-label={t('threadNav.label')}
        className="pointer-events-auto flex max-h-full flex-col overflow-hidden"
        onPointerLeave={leave}
        onBlurCapture={leave}
      >
        {rail.map((i) => {
          const it = items[i];
          return (
            <button
              key={it.id}
              type="button"
              aria-label={label(it)}
              data-tick={it.kind}
              data-in-view={visible.has(it.id) || undefined}
              tabIndex={it.kind === 'reply' ? -1 : undefined}
              className={cn(
                'group/tick flex w-5 cursor-pointer items-center justify-end focus-visible:outline-none',
                it.kind === 'reply' ? 'min-h-1 flex-[0_1_0.4375rem]' : 'min-h-[5px] flex-[0_1_0.875rem]',
              )}
              onPointerEnter={() => hover(i)}
              onFocus={() => {
                stay();
                setPreview(i);
              }}
              onClick={() => jump(it)}
            >
              <span
                className={cn(
                  'h-0.5 origin-right rounded-full transition-[scale,background-color] duration-[var(--motion-instant)] ease-[var(--motion-ease-out)]',
                  it.kind === 'reply' ? 'w-1.5' : 'w-3',
                  visible.has(it.id) ? 'bg-[var(--text-secondary)]' : 'bg-[var(--border-default)]',
                  litTick === i ? 'scale-x-[1.7] bg-[var(--accent-cta-bg)]' : 'group-hover/tick:scale-x-[1.7] group-hover/tick:bg-[var(--text-primary)]',
                )}
              />
            </button>
          );
        })}
      </nav>
      {preview !== null && (
        <div
          role="list"
          aria-label={t('threadNav.label')}
          className="pointer-events-auto absolute right-7 top-1/2 max-h-[calc(100%-3rem)] w-80 max-w-[calc(100vw-4rem)] -translate-y-1/2 overflow-y-auto overscroll-contain rounded-xl border border-[var(--border-default)] bg-popover p-2 text-sm text-popover-foreground shadow-lg"
          onPointerEnter={stay}
          onPointerLeave={leave}
          onFocusCapture={stay}
          onBlurCapture={leave}
          onKeyDown={(e) => e.key === 'Escape' && setPreview(null)}
        >
          {items.map((it, i) => {
            const active = preview === i;
            if (!isComment(it)) {
              return (
                <div key={it.id} role="listitem">
                  <button
                    type="button"
                    aria-label={label(it)}
                    data-active={active || undefined}
                    data-outline-row={it.kind}
                    className="flex w-full items-center gap-3 rounded-md px-3 py-2 text-left text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] data-[active]:font-medium data-[active]:text-[var(--text-primary)]"
                    onPointerEnter={() => setPreview(i)}
                    onClick={() => jump(it)}
                  >
                    <span className="min-w-0 flex-1 truncate">{it.kind === 'overview' ? issueTitle || t('threadNav.overview') : t('detail.subIssues')}</span>
                    {it.kind === 'subIssues' && subIssues && (
                      <span className="inline-flex shrink-0 items-center gap-1.5 text-xs tabular-nums text-[var(--text-tertiary)]"
                        title={t('threadNav.subIssuesProgress', { done: subIssues.done, total: subIssues.total })}>
                        <ProgressRing done={subIssues.done} total={subIssues.total} size={11} />
                        {subIssues.done}/{subIssues.total}
                      </span>
                    )}
                  </button>
                </div>
              );
            }
            if (it.kind === 'reply') {
              return (
                <div key={it.comment.id} role="listitem" className="relative ml-3 before:absolute before:inset-y-0 before:left-0 before:w-px before:bg-[var(--border-default)]">
                  <button
                    type="button"
                    aria-label={label(it)}
                    data-active={active || undefined}
                    className="flex w-full items-center gap-2 rounded-md py-1 pl-3 pr-3 text-left text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] data-[active]:font-medium data-[active]:text-[var(--text-primary)]"
                    onPointerEnter={() => setPreview(i)}
                    onClick={() => jump(it)}
                  >
                    <ActorAvatar type={it.comment.author_type} id={it.comment.author_id} name={name(it.comment)} size="xs" />
                    <span className="min-w-0 flex-1 truncate">{title(it.comment)}</span>
                  </button>
                </div>
              );
            }
            const people = participants(it.thread);
            return (
              <div key={it.comment.id} role="listitem">
                <button
                  type="button"
                  aria-label={label(it)}
                  data-active={active || undefined}
                  className="flex w-full items-center gap-3 rounded-md px-3 py-2 text-left text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] data-[active]:font-medium data-[active]:text-[var(--text-primary)]"
                  onPointerEnter={() => setPreview(i)}
                  onClick={() => jump(it)}
                >
                  <span className="flex min-w-0 flex-1 items-center gap-1.5">
                    <span className="truncate">{title(it.comment)}</span>
                    {it.thread.root.resolved_at && <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--diff-add-fg)]" aria-hidden />}
                  </span>
                  <span className="flex shrink-0" aria-hidden>
                    <AvatarStack size="sm" more={people.length - 3}>
                      {people.slice(0, 3).map((c) => (
                        <ActorAvatar key={`${c.author_type}:${c.author_id}`} type={c.author_type} id={c.author_id} name={name(c)} size="sm" />
                      ))}
                    </AvatarStack>
                  </span>
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
