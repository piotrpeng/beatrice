/**
 * ContextUsageNoticeBanner — 任务上下文占用超过阈值时，提醒用户另起任务省 token。
 *
 * 骨架对齐 ConnectProviderBanner(自判可见、不可见渲染 null、挂载处零开销)，但这条是
 * **一次性告知**而不是引导：点 X 后写 localStorage(按 sessionId 记账)，同一任务不再出现。
 * 这是引导类与告知类的分野 —— 引导可在条件再次成立时重现(见 providerOnboardingDismissal)，
 * 告知读过就是读过。
 *
 * 占用率由父级用 resolveSessionContextUsage 算好传进来，与圆环共用同一份口径；本组件不自己
 * 解析窗口，免得两处对「窗口多大」有不同答案。
 */

import { useCallback, useSyncExternalStore } from 'react';
import { Info, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { CSSProperties } from 'react';

import { cn } from '@/lib/utils';
import { CONTEXT_USAGE_NOTICE_THRESHOLD_PCT } from '@/lib/contextUsage';
import {
  acknowledgeContextUsageNotice,
  getAcknowledgedContextUsageNotices,
  isContextUsageNoticeAcknowledged,
  subscribeContextUsageNotice,
} from '@/state/contextUsageNotice';

export function ContextUsageNoticeBanner({
  sessionId,
  percentage,
  className,
  style,
}: {
  /** 当前任务；缺省(新建草稿等)不渲染。 */
  sessionId: string | null | undefined;
  /** 上下文占用百分比，由父级按圆环同一口径结算。 */
  percentage: number;
  className?: string;
  style?: CSSProperties;
}) {
  const { t } = useTranslation();
  const getSnapshot = useCallback(() => getAcknowledgedContextUsageNotices(), []);
  const acknowledged = useSyncExternalStore(
    subscribeContextUsageNotice,
    getSnapshot,
    getSnapshot,
  );

  if (!sessionId) return null;
  // 严格大于阈值，与圆环的颜色分级同款判定；刚好等于不提示。
  if (!(percentage > CONTEXT_USAGE_NOTICE_THRESHOLD_PCT)) return null;
  if (isContextUsageNoticeAcknowledged(acknowledged, sessionId)) return null;

  return (
    <div
      data-testid="context-usage-notice-banner"
      className={cn(
        'mx-auto flex select-none items-center gap-2 rounded-md px-3 py-2',
        'border border-[var(--border-default)] bg-[var(--surface-elevated)]',
        className,
      )}
      style={style}
    >
      <Info size={14} className="shrink-0 text-[var(--text-secondary)]" />
      <span className="flex-1 text-xs text-[var(--text-secondary)]">
        {t('chat.contextUsageNotice.text', { pct: Math.round(percentage) })}
      </span>
      <button
        type="button"
        onClick={() => acknowledgeContextUsageNotice(sessionId)}
        aria-label={t('chat.contextUsageNotice.dismissAria')}
        className="shrink-0 text-[var(--text-tertiary)] transition-opacity hover:opacity-70"
      >
        <X size={12} />
      </button>
    </div>
  );
}
