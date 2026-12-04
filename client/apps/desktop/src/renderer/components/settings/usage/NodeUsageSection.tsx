import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ErrorNotice } from '@/components/ui/error-notice';
import { subscribeAwbUsageChanges } from '@/hooks/awbUsageEvents';
import { toUsageHistoryPayload } from '@/hooks/useAwbUsageHistory';
import { AWB_USAGE_HISTORY_DAYS } from '@/lib/awbUsageHistoryWindow';
import { NodeUsageTable } from './NodeUsageTable';
import { nodeUsageDay, nodeUsageRequest, type History, type Quotas } from './nodeUsageModel';
import { UsageHistoryCard, UsageHistoryView } from './UsageHistoryView';

export function NodeUsageSection({
  onDenied,
  scopeControl,
}: {
  onDenied: () => void;
  scopeControl?: React.ReactNode;
}) {
  const { t } = useTranslation();
  const today = nodeUsageDay();
  const [report, setReport] = useState<History | null>();
  const [quotas, setQuotas] = useState<Quotas | null>();
  const [historyLoading, setHistoryLoading] = useState(true);
  const [historyAttempt, setHistoryAttempt] = useState(0);
  const [quotaAttempt, setQuotaAttempt] = useState(0);
  const denied = useRef(onDenied);
  denied.current = onDenied;

  useEffect(() => subscribeAwbUsageChanges(['node_usage:changed'], () => {
    setHistoryAttempt(attempt => attempt + 1);
    setQuotaAttempt(attempt => attempt + 1);
  }), []);

  useEffect(() => {
    let live = true;
    setHistoryLoading(true);
    const start = new Date(`${today}T00:00:00Z`);
    start.setUTCDate(start.getUTCDate() - AWB_USAGE_HISTORY_DAYS + 1);
    void nodeUsageRequest<History>({
      view: 'history',
      start_date: start.toISOString().slice(0, 10),
      end_date: today,
    }).then(
      result => {
        if (live) setReport(result);
      },
      error => {
        if (!live) return;
        setReport(null);
        if (String(error).includes('node_usage_forbidden')) denied.current();
      },
    ).finally(() => {
      if (live) setHistoryLoading(false);
    });
    return () => { live = false; };
  }, [today, historyAttempt]);

  useEffect(() => {
    let live = true;
    void nodeUsageRequest<Quotas>({ view: 'quota' }).then(
      result => {
        if (live) setQuotas(result);
      },
      error => {
        if (!live) return;
        setQuotas(null);
        if (String(error).includes('node_usage_forbidden')) denied.current();
      },
    );
    return () => { live = false; };
  }, [quotaAttempt]);

  // Undefined means the first request is pending; null means it settled with an error.
  const initialLoading = report === undefined || quotas === undefined;
  const history = useMemo(() => report ? toUsageHistoryPayload(report, report.end_date) : null, [report]);
  return (
    <UsageHistoryView
      scopeControl={scopeControl}
      history={initialLoading ? null : history}
      refreshing={initialLoading || historyLoading}
      partial={false}
      retry={() => setHistoryAttempt(attempt => attempt + 1)}
      nodeMembers={range => !initialLoading ? (
        <UsageHistoryCard title={t('nodeUsage.byMember')}>
          {quotas === null && (
            <ErrorNotice
              role="status"
              message={t('nodeUsage.quotaFailed')}
              actions={<button type="button" onClick={() => setQuotaAttempt(attempt => attempt + 1)} className="text-13 underline">{t('nodeUsage.retry')}</button>}
            />
          )}
          {(report || quotas) && (
            <NodeUsageTable history={report} daily={history?.days ?? []} quotas={quotas} today={report?.end_date ?? today} range={range} />
          )}
        </UsageHistoryCard>
      ) : null}
    />
  );
}
