/**
 * 任务详情右栏所有分区共用的头（照 Multica 各分区头）：整行是一个按钮，悬停有底色，
 * 标题 + 可选计数 + 旋转箭头（展开时转 90°），折叠时标题变灰。
 * `trailing` 是按钮内靠右的只读内容（运行中数量）；`actions` 是右边的兄弟控件（「+」「⋯」这类，不能嵌进按钮里）。
 *
 *   <SidebarSectionHeader title={t('title')} count={3} open={open} onToggle={() => setOpen(!open)} actions={<PlusButton />} />
 */
import { ChevronRight } from 'lucide-react';
import type { ReactNode } from 'react';

import { cn } from '@/lib/utils';
import { CHEVRON_MOTION } from '../../components/motion';
import { toggleAtScrollAnchor } from '../../components/scrollAnchorToggle';

export function SidebarSectionHeader({
  title,
  count,
  open,
  onToggle,
  trailing,
  actions,
  id,
}: {
  title: ReactNode;
  count?: number;
  open: boolean;
  onToggle: () => void;
  trailing?: ReactNode;
  actions?: ReactNode;
  id?: string;
}) {
  return (
    <div className="mb-1 flex min-h-9 items-center gap-1">
      <button
        type="button"
        id={id}
        aria-expanded={open}
        onClick={(event) => toggleAtScrollAnchor(event.currentTarget, onToggle)}
        className={cn(
          'flex min-h-9 w-full min-w-0 flex-1 items-center gap-1 rounded-md px-2 py-1 text-xs font-medium transition-colors hover:bg-[var(--surface-hover)]',
          open
            ? 'text-[var(--text-primary)]'
            : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
        )}
      >
        <span className="truncate">{title}</span>
        {count !== undefined && (
          <span className="shrink-0 tabular-nums text-[var(--text-tertiary)]">{count}</span>
        )}
        <ChevronRight
          className={cn('h-3 w-3 shrink-0 text-[var(--text-tertiary)]', CHEVRON_MOTION, open && 'rotate-90')}
          aria-hidden
        />
        {trailing && <span className="ml-auto flex shrink-0 items-center">{trailing}</span>}
      </button>
      {actions}
    </div>
  );
}
