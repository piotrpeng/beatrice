/**
 * Team 的空状态（照 Multica CollectionPageState）：居中圆底图标 + 标题 + 一句说明（这是干什么的）+ 按钮。
 *
 *   <EmptyState icon={Inbox} title="暂无通知" hint="…" action={<Button>…</Button>} />
 *
 * 列表被筛选或搜索藏起来时用 NoMatches：标题 + 「清除筛选 / 搜索」，永不给创建。
 */
import type { LucideIcon } from 'lucide-react';
import { SearchX } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

export function EmptyState({
  icon: Icon,
  title,
  hint,
  action,
  compact = false,
}: {
  icon: LucideIcon;
  title: string;
  hint?: string;
  action?: ReactNode;
  /** 列表里被筛选藏起来的行用：不占满整块，图标和留白都小一号 */
  compact?: boolean;
}) {
  return (
    <div
      className={cn(
        'flex flex-col items-center justify-center gap-3 px-6 text-center',
        compact ? 'py-10' : 'h-full min-h-[240px] py-12',
      )}
    >
      <div
        className={cn(
          'flex items-center justify-center rounded-full bg-[var(--chat-input-chip-bg)]',
          compact ? 'h-12 w-12' : 'h-16 w-16',
        )}
      >
        <Icon size={compact ? 22 : 28} strokeWidth={1.5} className="text-[var(--cmd-palette-item-meta)]" />
      </div>
      <h2 className="text-base font-medium text-[var(--msg-assistant-text)]">{title}</h2>
      {hint && <p className="max-w-sm text-13 text-[var(--cmd-palette-item-meta)] [text-wrap:balance]">{hint}</p>}
      {action && <div className="mt-1 flex items-center gap-2">{action}</div>}
    </div>
  );
}

/**
 * 筛选或搜索把行藏起来了：标题写哪一类没有，下面的按钮只清掉正在生效的筛选 / 搜索（都没有就不给）。
 * 不给「新建」：行还在，只是被藏着。
 */
export function NoMatches({
  title,
  hint,
  onReset,
  hasFilters = false,
  hasSearch = false,
}: {
  title: string;
  hint?: string;
  /** 清掉筛选和搜索；没有任何一项生效时不出按钮 */
  onReset?: () => void;
  hasFilters?: boolean;
  hasSearch?: boolean;
}) {
  const { t } = useTranslation('team');
  const narrowed = hasFilters || hasSearch;
  const resetLabel = hasFilters && hasSearch
    ? t('list.clearFiltersAndSearch')
    : hasSearch
      ? t('list.clearSearch')
      : t('list.clearFilters');
  return (
    <EmptyState
      compact
      icon={SearchX}
      title={title}
      hint={hint}
      action={
        onReset && narrowed ? (
          <Button variant="secondary" size="sm" compact onClick={onReset}>
            {resetLabel}
          </Button>
        ) : undefined
      }
    />
  );
}
