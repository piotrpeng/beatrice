// Modified by the Kwork project.
import { useCallback, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';

import { Spinner } from '@/components/ui/spinner';
import { makerChatStore } from '@/lib/makerChatStore';
import { cn } from '@/lib/utils';
import type { SidebarRightStatusKind } from './sidebarRightStatus';

/**
 * 会话行的右侧状态指示器。文字模式与列表模式共用这一份
 * 颜色和文案，各宿主只决定定位。
 */
export function SidebarRightStatusIndicator({
  kind,
  isActive,
  sessionId,
  className,
}: {
  kind: Exclude<SidebarRightStatusKind, 'time'>;
  isActive: boolean;
  sessionId?: string;
  className?: string;
}) {
  const { t } = useTranslation();
  const continuing = useSyncExternalStore(
    useCallback(
      (listener) => sessionId ? makerChatStore.subscribe(sessionId, listener) : () => {},
      [sessionId],
    ),
    useCallback(
      () => sessionId !== undefined && makerChatStore.isContinuationPreparing(sessionId),
      [sessionId],
    ),
  );

  if (kind === 'running' || (kind === 'error' && continuing)) {
    const label = continuing
      ? t('chat.interruptedBanner.continuing')
      : t('ccAgent.sidebar.status.running', 'Running');
    return (
      <Spinner
        data-sidebar-right-status={continuing ? 'continuing' : 'running'}
        role="img"
        size={12}
        strokeWidth={2}
        className={cn(
          'size-4',
          isActive ? 'text-sidebar-item-active-foreground' : 'text-sidebar-action-icon',
          className,
        )}
        aria-label={label}
        title={label}
      />
    );
  }

  const label =
    kind === 'error'
      ? t('ccAgent.sidebar.status.error', 'Failed — click to view')
      : kind === 'awaiting'
        ? t('ccAgent.sidebar.status.needsAttention', 'Awaiting your input')
        : t('ccAgent.sidebar.status.done', 'Completed — click to view');
  const color =
    kind === 'error'
      ? 'var(--card-status-error)'
      : kind === 'awaiting'
        ? 'var(--card-status-awaiting)'
        : 'var(--card-status-done)';

  return (
    <span
      data-sidebar-right-status={kind}
      role="img"
      className={cn('inline-flex size-4 items-center justify-center', className)}
      aria-label={label}
      title={label}
    >
      <span
        className="size-2 rounded-full"
        style={{ backgroundColor: color }}
        aria-hidden
      />
    </span>
  );
}
