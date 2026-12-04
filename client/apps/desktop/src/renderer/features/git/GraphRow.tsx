/**
 * Git 图单个行按钮(文本区)。从 GitGraphDialog 拆出独立模块:
 * React.memo 依赖 props 浅比较稳定引用,与对话框内部回调解耦,
 * 也让组件测试能对渲染次数做计数代理。
 *
 * 注意:引擎无关(会话内容不区分 Claude/Codex),AWB 与 SSH 项目共用同一入口。
 */

import { memo } from 'react';
import { GitBranch, GitMerge, Tag } from 'lucide-react';

import { cn } from '@/lib/utils';
import type { ReviewGitGraphCommit } from '@/lib/gitReview.types';

import { GIT_GRAPH_ROW_HEIGHT } from './gitGraphLayout';

const SELECTED_BG = 'color-mix(in oklab, var(--text-primary) 10%, transparent)';

export interface GraphRowProps {
  commit: ReviewGitGraphCommit;
  index: number;
  selected: boolean;
  hovered: boolean;
  gridTemplate: string;
  locale: string;
  /** 选中该行(hash 由 commit 携带),引用由父层保持稳定。 */
  onSelect: (hash: string) => void;
  onHover: (hash: string | null) => void;
}

export function GraphRowInner({
  commit,
  index,
  selected,
  hovered,
  gridTemplate,
  locale,
  onSelect,
  onHover,
}: GraphRowProps) {
  const chips = commit.refs.slice(0, 4);
  const textCell = (extra?: string) => cn(
    'flex h-full min-w-0 items-center border-y border-transparent px-3',
    extra,
    selected && 'border-b-[var(--border-default)]',
    selected && index > 0 && 'border-t-[var(--border-default)]',
    !selected && 'group-hover:bg-[var(--surface-hover)] group-focus-visible:bg-[var(--surface-hover)]',
    hovered && !selected && 'bg-[var(--surface-hover)]',
  );
  const textCellStyle = selected ? { backgroundColor: SELECTED_BG } : undefined;
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={() => onSelect(commit.hash)}
      onMouseEnter={() => onHover(commit.hash)}
      onMouseLeave={() => onHover(null)}
      className="group absolute left-0 grid w-full min-w-0 items-center text-left focus-visible:outline-none"
      data-graph-row={index}
      style={{
        top: index * GIT_GRAPH_ROW_HEIGHT,
        height: GIT_GRAPH_ROW_HEIGHT,
        gridTemplateColumns: gridTemplate,
      }}
    >
      <span />
      <span className={textCell('gap-1.5')} style={textCellStyle}>
        {chips.length > 0 && (
          <span className="flex min-w-0 max-w-[50%] shrink items-center gap-1.5 overflow-hidden">
            {chips.map((ref) => <RefChip key={`${ref.kind}:${ref.name}`} refInfo={ref} />)}
          </span>
        )}
        {commit.parents.length > 1 && (
          <GitMerge size={12} className="shrink-0 text-[var(--git-renamed)]" />
        )}
        <span
          className="min-w-[80px] flex-1 truncate text-13 text-[var(--text-primary)]"
          title={commit.subject || commit.hash.slice(0, 7)}
        >
          {commit.subject || commit.hash.slice(0, 7)}
        </span>
      </span>
      <span
        className={textCell(cn(
          'truncate border-l border-transparent text-13 text-[var(--text-secondary)]',
          selected && 'border-[var(--border-default)]',
        ))}
        style={textCellStyle}
      >
        {formatGraphDate(commit.authoredAtMs, locale)}
      </span>
      <span
        className={textCell(cn(
          'truncate border-l border-transparent text-13 font-medium text-[var(--text-secondary)]',
          selected && 'border-[var(--border-default)]',
        ))}
        style={textCellStyle}
      >
        {commit.authorName}
      </span>
      <span
        className={textCell(cn(
          'truncate border-l border-transparent font-mono text-13 text-[var(--text-secondary)]',
          selected && 'border-[var(--border-default)]',
        ))}
        style={textCellStyle}
      >
        {commit.hash.slice(0, 7)}
      </span>
    </button>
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

function RefChip({ refInfo, wide = false }: { refInfo: ReviewGitGraphCommit['refs'][number]; wide?: boolean }) {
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

/**
 * memo 导出:hover/selected 只翻转命中行的两个 boolean,其余行 props 逐项浅等
 * (commit/layout 行对象引用不变、回调稳定)→ 跳过整图重渲染。
 */
export const GraphRow = memo(GraphRowInner);
