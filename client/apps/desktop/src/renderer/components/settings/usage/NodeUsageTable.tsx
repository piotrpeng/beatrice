import React from 'react';
import { useTranslation } from 'react-i18next';
import { Avatar } from '@/components/avatar/Avatar';
import { cn } from '@/lib/utils';
import { QuotaBar } from '@/components/status/QuotaBar';
import { formatQuotaResetAt } from '@/components/status/usageCardModel';
import type { UsageHistoryPayload } from '@/hooks/useUsageHistory';
import { formatUsagePercent } from './formatUsagePercent';
import { isUsageDayInRange, type UsageHistoryRange } from './usageHistoryStats';
import {
  quotaRemaining, quotaState, usageTokens, type History, type QuotaMember, type Quotas,
} from './nodeUsageModel';

import { FIRST_COL_CLASS, TD_CLASS, TH_CLASS } from './usageTableClasses';

function MemberQuota({ quota, reset }: { quota?: QuotaMember; reset: string | null }) {
  const { t } = useTranslation();
  const state = quota ? quotaState(quota) : 'unavailable';
  if (!quota || state === 'unavailable' || state === 'unlimited') {
    return <span className="text-12 text-[var(--text-secondary)]">{t(`nodeUsage.${state}`)}</span>;
  }
  const limit = quota.token_quota_limit!;
  const remaining = quotaRemaining(quota)!;
  const usedPercent = 100 - (remaining / limit) * 100;
  return (
    <div className="flex flex-col">
      <div className="flex items-center gap-2">
        <span className="flex-1">{usageTokens(remaining)} / {usageTokens(limit)}</span>
        <QuotaBar size="mini" usedPercent={usedPercent} showRemaining ariaLabel={t('nodeUsage.memberQuotaLabel', { name: quota.name })} />
        <span className="w-8 text-right text-12 text-[var(--text-secondary)]">{Math.round(100 - usedPercent)}%</span>
      </div>
      {reset && <span className="text-12 text-[var(--text-secondary)]">{t('nodeUsage.resetsAt', { time: reset })}</span>}
    </div>
  );
}

export function NodeUsageTable({
  history, daily, quotas, today, range,
}: {
  history: History | null;
  daily: UsageHistoryPayload['days'];
  quotas: Quotas | null;
  today: string;
  range: UsageHistoryRange;
}) {
  const { t, i18n } = useTranslation();
  const quotasById = new Map(quotas?.members.map(quota => [quota.user_id, quota]));
  const rows = new Map<string, { name: string; userId: string | null; tokens: number }>();
  for (const member of history?.members ?? []) {
    if (member.kind === 'ai') continue;
    const tokens = member.daily.reduce((sum, point) =>
      sum + (isUsageDayInRange(point.day, today, range) ? point.total_tokens ?? 0 : 0), 0);
    rows.set(member.account_key, { name: member.name, userId: member.user_id, tokens });
  }
  for (const quota of quotasById.values()) {
    const historical = rows.get(quota.user_id);
    rows.set(quota.user_id, { userId: quota.user_id, name: quota.name, tokens: historical?.tokens ?? 0 });
  }
  const total = daily.reduce((sum, point) =>
    sum + (isUsageDayInRange(point.day, today, range) ? point.tokens ?? 0 : 0), 0);
  const sorted = [...rows.entries()].sort(([, a], [, b]) =>
    b.tokens - a.tokens || a.name.localeCompare(b.name, i18n.language));
  const now = Date.now();
  const resets = new Set(quotas?.members.flatMap(quota =>
    quota.token_quota_resets_at != null ? [quota.token_quota_resets_at] : []));
  const commonResetAt = resets.size === 1 ? [...resets][0] : null;
  const commonReset = formatQuotaResetAt(commonResetAt, now, i18n.language);

  if (!sorted.length) {
    return <p className="py-3 text-13 text-[var(--text-secondary)]">{t('nodeUsage.empty')}</p>;
  }

  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse">
        <thead>
          <tr>
            <th scope="col" className={cn(TH_CLASS, FIRST_COL_CLASS, 'text-left')}>{t('nodeUsage.member')}</th>
            <th scope="col" className={TH_CLASS}>{t('nodeUsage.tokens')}</th>
            <th scope="col" className={TH_CLASS}>{t('nodeUsage.share')}</th>
            <th scope="col" className={cn(TH_CLASS, 'min-w-44 text-left')}>
              {t('nodeUsage.fiveHourQuota')}
              {commonReset && (
                <span className="ml-2 font-normal text-[var(--text-tertiary)]">
                  {t('nodeUsage.resetsAt', { time: commonReset })}
                </span>
              )}
            </th>
          </tr>
        </thead>
        <tbody>
          {sorted.map(([key, member]) => {
            const quota = member.userId ? quotasById.get(member.userId) : undefined;
            const reset = commonReset ? null : formatQuotaResetAt(quota?.token_quota_resets_at ?? null, now, i18n.language);
            const share = total ? member.tokens / total : 0;
            return (
              <tr key={key}>
                <td className={cn(TD_CLASS, FIRST_COL_CLASS, 'text-left')}>
                  <div className="flex min-w-0 items-center gap-2">
                    <Avatar kind="member" size="sm" name={member.name} avatar={member.userId ? history?.avatars[member.userId] : null} />
                    <span className="max-w-52 truncate" title={member.name}>{member.name}</span>
                  </div>
                </td>
                <td className={TD_CLASS}>{history ? usageTokens(member.tokens) : '—'}</td>
                <td className={cn(TD_CLASS, 'text-[var(--text-tertiary)]')}>
                  {history ? (share > 0 && share < 0.001 ? '<0.1%' : formatUsagePercent(share)) : '—'}
                </td>
                <td className={cn(TD_CLASS, 'text-left')}><MemberQuota quota={quota} reset={reset} /></td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
