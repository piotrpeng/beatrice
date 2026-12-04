import { useState, type ReactNode } from 'react';
import { ArrowLeft, ArrowUpRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { AwbPersonalQuotaWindow } from '@/hooks/useAwbPersonalQuota';
import { computeQuotaPace } from '@/lib/quotaPace';
import { formatCompactTokens } from '@/lib/usageFormat';
import { effectiveQuotaSeverity } from '@/components/status/QuotaBar';
import {
  formatPaceLine, formatQuotaResetAt, roundRemainingQuotaPercent, type UsageCardAccount,
} from '@/components/status/usageCardModel';

interface TrayQuotaDetailProps {
  label: string;
  icon: ReactNode;
  account: UsageCardAccount;
  personal?: AwbPersonalQuotaWindow | null;
  back: () => void;
  openUsage: () => void;
}

export function TrayQuotaDetail({ label, icon, account, personal, back, openUsage }: TrayQuotaDetailProps) {
  const { t, i18n } = useTranslation();
  const { windows, planLabel, updatedAt } = account;
  const [selected, setSelected] = useState(() =>
    windows.find(entry => entry.paceWindowMinutes === 10_080)?.key ?? windows[0]?.key,
  );
  const entry = windows.find(item => item.key === selected) ?? windows[0];
  const now = Date.now();
  const reset = formatQuotaResetAt(entry?.window.resetsAt, now, i18n.resolvedLanguage);
  const updated = formatQuotaResetAt(updatedAt == null ? null : updatedAt / 1000, now, i18n.resolvedLanguage);
  const remaining = entry ? roundRemainingQuotaPercent(100 - entry.window.utilization) : 0;
  const pace = entry?.paceWindowMinutes && updatedAt && (entry.window.resetsAt ?? 0) * 1000 > now ? computeQuotaPace({
    utilization: entry.window.utilization, resetsAt: entry.window.resetsAt,
    windowMinutes: entry.paceWindowMinutes, nowMs: updatedAt,
  }) : null;
  const personalSource = personal !== undefined;
  const tokenBalance = personal ? formatCompactTokens(Math.max(0, personal.limit - personal.used)) : null;
  const missing = t('trayPanel.detailUnavailable');
  const severity = entry ? effectiveQuotaSeverity(entry.window) : 'normal';
  const upstreamSeverity = entry?.window.severity;
  const limitReached = entry && (remaining === 0
    || (typeof upstreamSeverity === 'string' && upstreamSeverity.toLowerCase().split(/[^a-z]+/).includes('exceeded')));
  const status = limitReached
    ? t(entry?.announcements?.crit ?? 'quotaCard.limitRejected')
    : severity !== 'normal'
      ? t(entry?.announcements?.warn ?? 'quotaCard.limitWarning')
      : pace ? formatPaceLine(pace, t) : t('trayPanel.detailRemaining', { window: personalSource ? label : entry?.title });
  const facts: { title: string; value: string; sub?: string }[] = personalSource ? [
    { title: t('trayPanel.remainingTokens'), value: tokenBalance ?? missing },
    { title: t('trayPanel.tokenLimit'), value: personal ? formatCompactTokens(personal.limit) : missing },
    { title: t('trayPanel.tokensUsed'), value: personal ? formatCompactTokens(personal.used) : missing },
    { title: t('trayPanel.detailReset'), value: reset ?? missing },
  ] : [
    { title: t('trayPanel.detailReset'), value: reset ?? missing },
    { title: t('trayPanel.detailPace'), value: pace ? t('trayPanel.expectedUsage', { percent: Math.round(pace.expectedUsedPercent) }) : missing },
    { title: t('trayPanel.detailPlan'), value: planLabel ?? missing },
    { title: t('trayPanel.detailAccount'), value: t('trayPanel.sharedSource'), sub: updated ? t('trayPanel.updated', { time: updated }) : undefined },
  ];

  return <main className="kwork-tray-panel kwork-tray-detail-page" data-testid="windows-tray-panel">
    <header className="kwork-tray-header">
      <button type="button" className="kwork-tray-icon" aria-label={t('trayPanel.back')} onClick={back}><ArrowLeft size={17} /></button>
      <h1 className="kwork-tray-settings-title">{label}</h1>
    </header>
    <div className="kwork-tray-detail-scroll">
      <div className="kwork-tray-detail-identity">
        {icon}
        <strong>{label}</strong>
        {planLabel && <small>{planLabel}</small>}
      </div>
      {entry && <>
        <div className="kwork-tray-detail-ring" data-severity={severity} role="meter"
          aria-label={t('trayPanel.detailRemaining', { window: entry.title })}
          aria-valuemin={0} aria-valuemax={100} aria-valuenow={remaining} aria-valuetext={tokenBalance ? `${tokenBalance} Token` : undefined}>
          <svg viewBox="0 0 180 180" aria-hidden="true">
            <circle cx="90" cy="90" r="84" />
            <circle cx="90" cy="90" r="84" pathLength="100" strokeDasharray={`${remaining} 100`} transform="rotate(-90 90 90)" />
          </svg>
          <div>
            <strong>{tokenBalance ?? remaining}<small>{personalSource ? ' Token' : '%'}</small></strong>
            <small>{personalSource ? t('trayPanel.remainingTokens') : t('trayPanel.detailRemaining', { window: entry.title })}</small>
          </div>
        </div>
        {windows.length > 1 && <nav className="kwork-tray-detail-windows" aria-label={t('trayPanel.detailWindows')}>
          {windows.map(item => (
            <button key={item.key} type="button" aria-pressed={item.key === entry.key} onClick={() => setSelected(item.key)}>
              {item.title}
            </button>
          ))}
        </nav>}
        <div className="kwork-tray-detail-status">
          <strong>{status}</strong>
          {reset && <small>{t('trayPanel.resetAt', { time: reset })}</small>}
        </div>
      </>}
      {!entry && <p className="kwork-tray-empty">{t('trayPanel.noQuota')}</p>}
      <dl className="kwork-tray-detail-facts">
        {facts.map(({ title, value, sub }) => <div key={title}>
          <dt>{title}</dt><dd>{value}</dd>{sub && <small>{sub}</small>}
        </div>)}
      </dl>
    </div>
    <footer className="kwork-tray-detail-footer">
      <button type="button" className="kwork-tray-open" onClick={openUsage}>{t('trayPanel.expand')}<ArrowUpRight size={14} /></button>
    </footer>
  </main>;
}
