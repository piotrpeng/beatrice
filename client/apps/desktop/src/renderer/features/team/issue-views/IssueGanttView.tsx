/**
 * 甘特视图（照 Multica gantt-view 的简化版）：有开始 / 截止日期的任务画成横条，日 / 周 / 月三档缩放；
 * 只有一个日期的画成一天；两个日期都没有的放在底部列表。
 */
import { useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';

import { useContextMenu } from '../components/contextMenu';
import { TeamTip } from '../components/TeamTip';

import { StatusIcon } from '../issues/icons';
import { useIssueCatalog } from '../issues/catalog';
import { IssueActionsMenu } from '../issues/IssueActionsMenu';
import { IssueRow } from '../issues/IssueViews';
import type { TeamIssue } from '../issues/types';
import { GANTT_ZOOMS, type GanttZoom } from './viewConfig';

const DAY = 86_400_000;
const DAY_WIDTH: Record<GanttZoom, number> = { day: 32, week: 12, month: 4 };
const PAD_DAYS: Record<GanttZoom, number> = { day: 3, week: 7, month: 15 };
//: 服务端写入已收紧到 1900–2200；存量里 0001 / 9999 这种极端日期在前端夹到这个范围显示，
//: 否则一条坏数据就能把时间轴撑到几千万像素、刻度也铺满整条。
const MIN_DAY = -25567; // 1900-01-01
const MAX_DAY = 84370; // 2200-12-31

function clampDay(day: number): number {
  return Math.min(MAX_DAY, Math.max(MIN_DAY, day));
}

export function dayNumber(iso: string): number {
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
  return Math.floor(Date.UTC(y, m - 1, d) / DAY);
}

function isoOf(day: number): string {
  return new Date(day * DAY).toISOString().slice(0, 10);
}

export interface GanttBar {
  issue: TeamIssue;
  start: number;
  end: number;
}

/** 有日期的任务 → 横条（只有一个日期按一天算，开始晚于截止时对调）；没日期的单列。 */
export function ganttBars(issues: TeamIssue[]): { bars: GanttBar[]; undated: TeamIssue[] } {
  const bars: GanttBar[] = [];
  const undated: TeamIssue[] = [];
  for (const issue of issues) {
    const a = issue.start_date ?? issue.due_date;
    const b = issue.due_date ?? issue.start_date;
    if (!a || !b) {
      undated.push(issue);
      continue;
    }
    const [start, end] = [clampDay(dayNumber(a)), clampDay(dayNumber(b))].sort((x, y) => x - y);
    bars.push({ issue, start, end });
  }
  return { bars, undated };
}

/** 时间轴上的刻度：日档每天、周档每周一、月档每月 1 号。 */
export function ticks(from: number, to: number, zoom: GanttZoom): { day: number; label: string }[] {
  const out = [];
  for (let d = from; d <= to; d++) {
    const iso = isoOf(d);
    const weekday = new Date(d * DAY).getUTCDay();
    if (zoom === 'day')
      out.push({
        day: d,
        label: iso.slice(8) === '01' || d === from ? iso.slice(5) : iso.slice(8),
      });
    else if (zoom === 'week' && weekday === 1) out.push({ day: d, label: iso.slice(5) });
    else if (zoom === 'month' && iso.slice(8) === '01')
      out.push({ day: d, label: iso.slice(0, 7) });
  }
  return out;
}

export function IssueGanttView({
  issues,
  zoom,
  onZoom,
  onOpen,
}: {
  issues: TeamIssue[];
  zoom: GanttZoom;
  onZoom: (zoom: GanttZoom) => void;
  onOpen: (issue: TeamIssue, e?: MouseEvent) => void;
}) {
  const { t } = useTranslation('teamIssueViews');
  const catalog = useIssueCatalog();
  const { bars, undated } = useMemo(() => ganttBars(issues), [issues]);
  const today = Math.floor(Date.now() / DAY);
  const dw = DAY_WIDTH[zoom];
  const from = Math.min(today, ...bars.map((b) => b.start)) - PAD_DAYS[zoom];
  const to = Math.max(today, ...bars.map((b) => b.end)) + PAD_DAYS[zoom];
  const width = (to - from + 1) * dw;
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  // 刻度只按当前横向可视窗口生成：整条时间轴可能有上百年的跨度，全量铺刻度会卡死渲染。
  const [tickRange, setTickRange] = useState({ from, to: Math.min(to, from + 120) });
  useEffect(() => {
    const el = scrollerRef.current;
    const update = () => {
      const left = el?.scrollLeft ?? 0;
      const visible = el?.clientWidth ?? 1200;
      setTickRange({
        from: Math.max(from, from + Math.floor(left / dw) - 1),
        to: Math.min(to, from + Math.ceil((left + visible) / dw) + 1),
      });
    };
    update();
    el?.addEventListener('scroll', update, { passive: true });
    window.addEventListener('resize', update);
    return () => {
      el?.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
    };
  }, [from, to, dw]);
  const axisTicks = useMemo(() => ticks(tickRange.from, tickRange.to, zoom), [tickRange, zoom]);
  // 一张图一份右键菜单：记住右键的是哪条，取列表里最新的那份
  const ctx = useContextMenu();
  const [menuId, setMenuId] = useState<string | null>(null);
  const menuIssue = menuId ? issues.find((i) => i.id === menuId) : undefined;

  return (
    <div className="flex h-full flex-col" aria-label={t('mode.gantt')}>
      <div
        className="flex items-center gap-1 px-4 py-1.5"
        role="radiogroup"
        aria-label={t('gantt.zoom')}
      >
        {GANTT_ZOOMS.map((z) => (
          <button
            key={z}
            type="button"
            role="radio"
            aria-checked={zoom === z}
            className={cn(
              'h-6 rounded-md px-2 text-xs',
              zoom === z
                ? 'bg-[var(--surface-chip)] font-medium'
                : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]',
            )}
            onClick={() => onZoom(z)}
          >
            {t(`gantt.${z}`)}
          </button>
        ))}
      </div>
      <div ref={scrollerRef} className="wallpaper-scroll-state min-h-0 flex-1 overflow-auto">
        {bars.length > 0 && (
          <div className="relative" style={{ width: `calc(${width + 260}px + var(--issue-peek-reserve, 0px))` }}>
            <div className="wallpaper-sticky-top sticky top-0 z-[2] flex h-7 border-b border-[var(--border-default)] bg-[var(--surface)] text-xs text-[var(--text-tertiary)]">
              <div className="wallpaper-sticky-left sticky left-0 z-[3] w-[260px] shrink-0 bg-[var(--surface)] px-4 leading-7">
                {t('gantt.issue')}
              </div>
              <div className="relative" style={{ width }}>
                {axisTicks.map((tick) => (
                  <span
                    key={tick.day}
                    className="absolute top-0 border-l border-[var(--border-default)] pl-1 leading-7"
                    style={{ left: (tick.day - from) * dw }}
                  >
                    {tick.label}
                  </span>
                ))}
              </div>
            </div>
            <div
              className="pointer-events-none absolute bottom-0 top-0 z-[1] w-px bg-[var(--accent-cta-bg)]"
              style={{ left: 260 + (today - from) * dw + dw / 2 }}
              aria-hidden
            />
            {bars.map(({ issue, start, end }) => (
              <div
                key={issue.id}
                data-issue-id={issue.id}
                onContextMenu={(e) => {
                  setMenuId(issue.id);
                  ctx.onContextMenu(e);
                }}
                className="flex h-8 items-center border-b border-[var(--border-default)] hover:bg-[var(--surface-hover)]"
              >
                <button
                  type="button"
                  className="wallpaper-sticky-left sticky left-0 z-[1] flex h-full w-[260px] shrink-0 items-center gap-2 bg-[var(--surface)] px-4 text-left text-sm"
                  data-issue-open
                  onClick={(e) => onOpen(issue, e)}
                >
                  <StatusIcon
                    status={catalog.status(issue.status)}
                    category={issue.status_category}
                  />
                  <span className="shrink-0 text-xs text-[var(--text-tertiary)]">
                    {issue.identifier}
                  </span>
                  <span className="min-w-0 truncate">{issue.title}</span>
                </button>
                <div className="relative h-full" style={{ width }}>
                  <TeamTip text={`${issue.title} · ${isoOf(start)} → ${isoOf(end)}`}>
                    <button
                      type="button"
                      aria-label={`${issue.identifier} ${isoOf(start)} → ${isoOf(end)}`}
                      className={cn(
                        'absolute top-1.5 h-5 rounded bg-[var(--accent-cta-bg)]',
                        (issue.status_category === 'done' || issue.status_category === 'closed') &&
                          'opacity-40',
                      )}
                      style={{
                        left: (start - from) * dw,
                        width: Math.max((end - start + 1) * dw, 4),
                      }}
                      data-issue-open
                      onClick={(e) => onOpen(issue, e)}
                    />
                  </TeamTip>
                </div>
              </div>
            ))}
          </div>
        )}
        {undated.length > 0 && (
          <section role="list" aria-label={t('gantt.undated')}>
            <header className="px-4 py-1.5 text-xs font-medium text-[var(--text-secondary)]">
              {t('gantt.undated')}{' '}
              <span className="text-[var(--text-tertiary)]">{undated.length}</span>
            </header>
            {undated.map((issue) => (
              <IssueRow key={issue.id} issue={issue} onOpen={onOpen} />
            ))}
          </section>
        )}
      </div>
      {menuIssue && <IssueActionsMenu issue={menuIssue} ctx={ctx} />}
    </div>
  );
}
