import { GitMerge, GitPullRequestArrow, GitPullRequestClosed, GitPullRequestDraft } from 'lucide-react';
import { useLayoutEffect, useRef, useState, type MouseEvent, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';

import type { TeamIssue } from './types';

const MARKER = {
  open: { Icon: GitPullRequestArrow, tone: 'text-[var(--diff-add-fg)]' },
  draft: { Icon: GitPullRequestDraft, tone: 'text-[var(--text-tertiary)]' },
  merged: { Icon: GitMerge, tone: 'text-[var(--focus-ring)]' },
  closed: { Icon: GitPullRequestClosed, tone: 'text-[var(--error-fg)]' },
};
const CHIP = 'inline-flex min-w-0 max-w-36 items-center gap-1 rounded-md bg-[var(--surface-chip)] px-1.5 py-0.5 text-[11px] tabular-nums';
const LINK = cn(CHIP, 'cursor-pointer hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline focus-visible:-outline-offset-1');
const OVERFLOW = 'shrink-0 text-[11px] tabular-nums text-[var(--text-tertiary)]';
const stopPress = (event: SyntheticEvent) => event.stopPropagation();

function openRequest(event: SyntheticEvent, url: string) {
  event.preventDefault();
  event.stopPropagation();
  void window.electronAPI.openExternal(url);
}

export function IssueMergeRequests({
  issue,
  max,
  embedded = false,
  className,
}: {
  issue: TeamIssue;
  max: number;
  embedded?: boolean;
  className?: string;
}) {
  const { t } = useTranslation('teamVcs');
  const candidates = (issue.merge_requests ?? []).filter((pr) => /^https?:\/\//i.test(pr.html_url)).slice(0, max);
  const total = Math.max(candidates.length, issue.merge_request_count ?? issue.merge_requests?.length ?? 0);
  const rowRef = useRef<HTMLSpanElement>(null);
  const measureRef = useRef<HTMLSpanElement>(null);
  const [fitCount, setFitCount] = useState<number>();

  useLayoutEffect(() => {
    const row = rowRef.current;
    const mirror = measureRef.current;
    if (!row || !mirror) return;
    const measure = () => {
      const width = row.getBoundingClientRect().width;
      if (!width) return;
      const gap = Number.parseFloat(getComputedStyle(row).columnGap) || 0;
      const overflowWidth = mirror.lastElementChild?.getBoundingClientRect().width ?? 0;
      const widths = Array.from(mirror.children).slice(0, -1).map((el) => el.getBoundingClientRect().width);
      let shown = widths.length;
      let used = widths.reduce((sum, candidate) => sum + candidate, 0);
      while (shown > 1 && used + (shown - 1) * gap + (shown < total ? overflowWidth + gap : 0) > width) {
        shown -= 1;
        used -= widths[shown];
      }
      setFitCount(shown);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    for (const chip of Array.from(mirror.children)) observer.observe(chip);
    return () => observer.disconnect();
  }, [issue.merge_requests, issue.merge_requests_span_repos, max, total]);

  if (!candidates.length) return null;
  const shown = candidates.slice(0, Math.max(1, fitCount ?? candidates.length));
  const hidden = total - shown.length;
  const showRepo = issue.merge_requests_span_repos ?? new Set(candidates.map((pr) => pr.repo)).size > 1;
  const content = (pr: typeof candidates[number]) => {
    const { Icon, tone } = MARKER[pr.state] ?? MARKER.open;
    return (
      <>
        <Icon aria-hidden className={cn('size-3 shrink-0', tone)} />
        {showRepo && <span className="min-w-0 truncate">{pr.repo.split('/').at(-1)}</span>}
        <span className="shrink-0">!{pr.number}</span>
      </>
    );
  };
  return (
    <span className={cn('inline-grid min-w-0 max-w-full text-[var(--text-secondary)]', className)} data-testid="issue-mr-chips">
      <span ref={rowRef} className="flex min-w-0 items-center gap-1 overflow-hidden">
        {shown.map((pr) => {
          const label = `${pr.repo ? `${pr.repo} ` : ''}!${pr.number} · ${t(`pr.state.${pr.state}`)}`;
          const attrs = {
            'aria-label': label,
            'data-mr-state': pr.state,
            className: LINK,
            title: pr.title ? `${label}\n${pr.title}` : label,
            onClick: (event: SyntheticEvent) => openRequest(event, pr.html_url),
            onAuxClick: (event: MouseEvent) => { if (event.button === 1) openRequest(event, pr.html_url); },
            onMouseDown: stopPress,
            onPointerDown: stopPress,
          };
          return embedded ? (
            <span key={pr.id} role="link" tabIndex={0} {...attrs}
              onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') openRequest(event, pr.html_url); }}>
              {content(pr)}
            </span>
          ) : (
            <a key={pr.id} href={pr.html_url} {...attrs}>{content(pr)}</a>
          );
        })}
        {hidden > 0 && <span className={OVERFLOW} data-testid="issue-mr-overflow">+{hidden}</span>}
      </span>
      <span ref={measureRef} aria-hidden className="pointer-events-none invisible relative flex h-0 items-center gap-1 overflow-hidden">
        {candidates.map((pr) => (
          <span key={pr.id} className={cn(CHIP, 'shrink-0')}>{content(pr)}</span>
        ))}
        <span className={cn(OVERFLOW, total === candidates.length && 'absolute')}>+{Math.max(1, total - 1)}</span>
      </span>
    </span>
  );
}
