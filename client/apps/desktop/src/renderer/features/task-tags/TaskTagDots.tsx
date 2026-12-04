/**
 * TaskTagDots — 会话行上的标签色点。每个标签一个小圆点,顺序与目录 sortOrder 一致。
 * 白色标签描边,否则在浅色背景上不可见。
 */
import { useTranslation } from 'react-i18next';
import type { TaskTag } from '@cindy/maker-shared/task-tags';
import { taskTagDisplayName } from './taskTagDisplay';
import { cn } from '@/lib/utils';

export function TaskTagDots({
  tags,
  className,
}: {
  tags: readonly TaskTag[] | undefined;
  className?: string;
}) {
  const { t } = useTranslation();
  if (!tags?.length) return null;
  return (
    <span className={cn('inline-flex shrink-0 items-center gap-[3px]', className)}>
      {tags.map((tag) => (
        <span
          key={tag.id}
          role="img"
          aria-label={taskTagDisplayName(tag, t)}
          title={taskTagDisplayName(tag, t)}
          className={cn(
            'size-[7px] shrink-0 rounded-full',
            tag.color === 'white' && 'shadow-[inset_0_0_0_1px_var(--task-tag-white-check)]',
          )}
          style={{ backgroundColor: `var(--task-tag-${tag.color})` }}
        />
      ))}
    </span>
  );
}
