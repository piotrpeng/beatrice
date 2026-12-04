/**
 * Read-only Git Graph dialog. Visual chrome matches ZCode 3.8.1:
 * inspect metadata only, never checkout or open a review diff.
 *
 * E4 性能结构:
 * - 布局一次生成 hash→rowIndex 与边描述(渲染零 findIndex);
 * - 行按钮按可见窗口 + overscan 虚拟挂载,DOM 行数有界;
 * - 边按「child 行在窗口内才画」裁剪,SVG 仍以整图坐标定位,窗口外行
 *   的边由其可见 child 行照常画入(child 可见 ⇒ 该边必可见),不丢边;
 * - GraphRow memo + 稳定回调:hover/selected 只重渲染翻转的行。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, GitBranch, RefreshCw, Tag, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { extractIpcError } from '@/utils/ipcError';
import { Spinner } from '@/components/ui/spinner';
import { gitReviewApiFor } from '@/lib/gitReviewTransport';
import type { ReviewGitGraphData, ReviewGitGraphRef } from '@/lib/gitReview.types';
import {
  GIT_GRAPH_NODE_RADIUS,
  GIT_GRAPH_ROW_HEIGHT,
  GIT_GRAPH_SELECTED_NODE_RADIUS,
  GIT_GRAPH_SELECTED_RING_RADIUS,
  gitGraphEdgePath,
  gitGraphLaneColor,
  gitGraphLaneX,
  gitGraphRowY,
  gitGraphVisibleRange,
  layoutGitGraph,
} from './gitGraphLayout';
import { GraphRow } from './GraphRow';

const PAGE_SIZE = 50;
const SELECTED_BG = 'color-mix(in oklab, var(--text-primary) 10%, transparent)';

export function GitGraphDialog({
  open,
  sessionId,
  deviceLinkDeviceId,
  onOpenChange,
}: {
  open: boolean;
  sessionId: string | null;
  deviceLinkDeviceId?: string | null;
  onOpenChange: (open: boolean) => void;
}) {
  const { t, i18n } = useTranslation();
  const [data, setData] = useState<ReviewGitGraphData | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedHash, setSelectedHash] = useState<string | null>(null);
  const [hoveredHash, setHoveredHash] = useState<string | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(0);
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const api = gitReviewApiFor(deviceLinkDeviceId);

  const load = useCallback(async (mode: 'replace' | 'append' = 'replace') => {
    if (!sessionId) return;
    const skip = mode === 'append' ? data?.commits.length ?? 0 : 0;
    if (mode === 'append') setLoadingMore(true);
    else setLoading(true);
    try {
      const next = await api.graph({ sessionId, skip, maxCount: PAGE_SIZE });
      setData((current) => {
        if (mode === 'append' && current) {
          const seen = new Set(current.commits.map((commit) => commit.hash));
          return {
            ...next,
            commits: [...current.commits, ...next.commits.filter((commit) => !seen.has(commit.hash))],
          };
        }
        return next;
      });
      setError(null);
      if (mode === 'replace') setSelectedHash(null);
    } catch (err) {
      setError(extractIpcError(err)?.message ?? (err instanceof Error ? err.message : String(err)));
    } finally {
      setLoading(false);
      setLoadingMore(false);
    }
  }, [api, data?.commits.length, sessionId]);

  useEffect(() => {
    if (!open) {
      setData(null);
      setError(null);
      setSelectedHash(null);
      setScrollTop(0);
      return;
    }
    void load('replace');
  }, [open, sessionId, deviceLinkDeviceId]); // eslint-disable-line react-hooks/exhaustive-deps -- reload on open/session only

  const layout = useMemo(() => layoutGitGraph(data?.commits ?? []), [data?.commits]);
  const rowIndexByHash = layout.rowIndex;
  const selected = data?.commits.find((commit) => commit.hash === selectedHash) ?? null;
  const related = useMemo(
    () => relatedHashes(layout.rows, rowIndexByHash, hoveredHash ?? selectedHash),
    [hoveredHash, layout.rows, rowIndexByHash, selectedHash],
  );
  const graphColWidth = Math.max(56, layout.width + 12);
  const gridTemplate = `${graphColWidth}px minmax(260px, 1fr) 128px 112px 84px`;

  // 虚拟窗口:滚动容器量出的视口高度 + scrollTop → 可见行区间(+ overscan)
  const { start: windowStart, end: windowEnd } = gitGraphVisibleRange(scrollTop, viewportHeight, layout.rows.length);

  const measureViewport = useCallback((el: HTMLDivElement | null) => {
    if (el && el.clientHeight > 0) setViewportHeight(el.clientHeight);
  }, []);

  const scrollerRefCb = useCallback((el: HTMLDivElement | null) => {
    scrollerRef.current = el;
    measureViewport(el);
  }, [measureViewport]);

  const handleScroll = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    // 滚动是唯一可靠入口:jsdom/弹窗布局下 clientHeight 首测可能为 0,
    // 每次滚动顺带补量视口高度,保证窗口计算有据。
    if (el.clientHeight > 0) setViewportHeight(el.clientHeight);
    setScrollTop(el.scrollTop);
    if (!data?.hasMore || loadingMore || loading) return;
    if (el.scrollHeight - el.scrollTop - el.clientHeight <= 96) void load('append');
  }, [data?.hasMore, load, loading, loadingMore]);

  // 行回调:模块级稳定引用 + 函数式 setState,memo 行不因闭包换引用而失效
  const handleHover = useCallback((hash: string | null) => setHoveredHash(hash), []);
  const handleSelect = useCallback((hash: string) => {
    setSelectedHash((current) => (current === hash ? null : hash));
  }, []);

  if (!open) return null;

  const showGraph = Boolean(data && data.commits.length > 0 && !error);
  const showLoading = loading && !data && !error;
  const showEmpty = !loading && !error && data && data.commits.length === 0;

  return (
    <div
      className="fixed inset-0 z-[10000] flex items-center justify-center"
      style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
    >
      <button
        type="button"
        aria-label={t('rightSidebar.review.graph.close')}
        className="absolute inset-0 bg-black/60 backdrop-blur-[2px]"
        onClick={() => onOpenChange(false)}
      />
      <div
        role="dialog"
        aria-labelledby="git-graph-title"
        aria-describedby="git-graph-desc"
        className="relative flex h-[min(78vh,720px)] w-[min(100%-2rem,64rem)] max-w-5xl flex-col overflow-hidden rounded-2xl border border-[var(--border-default)] bg-background text-13 text-[var(--text-primary)] shadow-[var(--shadow-menu)]"
      >
        <h2 id="git-graph-title" className="sr-only">{t('rightSidebar.review.graph.title')}</h2>
        <p id="git-graph-desc" className="sr-only">{t('rightSidebar.review.graph.dialogDescription')}</p>
        <button
          type="button"
          aria-label={t('rightSidebar.review.graph.close')}
          onClick={() => onOpenChange(false)}
          className="absolute right-2 top-2 z-30 flex h-7 w-7 items-center justify-center rounded-md bg-[color-mix(in_srgb,var(--panel-bg)_80%,transparent)] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
        >
          <X size={14} />
        </button>
        {showLoading ? (
          <div className="flex h-full items-center justify-center bg-[var(--panel-bg)] text-[var(--text-secondary)]">
            <Spinner size={20} />
          </div>
        ) : error && !data ? (
          <div className="flex h-full items-center justify-center bg-[var(--panel-bg)] p-6">
            <div className="flex max-w-md items-start gap-3 rounded-xl border border-[var(--border-default)] bg-[var(--surface)] p-4 text-13">
              <AlertTriangle size={16} className="mt-0.5 shrink-0 text-[var(--warning-fg)]" />
              <p className="break-words text-[var(--text-secondary)]">
                {t('rightSidebar.review.graph.error', { error })}
              </p>
            </div>
          </div>
        ) : (
          <>
            <div className="border-b border-[var(--border-default)] bg-[color-mix(in_srgb,var(--surface)_40%,transparent)] px-3 py-2">
              <div className="flex min-w-0 items-center justify-between gap-3">
                <div className="flex min-w-0 items-center gap-2">
                  <GitBranch size={14} className="shrink-0 text-[var(--text-primary)]" />
                  <span className="truncate text-13 font-medium text-[var(--text-primary)]">
                    {t('rightSidebar.review.graph.title')}
                  </span>
                </div>
                <button
                  type="button"
                  aria-label={t('rightSidebar.review.graph.refresh')}
                  onClick={() => void load('replace')}
                  className="mr-8 flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                >
                  <Spinner icon={RefreshCw} size={14} spinning={loading && !loadingMore} />
                </button>
              </div>
            </div>
            {showEmpty ? (
              <div className="flex min-h-0 flex-1 items-center justify-center p-6">
                <div className="max-w-sm text-center">
                  <GitBranch size={32} className="mx-auto text-[var(--text-tertiary)]" />
                  <p className="mt-3 text-13 font-medium text-[var(--text-primary)]">
                    {t('rightSidebar.review.graph.emptyTitle')}
                  </p>
                  <p className="mt-1 text-13 text-[var(--text-secondary)]">
                    {t('rightSidebar.review.graph.emptyDesc')}
                  </p>
                </div>
              </div>
            ) : showGraph && data ? (
              <>
                <div className="min-h-0 flex-1 overflow-auto bg-[var(--panel-bg)]" ref={scrollerRefCb} onScroll={handleScroll}>
                  <div className="min-w-[760px]">
                    <div className="grid" style={{ gridTemplateColumns: gridTemplate }}>
                      <div className="border-b border-r border-[var(--border-default)] bg-[var(--surface)] px-3 py-2 text-13 font-medium text-[var(--text-secondary)]">
                        {t('rightSidebar.review.graph.column.graph')}
                      </div>
                      <HeaderCell label={t('rightSidebar.review.graph.column.description')} rule />
                      <HeaderCell label={t('rightSidebar.review.graph.column.date')} rule />
                      <HeaderCell label={t('rightSidebar.review.graph.column.author')} rule />
                      <HeaderCell label={t('rightSidebar.review.graph.column.commit')} />
                    </div>
                    <div className="relative" style={{ height: layout.height }}>
                      {layout.rows.slice(windowStart, windowEnd + 1).map((row, offset) => {
                        const index = windowStart + offset;
                        return (
                          <GraphRow
                            key={row.commit.hash}
                            commit={row.commit}
                            index={index}
                            selected={row.commit.hash === selectedHash}
                            hovered={row.commit.hash === hoveredHash && row.commit.hash !== selectedHash}
                            gridTemplate={gridTemplate}
                            locale={i18n.language}
                            onSelect={handleSelect}
                            onHover={handleHover}
                          />
                        );
                      })}
                      <div
                        className="pointer-events-none absolute bottom-0 left-0 top-0 z-[1] border-r border-[var(--border-default)] bg-[color-mix(in_srgb,var(--panel-bg)_65%,transparent)]"
                        style={{ width: graphColWidth }}
                      >
                        <svg
                          width={layout.width}
                          height={layout.height}
                          className="overflow-visible"
                          aria-hidden="true"
                          data-graph-svg=""
                        >
                          {layout.rows.slice(windowStart, windowEnd + 1).map((row, offset) => {
                            const index = windowStart + offset;
                            const selectedNode = row.commit.hash === selectedHash;
                            const hoveredNode = row.commit.hash === hoveredHash;
                            return (
                              <g key={row.commit.hash}>
                                {row.parents.map((parent) => {
                                  // 边描述由布局期预计算(parentIndex),渲染零查找。
                                  // 悬空 parent(不在已加载窗口)没有目标行,无几何可画。
                                  if (parent.parentIndex < 0) return null;
                                  return (
                                    <path
                                      key={`${row.commit.hash}-${parent.hash}`}
                                      d={gitGraphEdgePath(
                                        gitGraphLaneX(parent.fromLane),
                                        gitGraphRowY(index),
                                        gitGraphLaneX(parent.toLane),
                                        gitGraphRowY(parent.parentIndex),
                                      )}
                                      fill="none"
                                      stroke={gitGraphLaneColor(parent.toLane)}
                                      strokeWidth={2}
                                      opacity={related ? (related.has(row.commit.hash) && related.has(parent.hash) ? 1 : 0.3) : 0.55}
                                    />
                                  );
                                })}
                                <circle
                                  cx={gitGraphLaneX(row.lane)}
                                  cy={gitGraphRowY(index)}
                                  r={selectedNode ? GIT_GRAPH_SELECTED_NODE_RADIUS : GIT_GRAPH_NODE_RADIUS}
                                  fill={gitGraphLaneColor(row.lane)}
                                  stroke="var(--panel-bg)"
                                  strokeWidth={2}
                                  opacity={related && !selectedNode && !hoveredNode ? 0.8 : 1}
                                />
                                {selectedNode && (
                                  <circle
                                    cx={gitGraphLaneX(row.lane)}
                                    cy={gitGraphRowY(index)}
                                    r={GIT_GRAPH_SELECTED_RING_RADIUS}
                                    fill="none"
                                    stroke={gitGraphLaneColor(row.lane)}
                                    strokeWidth={1}
                                    opacity={0.85}
                                  />
                                )}
                              </g>
                            );
                          })}
                        </svg>
                      </div>
                    </div>
                    {data.hasMore && (
                      <button
                        type="button"
                        disabled={loadingMore}
                        onClick={() => void load('append')}
                        className="flex h-10 w-full items-center border-b border-[var(--border-default)] px-3 text-13 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] disabled:cursor-default disabled:opacity-60"
                      >
                        {loadingMore ? t('rightSidebar.review.graph.loadMoreLoading') : t('rightSidebar.review.graph.loadMore')}
                      </button>
                    )}
                  </div>
                </div>
                {selected && <Inspector commit={selected} locale={i18n.language} />}
              </>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}

function relatedHashes(
  rows: ReturnType<typeof layoutGitGraph>['rows'],
  rowIndexByHash: Map<string, number>,
  focus: string | null,
): Set<string> | null {
  if (!focus) return null;
  const hashes = new Set<string>([focus]);
  const focusIndex = rowIndexByHash.get(focus);
  if (focusIndex !== undefined) {
    // parents of the focused row
    for (const parent of rows[focusIndex]?.parents ?? []) hashes.add(parent.hash);
  }
  // rows that reference focus as a parent: scan is O(n) only on hover change,
  // using precomputed edges (no per-row findIndex).
  for (const row of rows) {
    if (row.parents.some((parent) => parent.hash === focus)) hashes.add(row.commit.hash);
  }
  return hashes;
}

function HeaderCell({ label, rule = false }: { label: string; rule?: boolean }) {
  return (
    <div className={cn(
      'border-b border-[var(--border-default)] bg-[var(--surface)] px-3 py-2 text-13 font-medium text-[var(--text-secondary)]',
      rule && 'border-r',
    )}
    >
      {label}
    </div>
  );
}

function formatGraphDate(ms: number, locale: string): string {
  if (!ms) return '';
  return new Intl.DateTimeFormat(locale, {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(ms));
}

function RefChip({ refInfo, wide = false }: { refInfo: ReviewGitGraphRef; wide?: boolean }) {
  const Icon = refInfo.kind === 'tag' ? Tag : GitBranch;
  return (
    <span
      className={cn(
        'inline-flex h-5 min-w-0 items-center gap-1 rounded-md border border-[var(--border-default)] bg-[var(--surface)] px-1.5 text-13 text-[var(--text-secondary)]',
        refInfo.kind === 'head' && 'border-[var(--git-descendant)] text-[var(--text-primary)]',
        refInfo.kind === 'tag' && 'border-[var(--git-added)]',
      )}
      style={refInfo.kind === 'head' ? { backgroundColor: SELECTED_BG } : undefined}
    >
      <Icon size={10} className="shrink-0" />
      <span className={cn('truncate', wide ? 'max-w-48' : 'max-w-32')}>{refInfo.name}</span>
    </span>
  );
}

function Inspector({ commit, locale }: { commit: ReviewGitGraphData['commits'][number]; locale: string }) {
  const { t } = useTranslation();
  return (
    <div className="border-t border-[var(--border-default)] bg-[color-mix(in_srgb,var(--surface)_45%,transparent)] px-3 py-3">
      <div className="grid gap-3 text-13 text-[var(--text-secondary)] md:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
        <div className="min-w-0">
          <div className="mb-1 text-13 font-medium text-[var(--text-secondary)]">
            {t('rightSidebar.review.graph.detail.subject')}
          </div>
          <div className="break-words text-13 text-[var(--text-primary)]">
            {commit.subject || commit.hash.slice(0, 7)}
          </div>
          {commit.refs.length > 0 && (
            <div className="mt-2 flex min-w-0 flex-wrap gap-1">
              {commit.refs.map((ref) => (
                <RefChip key={`${ref.kind}:${ref.name}`} refInfo={ref} wide />
              ))}
            </div>
          )}
        </div>
        <div className="grid min-w-0 grid-cols-2 gap-x-3 gap-y-2">
          <InspectorField
            label={t('rightSidebar.review.graph.detail.commit')}
            value={commit.hash}
            mono
          />
          <InspectorField
            label={t('rightSidebar.review.graph.detail.author')}
            value={commit.authorName || '—'}
          />
          <InspectorField
            label={t('rightSidebar.review.graph.detail.date')}
            value={formatGraphDate(commit.authoredAtMs, locale) || '—'}
          />
          <InspectorField
            label={t('rightSidebar.review.graph.detail.parents')}
            value={commit.parents.map((hash) => hash.slice(0, 7)).join(', ') || '—'}
            mono
          />
        </div>
      </div>
    </div>
  );
}

function InspectorField({
  label,
  value,
  mono = false,
}: {
  label: string;
  value: string;
  mono?: boolean;
}) {
  return (
    <div className="min-w-0">
      <div className="text-13 text-[var(--text-tertiary)]">{label}</div>
      <div className={cn('truncate text-13 text-[var(--text-primary)]', mono && 'font-mono')}>{value}</div>
    </div>
  );
}
