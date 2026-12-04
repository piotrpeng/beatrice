/**
 * Team 详情页标题行的面包屑（照 Multica BreadcrumbHeader）：`[‹ 来源 ›] 上级 › 上级 › 当前页`。
 * 上级都是能点回去的容器（列表页、所属项目），当前页 `leaf` 不可点、可省（加载中 / 找不到时只给上级）。
 * `back` 是从收件箱 / 我的任务点进来时的返回入口（见 backLink.ts）；`leading` 放在最前（任务侧边预览的收起按钮）。
 */
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { Fragment, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { cn } from '@/lib/utils';

import type { BackLink } from './backLink';

export interface Crumb {
  label: ReactNode;
  to: string;
  /** 名字可能很长的上级（所属项目）：窄了截它，不挤当前页 */
  truncate?: string;
}

const LINK = 'rounded px-1 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]';

function Separator() {
  return <ChevronRight aria-hidden size={12} className="shrink-0 text-[var(--text-tertiary)]" />;
}

export function TeamBreadcrumb({
  back,
  segments,
  leaf,
  leading,
}: {
  back?: BackLink;
  segments: Crumb[];
  leaf?: ReactNode;
  leading?: ReactNode;
}) {
  const navigate = useNavigate();
  return (
    <span className="flex min-w-0 items-center gap-1" style={WINDOW_NO_DRAG_STYLE}>
      {leading}
      {back && (
        <>
          <button type="button" className={cn('-ml-1 flex shrink-0 items-center gap-0.5 rounded-sm font-normal focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]', LINK)} onClick={back.onClick}>
            <ChevronLeft aria-hidden size={14} />
            {back.label}
          </button>
          <Separator />
        </>
      )}
      {segments.map((s, i) => (
        <Fragment key={s.to}>
          {i > 0 && <Separator />}
          <button
            type="button"
            className={cn('font-normal', LINK, s.truncate ? 'min-w-0 truncate' : 'shrink-0', i === 0 && !back && '-ml-1')}
            title={s.truncate}
            onClick={() => navigate(s.to)}
          >
            {s.label}
          </button>
        </Fragment>
      ))}
      {leaf != null && (
        <>
          {(back || segments.length > 0) && <Separator />}
          <span className="flex min-w-0 items-center gap-1.5">{leaf}</span>
        </>
      )}
    </span>
  );
}
