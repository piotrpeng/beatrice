/**
 * UsageTaskTable — 「最耗 token 的任务」(设置 → 用量历史)。
 *
 * 排行由控制面按所选日期跨节点汇总，任务明细覆盖近 30 天。
 *
 * 任务标题是跳转到该任务的链接;整行是鼠标的放大命中区(键盘仍只落在链接上)。本机找不到
 * 对应会话的任务(别的电脑建的、本机已删)不可点击。
 *
 * 标题 / 模型 / 上下文取任务当前值;供应商是该任务最后一轮记账时的通道(Server 记的认证模式),
 * 记这一项之前的老用量为 null,留空。
 */
// Modified by the Kwork project.

import React from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate } from 'react-router-dom';

import { cn } from '@/lib/utils';
import { formatCompactTokens, formatModelShort } from '@/lib/usageFormat';
import { formatSidebarTime } from '@/features/cc-agent/lib/formatSidebarTime';
import { usageRankColor } from '@/components/new-chat/usagePalette';
import { resolveSessionRoute } from '@/lib/orcaSessionIdentity';
import { formatUsagePercent } from './formatUsagePercent';
const UNKNOWN_VALUE = '—';
/** payload 里能在本机打开的任务的设备键(见 useAwbUsageHistory)。 */
const LOCAL_TASK_DEVICE = 'local';

/**
 * 列宽口径: 右侧五列都是短的定长内容, 按各自内容取满宽; 任务名是自由文本, 只能吃剩下
 * 的空间。`w-full + max-w-0` 让任务列先塌到 0 再领走余量, 内层 truncate 才生效。
 */
const TH_CLASS =
  'whitespace-nowrap border-b border-[var(--border-default)] pb-2 pl-3 text-right text-12 font-medium text-[var(--text-secondary)]';
const TD_CLASS =
  'whitespace-nowrap border-b border-[var(--border-default)] py-2 pl-3 text-right text-13 tabular-nums';
const TASK_COL_CLASS = 'w-full max-w-0 pl-0';

export interface UsageTaskRow {
  taskKey: string;
  deviceId: string;
  sessionId: string;
  title: string;
  model: string;
  provider: string | null;
  contextTokens: number;
  contextWindow: number;
  lastActiveAt: number;
  /** 所选范围内的 token。 */
  tokens: number;
}

export function UsageTaskTable({
  rows,
  rangeLabel,
}: {
  rows: UsageTaskRow[];
  rangeLabel: string;
}): React.JSX.Element {
  const { t } = useTranslation();
  const navigate = useNavigate();

  const openRow = (row: UsageTaskRow): void => {
    if (row.deviceId !== LOCAL_TASK_DEVICE) return;
    void resolveSessionRoute(row.sessionId, null).then((route) => navigate(route));
  };

  return (
    <table className="w-full border-collapse">
      <thead>
        <tr>
          <th className={cn(TH_CLASS, TASK_COL_CLASS, 'text-left')}>
            {t('usageHistory.tasks.col.task')}
          </th>
          <th className={TH_CLASS}>{t('usageHistory.tasks.col.model')}</th>
          <th className={TH_CLASS} title={t('usageHistory.tasks.providerTooltip')}>
            {t('usageHistory.tasks.col.provider')}
          </th>
          <th
            className={TH_CLASS}
            title={t('usageHistory.tasks.tokensTooltip', { range: rangeLabel })}
          >
            {t('usageHistory.tasks.col.tokens')}
          </th>
          <th className={TH_CLASS}>{t('usageHistory.tasks.col.context')}</th>
          <th className={TH_CLASS}>{t('usageHistory.tasks.col.lastActive')}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row, index) => {
          const openable = row.deviceId === LOCAL_TASK_DEVICE;
          const contextRatio = row.contextWindow > 0 ? row.contextTokens / row.contextWindow : null;
          const title = row.title || t('usageHistory.historicalSession');
          return (
            <tr
              key={row.taskKey}
              data-task-key={row.taskKey}
              className={cn(
                openable && 'cursor-pointer transition-colors hover:bg-[var(--surface-hover)]',
              )}
              // 整行只是鼠标的放大命中区;键盘与读屏仍落在标题链接上。
              onClick={openable ? () => openRow(row) : undefined}
            >
              <td className={cn(TD_CLASS, TASK_COL_CLASS, 'text-left')}>
                <span className="flex min-w-0 items-center gap-2">
                  <span
                    className="size-2 shrink-0 rounded-[2px]"
                    style={{ backgroundColor: usageRankColor(index) }}
                  />
                  <span className="flex min-w-0 flex-col">
                    {openable ? (
                      <Link
                        to={`/cc-agent/${row.sessionId}`}
                        onClick={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          openRow(row);
                        }}
                        className="truncate rounded-[4px] font-medium text-[var(--text-primary)] underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                        title={title}
                      >
                        {title}
                      </Link>
                    ) : (
                      <span className="truncate font-medium" title={title}>
                        {title}
                      </span>
                    )}
                  </span>
                </span>
              </td>
              <td className={cn(TD_CLASS, 'text-[var(--text-tertiary)]')}>
                {row.model ? formatModelShort(row.model) : UNKNOWN_VALUE}
              </td>
              <td className={cn(TD_CLASS, 'text-[var(--text-tertiary)]')}>
                {row.provider ?? UNKNOWN_VALUE}
              </td>
              <td className={TD_CLASS}>{formatCompactTokens(row.tokens)}</td>
              <td className={cn(TD_CLASS, 'text-[var(--text-tertiary)]')}>
                {contextRatio === null ? UNKNOWN_VALUE : formatUsagePercent(contextRatio)}
              </td>
              <td className={cn(TD_CLASS, 'text-[var(--text-tertiary)]')}>
                {row.lastActiveAt > 0
                  ? formatSidebarTime(new Date(row.lastActiveAt).toISOString(), t) || UNKNOWN_VALUE
                  : UNKNOWN_VALUE}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
