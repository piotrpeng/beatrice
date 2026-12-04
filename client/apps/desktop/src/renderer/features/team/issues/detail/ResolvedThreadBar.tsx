/**
 * 已解决（没有指定结论）的讨论整串收成一张卡片（照 Multica ResolvedThreadBar）：
 * 串首作者 + 正文预览、谁解决的、回复数、展开箭头；点整张卡片展开。
 * 指定了结论的讨论不走这里：串首 + 结论照常露出，其余回复收在「展开其余 N 条回复」后面。
 */
import { CheckCircle2, ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';

export function ResolvedThreadBar({
  author,
  preview,
  resolvedBy,
  replyCount,
  onExpand,
}: {
  author: string;
  preview: string;
  resolvedBy: string;
  replyCount: number;
  onExpand: () => void;
}) {
  const { t } = useTranslation('teamIssues');
  return (
    <button
      type="button"
      aria-expanded={false}
      aria-label={t('comment.expandThread')}
      className="flex w-full min-w-0 items-center gap-2.5 rounded-xl px-4 py-3 text-left transition-colors hover:bg-[var(--surface-hover)]"
      data-resolved-bar
      onClick={onExpand}
    >
      <CheckCircle2 className="h-4 w-4 shrink-0 text-[var(--diff-add-fg)]" aria-hidden />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-2 text-14">
          <span className="min-w-0 max-w-[50%] truncate font-medium text-[var(--text-primary)]" title={author}>{author}</span>
          <span className="min-w-0 truncate text-[var(--text-secondary)]" data-thread-preview>
            {preview}
          </span>
        </span>
        <span className="text-12 text-[var(--text-tertiary)]">
          {t('comment.resolvedBy', { who: resolvedBy })}
          {replyCount > 0 && ` · ${t('comment.replyCount', { count: replyCount })}`}
        </span>
      </span>
      <ChevronRight className="h-3.5 w-3.5 shrink-0 rotate-90 text-[var(--text-secondary)]" aria-hidden />
    </button>
  );
}
