import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowDown, ArrowLeft, ArrowUp, ArrowUpRight, ChevronRight, Gauge, RefreshCw, Settings } from 'lucide-react';
import { BRAND_NAME } from '@cindy/maker-shared/branding';
import { AnthropicMark } from '@/components/icons/AnthropicMark';
import { OpenAIMark } from '@/components/icons/OpenAIMark';
import { useBrandLogo } from '@/hooks/useBrandLogo';
import { Switch } from '@/components/ui/switch';
import { useAwbClaudeSubscriptionUsage } from '@/hooks/useAwbClaudeSubscriptionUsage';
import { retryAwbPersonalQuota, useAwbPersonalQuota } from '@/hooks/useAwbPersonalQuota';
import { requestCodexAccountRefresh, useAccountUsage } from '@/hooks/useAccountUsage';
import { useAwbRemoteCatalog } from '@/hooks/useAwbRemoteCatalog';
import { localDayKey, useAwbUsageHistory, useAwbUsageTaskRanking } from '@/hooks/useAwbUsageHistory';
import { formatCompactTokens } from '@/lib/usageFormat';
import { resolveSessionRoute } from '@/lib/orcaSessionIdentity';
import {
  buildClaudeUsageCard, buildCodexUsageCard, formatQuotaResetAt,
  myQuotaWindow, roundRemainingQuotaPercent, type UsageCardWindow,
} from '@/components/status/usageCardModel';
import { quotaSeverity } from '@/components/status/QuotaBar';
import { TrayQuotaDetail } from './TrayQuotaDetail';
import { useSoloTrayActivity, useTeamTrayActivity, type TrayActivityRow } from './trayActivity';

const TRAY_OPTIONS_KEY = 'kwork.windowsTray.options';
type UsageDays = 7 | 30;
const SOURCE_PREFERENCE_KEY = 'kwork.windowsTray.hiddenQuotaSources';
const QUOTA_SOURCES = ['mine', 'claude', 'codex'] as const;
type QuotaSource = typeof QUOTA_SOURCES[number];
const QUOTA_ICONS = { mine: Gauge, claude: AnthropicMark, codex: OpenAIMark };

function readTrayOptions() {
  try {
    const stored = JSON.parse(window.localStorage.getItem(TRAY_OPTIONS_KEY) ?? '{}') ?? {};
    const order: QuotaSource[] = Array.isArray(stored.order)
      ? [...new Set<QuotaSource>(stored.order.filter((source: QuotaSource) => QUOTA_SOURCES.includes(source)))]
      : [];
    return {
      order: [...order, ...QUOTA_SOURCES.filter(source => !order.includes(source))],
      privateTitles: stored.privateTitles === true,
      lowWarning: stored.lowWarning !== false,
      days: (stored.days === 7 ? 7 : 30) as UsageDays,
    };
  } catch {
    return { order: [...QUOTA_SOURCES], privateTitles: false, lowWarning: true, days: 30 as UsageDays };
  }
}

function readHiddenSources(): QuotaSource[] {
  try {
    const saved: unknown = JSON.parse(window.localStorage.getItem(SOURCE_PREFERENCE_KEY) ?? '[]');
    return Array.isArray(saved) ? QUOTA_SOURCES.filter(source => saved.includes(source)) : [];
  } catch {
    return [];
  }
}

type Tab = 'unread' | 'running' | 'today';
type Open = (path?: string) => void;

function QuotaColumn({ entry, label, icon: Icon, onDetails }: {
  entry: UsageCardWindow; label: string; icon: typeof Gauge | typeof AnthropicMark | typeof OpenAIMark;
  onDetails: () => void;
}) {
  const { t, i18n } = useTranslation();
  const remaining = roundRemainingQuotaPercent(100 - entry.window.utilization);
  const reset = formatQuotaResetAt(entry.window.resetsAt, Date.now(), i18n.resolvedLanguage);
  return (
    <button type="button" className="kwork-tray-quota" aria-label={t('trayPanel.openDetails', { source: label })} onClick={onDetails}>
      <div className="kwork-tray-percent">{remaining}<small>%</small></div>
      <div className="kwork-tray-gauge" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={remaining}>
        <span data-severity={quotaSeverity(entry.window.utilization)} style={{ height: `${remaining}%` }} />
      </div>
      <Icon size={14} />
      <strong>{label}</strong>
      <span title={entry.title}>{entry.title}</span>
      {reset && <span>{t('trayPanel.resetAt', { time: reset })}</span>}
    </button>
  );
}

function Trend({ data }: { data: readonly number[] }) {
  if (data.length < 2) return null;
  const max = Math.max(1, ...data);
  const path = data.map((value, index) => `${index * 112 / (data.length - 1)},${25 - 23 * value / max}`).join(' ');
  return <svg aria-hidden="true" width="112" height="26" viewBox="0 0 112 26">
    <polyline points={path} fill="none" stroke="currentColor" strokeWidth="1.4" />
  </svg>;
}

function TrayRows({ rows, loading, failed, empty, privateTitles }: {
  rows: readonly TrayActivityRow[]; loading: boolean; failed: boolean; empty: string; privateTitles: boolean;
}) {
  const { t } = useTranslation();
  if (rows.length) return rows.map(({ id, title, trailing, open }) => (
    <button type="button" className="kwork-tray-row" key={id} onClick={open} title={privateTitles ? undefined : title}>
      <span>{privateTitles ? t('trayPanel.hiddenTitle') : title}</span>{trailing && <small>{trailing}</small>}<ChevronRight size={14} />
    </button>
  ));
  return <p className="kwork-tray-empty" role="status">{failed ? t('trayPanel.unavailable') : loading ? t('trayPanel.loading') : empty}</p>;
}

export function TrayPanelFooter({ open, onSettings }: { open: Open; onSettings?: () => void }) {
  const { t } = useTranslation();
  return <footer className="kwork-tray-footer">
    <button type="button" className="kwork-tray-open" onClick={() => open()}>{t('trayPanel.open', { brand: BRAND_NAME })}<ArrowUpRight size={14} /></button>
    {onSettings && <button type="button" className="kwork-tray-icon" aria-label={t('trayPanel.settings')} title={t('trayPanel.settings')} onClick={onSettings}><Settings size={17} /></button>}
  </footer>;
}

type Activity = ReturnType<typeof useSoloTrayActivity>;

function TrayPanelView({ activity, open }: { activity: Activity; open: Open }) {
  const { t, i18n } = useTranslation();
  const [tab, setTab] = useState<Tab>('unread');
  const logo = useBrandLogo();
  const [page, setPage] = useState<'overview' | 'settings' | QuotaSource>('overview');
  const [options, setOptions] = useState(readTrayOptions);
  const saveOptions = (next: typeof options) => {
    setOptions(next);
    window.localStorage.setItem(TRAY_OPTIONS_KEY, JSON.stringify(next));
  };
  const moveSource = (index: number, offset: -1 | 1) => {
    const order = [...options.order];
    const [source] = order.splice(index, 1);
    order.splice(index + offset, 0, source);
    saveOptions({ ...options, order });
  };
  const [hiddenSources, setHiddenSources] = useState(readHiddenSources);
  const labels = { mine: t('trayPanel.mine'), claude: 'Claude Code', codex: 'Codex' };
  const personalSnapshot = useAwbPersonalQuota(true);
  const personalQuota = myQuotaWindow(personalSnapshot, t);

  const claude = useAwbClaudeSubscriptionUsage(true);
  const codexEnabled = useAwbRemoteCatalog('awb', 'codex').authMode === 'claude_subscription';
  const codex = useAccountUsage(undefined, codexEnabled ? 'codex' : undefined);
  const usage = useAwbUsageHistory(options.days);
  const now = new Date();
  const todayKey = localDayKey(now);
  const ranking = useAwbUsageTaskRanking(tab === 'today' ? todayKey : undefined, tab === 'today' ? todayKey : undefined);

  useEffect(() => { if (codexEnabled) requestCodexAccountRefresh(); }, [codexEnabled]);

  const claudeAccount = buildClaudeUsageCard(claude.snapshot, t);
  const codexAccount = buildCodexUsageCard(codexEnabled ? codex : null, null, t, now.getTime(), i18n.resolvedLanguage);
  const accounts = { mine: { windows: personalQuota ? [personalQuota] : [] }, claude: claudeAccount, codex: codexAccount };
  const codexWindows = codexAccount.windows;
  const codexWindow = codexWindows.find(entry => entry.title === t('quotaCard.fiveHourLabel')) ?? codexWindows[0];
  const primary = { mine: personalQuota, claude: claudeAccount.windows[0], codex: codexWindow };
  const visible = options.order.flatMap(source => {
    const entry = primary[source];
    return entry && !hiddenSources.includes(source) ? [{ source, entry }] : [];
  });
  const lowQuota = options.lowWarning && visible.some(({ source }) =>
    accounts[source].windows.some(entry => quotaSeverity(entry.window.utilization) === 'crit'));
  const history = usage.history;
  const refreshedAt = history?.generatedAt;
  const updated = refreshedAt
    ? new Intl.DateTimeFormat(i18n.resolvedLanguage, { hour: '2-digit', minute: '2-digit' }).format(refreshedAt)
    : null;
  const today = history?.totals.todayTokens;
  const recordedDays = new Map(history?.days.map(day => [day.day, day.tokens]));
  const trend = history && Array.from({ length: options.days }, (_, index) => {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() - options.days + 1 + index);
    return recordedDays.get(localDayKey(day)) ?? 0;
  });
  const refresh = () => {
    retryAwbPersonalQuota();
    claude.refresh(true);
    if (codexEnabled) requestCodexAccountRefresh();
    usage.retry();
    if (tab === 'today') ranking.retry();
    activity.refresh();
  };

  if (page !== 'overview' && page !== 'settings') {
    const Icon = QUOTA_ICONS[page];
    return <TrayQuotaDetail label={labels[page]} icon={<Icon size={26} />} account={accounts[page]}
      personal={page === 'mine' ? personalSnapshot : undefined}
      back={() => setPage('overview')} openUsage={() => open('/settings?tab=usage')} />;
  }

  if (page === 'settings') {
    const back = () => setPage('overview');
    return <main className="kwork-tray-panel" data-testid="windows-tray-panel">
      <header className="kwork-tray-header">
        <button type="button" className="kwork-tray-icon" aria-label={t('trayPanel.back')} onClick={back}>
          <ArrowLeft size={17} />
        </button>
        <h1 className="kwork-tray-settings-title">
          {t('trayPanel.traySettings')}
        </h1>
        <button type="button" className="kwork-tray-open kwork-tray-done" onClick={back}>{t('trayPanel.done')}</button>
      </header>
        <section aria-labelledby="tray-quota-sources">
          <div className="kwork-tray-section-label">
            <h2 id="tray-quota-sources">{t('trayPanel.sources')}</h2>
            <small>{t('trayPanel.sourceCount', { count: QUOTA_SOURCES.length - hiddenSources.length, total: QUOTA_SOURCES.length })}</small>
          </div>
          <div className="kwork-tray-source-list">
            {options.order.map((source, index) => {
              const Icon = QUOTA_ICONS[source];
              return <div className="kwork-tray-source" key={source}>
                <label className="kwork-tray-source-label">
                  <Icon size={15} />
                  <span>
                    <strong>{labels[source]}</strong>
                    <small>{t(source === 'mine' ? 'trayPanel.personalSource' : 'trayPanel.sharedSource')}</small>
                  </span>
                  <Switch aria-label={labels[source]} checked={!hiddenSources.includes(source)} onCheckedChange={checked => {
                    const next = checked ? hiddenSources.filter(item => item !== source) : [...hiddenSources, source];
                    setHiddenSources(next);
                    window.localStorage.setItem(SOURCE_PREFERENCE_KEY, JSON.stringify(next));
                  }} />
                </label>
                <button type="button" className="kwork-tray-icon" aria-label={t('trayPanel.moveUp', { source: labels[source] })} disabled={index === 0} onClick={() => moveSource(index, -1)}><ArrowUp size={14} /></button>
                <button type="button" className="kwork-tray-icon" aria-label={t('trayPanel.moveDown', { source: labels[source] })} disabled={index === options.order.length - 1} onClick={() => moveSource(index, 1)}><ArrowDown size={14} /></button>
              </div>;
            })}
          </div>
        </section>
        <section aria-labelledby="tray-other-settings">
          <div className="kwork-tray-section-label"><h2 id="tray-other-settings">{t('trayPanel.other')}</h2></div>
          <div className="kwork-tray-source-list">
            <label className="kwork-tray-option">
              {t('trayPanel.lowWarning')}
              <Switch checked={options.lowWarning} onCheckedChange={lowWarning => saveOptions({ ...options, lowWarning })} />
            </label>
            <label className="kwork-tray-option">
              {t('trayPanel.privateTitles')}
              <Switch checked={options.privateTitles} onCheckedChange={privateTitles => saveOptions({ ...options, privateTitles })} />
            </label>
            <label className="kwork-tray-option">
              {t('trayPanel.period')}
              <select value={options.days} onChange={event => saveOptions({ ...options, days: event.target.value === '7' ? 7 : 30 })}>
                <option value={7}>{t('trayPanel.last7')}</option>
                <option value={30}>{t('trayPanel.last30')}</option>
              </select>
            </label>
          </div>
        </section>
    </main>;
  }

  return <main className="kwork-tray-panel" data-testid="windows-tray-panel">
    <header className="kwork-tray-header">
      <img className="kwork-tray-wordmark" src={logo} alt={BRAND_NAME} />
      <span>{usage.refreshing ? t('trayPanel.loading') : updated && t('trayPanel.updated', { time: updated })}</span>
      <button type="button" className="kwork-tray-icon" onClick={refresh} aria-label={t('trayPanel.refresh')} title={t('trayPanel.refresh')}>
        <RefreshCw size={15} />
      </button>
    </header>
    <section aria-label={t('trayPanel.quota')}>
      <h1>{t('trayPanel.quota')}</h1>
      <div className="kwork-tray-quotas">
        {visible.map(({ source, entry }) => <QuotaColumn key={source} entry={entry} label={labels[source]} icon={QUOTA_ICONS[source]} onDetails={() => setPage(source)} />)}
        {!visible.length && <p className="kwork-tray-empty">{t(hiddenSources.length === QUOTA_SOURCES.length ? 'trayPanel.sourcesHidden' : 'trayPanel.noQuota')}</p>}
      </div>
      {visible.some(({ source }) => source !== 'mine') && <p className="kwork-tray-shared">{t('trayPanel.shared')}</p>}
      {lowQuota && <p className="kwork-tray-low-warning" role="status">{t('trayPanel.lowWarningMessage')}</p>}
    </section>
    <nav aria-label={t('trayPanel.activity')} className="kwork-tray-tabs">
      {(['unread', 'running', 'today'] as const).map(key => (
        <button key={key} type="button" aria-pressed={tab === key} onClick={() => setTab(key)}>{t(`trayPanel.${key}`)}</button>
      ))}
    </nav>
    <section className="kwork-tray-list" aria-label={t(`trayPanel.${tab}`)}>
      {tab !== 'today'
        ? <TrayRows privateTitles={options.privateTitles} {...activity[tab]} empty={t(tab === 'unread' ? 'trayPanel.noUnread' : 'trayPanel.noRunning')} />
        : <>
          {today !== undefined && <strong className="kwork-tray-today">{formatCompactTokens(today)} <small>Token</small></strong>}
          <TrayRows
            privateTitles={options.privateTitles}
            loading={ranking.refreshing}
            failed={!!ranking.failed}
            empty={t('trayPanel.noToday')}
            rows={ranking.rows.map((task) => ({
              id: task.taskKey,
              title: task.title || t('trayPanel.untitled'),
              trailing: formatCompactTokens(task.tokens),
              open: () => {
                if (task.deviceId === 'local') void resolveSessionRoute(task.sessionId).then(open);
                else open('/settings?tab=usage');
              },
            }))}
          />
          {ranking.partial && <small>{t('trayPanel.partial')}</small>}
        </>}
    </section>
    <button className="kwork-tray-history" type="button" onClick={() => open('/settings?tab=usage')}>
      <span className="kwork-tray-history-label">{t(options.days === 7 ? 'trayPanel.last7' : 'trayPanel.last30')}</span>
      <span className="kwork-tray-history-expand">{t('trayPanel.expand')} <ArrowUpRight size={13} /></span>
      <strong>{history ? formatCompactTokens(history.totals.last30DaysTokens) : '—'} <small>Token</small></strong>
      {trend && <Trend data={trend} />}
      {usage.partial && <span className="kwork-tray-partial">{t(history ? 'trayPanel.partial' : 'trayPanel.unavailable')}</span>}
    </button>
    <TrayPanelFooter open={open} onSettings={() => setPage('settings')} />
  </main>;
}

function SoloTrayPanel({ open }: { open: Open }) {
  const activity = useSoloTrayActivity(open);
  return <TrayPanelView activity={activity} open={open} />;
}

function TeamTrayPanel({ spaceId, open }: { spaceId: string; open: Open }) {
  const activity = useTeamTrayActivity(spaceId, open);
  return <TrayPanelView activity={activity} open={open} />;
}

export function TrayPanel({ spaceId, open }: { spaceId: string | null; open: Open }) {
  return spaceId ? <TeamTrayPanel spaceId={spaceId} open={open} /> : <SoloTrayPanel open={open} />;
}
