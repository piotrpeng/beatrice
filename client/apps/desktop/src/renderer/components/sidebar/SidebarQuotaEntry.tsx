/**
 * SidebarQuotaEntry — 侧栏底部的全局额度入口(Solo / Team 共用 Shell)。
 *
 * 会话底栏的 TodaySpendChip 只在会话里出现;账号额度本身与会话无关,这里在任何页面都能看:
 *   - 行上常驻两个数:5 小时只看我的额度(没设个人额度时取两个引擎 5 小时窗口里剩余最少的),
 *     周限取两个引擎里剩余最少的。
 *   - 点开 / 悬停弹出 QuotaHoverCard:「我的额度」单独一段(两个引擎共用一份每人 5 小时预算),
 *     下面 Claude、Codex 各一段,只画真的有窗口的那些 —— 引擎走网关、没开过额度档或者
 *     暂时取不到余量时整段不出现,不留「没有订阅余量」这类空壳;一段都没有时连入口也不出现。
 * 个人额度与会话底栏共用节点账本。Claude 订阅走 useAwbClaudeSubscriptionUsage 的共享 store(节点代查,
 * 3 分钟共享轮询);Codex 订阅余量读 useAccountUsage 的账号快照,挂载 / 打开时请 main 经
 * 节点 RPC `codex_subscription_usage` 补一次。本任务已用 / 最近一轮仍只在任务底栏。
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import { Gauge } from 'lucide-react';

import { cn } from '@/lib/utils';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import {
  STATUS_CARD_HOVER_CLOSE_GRACE_MS,
  STATUS_CARD_HOVER_OPEN_DELAY_MS,
} from '@/lib/statusBarCards';
import { useAwbClaudeSubscriptionUsage } from '@/hooks/useAwbClaudeSubscriptionUsage';
import { useAwbPersonalQuota } from '@/hooks/useAwbPersonalQuota';
import { requestCodexAccountRefresh, useAccountUsage } from '@/hooks/useAccountUsage';
import { useAwbRemoteCatalog } from '@/hooks/useAwbRemoteCatalog';
import { QuotaHoverCard } from '@/components/status/QuotaHoverCard';
import { quotaSeverity } from '@/components/status/QuotaBar';
import {
  buildClaudeUsageCard,
  buildCodexUsageCard,
  myQuotaWindow,
  roundRemainingQuotaPercent,
  type UsageCardAccount,
} from '@/components/status/usageCardModel';

const SEVERITY_TEXT = {
  normal: 'text-[var(--sidebar-nav-text)]',
  warn: 'text-[var(--quota-bar-warn)]',
  crit: 'text-[var(--quota-bar-crit)]',
} as const;

/** 一组窗口里用得最多的那个(剩余最少);没有窗口返回 null。 */
function maxUtilization(
  accounts: ReadonlyArray<UsageCardAccount>,
  pick: (key: string, title: string) => boolean,
): number | null {
  let max: number | null = null;
  for (const { windows } of accounts)
    for (const { key, title, window } of windows)
      if (pick(key, title)) max = Math.max(max ?? 0, window.utilization);
  return max;
}

/**
 * 没有窗口的段整段不画:引擎没订阅、没开过额度档、或者当下取不到余量,都不留空壳。
 * 判据只看投影出来的窗口 —— 卡片标题和 emptyText 不参与,免得又长出提示语。
 */
function visibleAccount(card: UsageCardAccount | null): UsageCardAccount | null {
  return card && card.windows.length > 0 ? card : null;
}

export function SidebarQuotaEntry({ inFooter = false }: { inFooter?: boolean } = {}): React.JSX.Element | null {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? i18n.language;
  const [open, setOpen] = React.useState(false);
  const hoverTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  const claude = useAwbClaudeSubscriptionUsage(true);
  const personalQuota = useAwbPersonalQuota(true);
  const codexCatalog = useAwbRemoteCatalog('awb', 'codex');
  const codexSubscription = codexCatalog.authMode === 'claude_subscription';
  const codexUsage = useAccountUsage(undefined, codexSubscription ? 'codex' : undefined);

  // 挂载时补一次给行上的数,打开卡片时再补一次;会话里的实时额度另由 daemon 每轮推送。
  const codexRefreshed = React.useRef(false);
  React.useEffect(() => {
    if (!codexSubscription || (codexRefreshed.current && !open)) return;
    codexRefreshed.current = true;
    requestCodexAccountRefresh();
  }, [codexSubscription, open]);
  React.useEffect(() => () => {
    if (hoverTimer.current) clearTimeout(hoverTimer.current);
  }, []);

  const nowMs = Date.now();
  const sharedNote = t('quotaCard.sharedNodeNote');
  const mine = myQuotaWindow(personalQuota, t);
  const mineAccount: UsageCardAccount | null = mine
    ? { title: t('sidebarQuota.title'), windows: [mine] }
    : null;
  const claudeSnapshot = claude.snapshot;
  const claudeAccount = visibleAccount(
    claudeSnapshot ? buildClaudeUsageCard(claudeSnapshot, t, sharedNote) : null,
  );
  const codexAccount = codexSubscription
    ? visibleAccount({
        ...buildCodexUsageCard(
          // credits 是平台账号的加购点数,用户充不了也用不上,与会话卡片一样不展示。
          codexUsage ? { ...codexUsage, credits: undefined } : null,
          null,
          t,
          nowMs,
          locale,
        ),
        title: 'Codex',
        note: sharedNote,
      })
    : null;
  // 一段都没有时整行入口也不画:点开只会是一张空卡。
  const [primary, ...extras] = [mineAccount, claudeAccount, codexAccount].filter(
    (account): account is UsageCardAccount => account !== null,
  );
  if (!primary) return null;
  const accounts = [primary, ...extras];

  const fiveHourLabel = t('quotaCard.fiveHourLabel');
  const weeklyLabel = t('quotaCard.weeklyLabel');
  // 节点共用的订阅窗口不代表本人还能用多少,有个人额度时 5 小时只看它。
  const fiveHourUsed = mine
    ? mine.window.utilization
    : maxUtilization(accounts, (_key, title) => title === fiveHourLabel);
  const weeklyUsed = maxUtilization(accounts, (_key, title) => title === weeklyLabel);
  const summary = (
    [
      ['sidebarQuota.fiveHour', fiveHourUsed],
      ['sidebarQuota.weekly', weeklyUsed],
    ] as const
  ).flatMap(([key, used]) =>
    used === null
      ? []
      : [
          <span key={key} className={SEVERITY_TEXT[quotaSeverity(used)]}>
            {t(key, { percent: roundRemainingQuotaPercent(100 - used) })}
          </span>,
        ],
  );

  const hoverTo = (next: boolean) => {
    if (hoverTimer.current) clearTimeout(hoverTimer.current);
    hoverTimer.current = setTimeout(
      () => setOpen(next),
      next ? STATUS_CARD_HOVER_OPEN_DELAY_MS : STATUS_CARD_HOVER_CLOSE_GRACE_MS,
    );
  };

  return (
    <div className={inFooter ? "min-w-0" : "shrink-0 px-3 pb-1"}>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            data-testid="sidebar-quota-entry"
            aria-label={t('sidebarQuota.entryLabel')}
            onMouseEnter={() => hoverTo(true)}
            onMouseLeave={() => hoverTo(false)}
            className={cn(
              'flex w-full items-center text-[var(--sidebar-nav-text)] transition-colors hover:bg-sidebar-item-hover',
              inFooter ? 'h-6 gap-1.5 rounded-md px-2 text-xs' : 'h-8 gap-2.5 rounded-full px-3 text-sm font-normal',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
            )}
          >
            <Gauge className="h-4 w-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
            <span className="shrink-0">{t('sidebarQuota.label')}</span>
            <span className="ml-auto flex min-w-0 items-center gap-1.5 truncate text-xs tabular-nums">
              {summary.flatMap((node, index) =>
                index === 0 ? [node] : [<span key={`sep-${index}`} aria-hidden="true">·</span>, node],
              )}
            </span>
          </button>
        </PopoverTrigger>
        <PopoverContent
          side={inFooter ? "top" : "right"}
          align={inFooter ? "start" : "end"}
          sideOffset={8}
          collisionPadding={8}
          // 悬停打开不抢焦点;键盘用户仍可 Tab 进卡片。
          onOpenAutoFocus={(event) => event.preventDefault()}
          className="w-auto border-0 bg-transparent p-0 shadow-none"
          onMouseEnter={() => hoverTo(true)}
          onMouseLeave={() => hoverTo(false)}
        >
          <QuotaHoverCard
            account={primary}
            extraAccounts={extras}
            nowMs={nowMs}
          />
        </PopoverContent>
      </Popover>
    </div>
  );
}
