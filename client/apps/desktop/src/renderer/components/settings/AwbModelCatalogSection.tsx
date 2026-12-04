/**
 * AwbModelCatalogSection — 设置页「模型供应商」tab 的 AWB 产品模式视图。
 *
 * AWB 下模型全部由 Kwork Server 下发（合成 ProviderView，remoteHostId='awb'），
 * 本机供应商配置（OAuth / API key / 自定义供应商）对 AWB 会话没有作用，原版
 * ProvidersSection 整块在 AWB 下无意义。本组件按引擎（Claude / Codex）各拉一份
 * Server 的 agent_capabilities，用分段切换只读展示对应引擎的模型目录。
 */

import { SettingsPageHeader } from './SettingsPageHeader';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { RefreshCcw } from 'lucide-react';

import { SegmentedControl } from '@/components/ui/segmented-control';
import { Spinner } from '@/components/ui/spinner';
import { useAwbRemoteCatalog, type UseAwbRemoteCatalogResult } from '@/hooks/useAwbRemoteCatalog';
import type { AwbCatalogAgent } from '../../../shared/awbRemoteCatalog';

const ENGINES: ReadonlyArray<{ id: AwbCatalogAgent; label: string; officialSource: string }> = [
  { id: 'claude-code', label: 'Claude', officialSource: 'Anthropic' },
  { id: 'codex', label: 'Codex', officialSource: 'ChatGPT' },
];

function formatContextWindow(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : Number(m.toFixed(1))}M`;
  }
  if (tokens >= 1000) {
    const k = tokens / 1000;
    return `${Number.isInteger(k) ? k : Number(k.toFixed(0))}K`;
  }
  return String(tokens);
}

/** 上下文短条的填充宽度：相对当前引擎里上下文最大的模型，留一点底让小窗口也看得见。 */
export function contextBarWidth(tokens: number, max: number): string {
  if (max <= 0 || tokens <= 0) return '0%';
  return `${Math.max(8, Math.round((tokens / max) * 100))}%`;
}

/** 模型从谁那来：网关模式是 Kwork，官方订阅按引擎是 Anthropic / ChatGPT；认不出返回 null。 */
export function catalogSourceLabel(
  source: string | null,
  authMode: string | null,
  officialSource: string,
): string | null {
  const s = (source ?? '').toLowerCase();
  if (authMode === 'gateway' || s.startsWith('gateway')) return 'Kwork';
  if (authMode || /^(anthropic|chatgpt|subscription|static)/.test(s)) return officialSource;
  return null;
}

type CatalogHealth = 'loading' | 'ok' | 'stale' | 'empty' | 'unavailable';

export function catalogHealth(
  catalog: Pick<UseAwbRemoteCatalogResult, 'loading' | 'source' | 'capabilities'>,
): CatalogHealth {
  const count = catalog.capabilities?.availableModels.length ?? 0;
  if (count === 0) {
    if (catalog.loading) return 'loading';
    // 读不到时 hook 给的兜底目录来源是 'unavailable';读到了但 Server 没配模型是 empty。
    return (catalog.source ?? '').toLowerCase() === 'unavailable' ? 'unavailable' : 'empty';
  }
  const s = (catalog.source ?? '').toLowerCase();
  // -stale：拿上一次缓存顶上；static：订阅官方目录拉不到，回落内置列表。
  return s.endsWith('-stale') || s.startsWith('static') ? 'stale' : 'ok';
}

const HEALTH_DOT: Record<'stale' | 'unavailable', string> = {
  stale: 'var(--remote-status-progress)',
  unavailable: 'var(--remote-status-disconnected)',
};

export function AwbModelCatalogSection() {
  const { t } = useTranslation();
  const catalogs: Record<AwbCatalogAgent, UseAwbRemoteCatalogResult> = {
    'claude-code': useAwbRemoteCatalog('awb', 'claude-code'),
    codex: useAwbRemoteCatalog('awb', 'codex'),
  };
  const [engineId, setEngineId] = useState<AwbCatalogAgent>('claude-code');
  const engine = ENGINES.find((e) => e.id === engineId) ?? ENGINES[0];
  const catalog = catalogs[engine.id];
  const models = catalog.capabilities?.availableModels ?? [];
  const effortNames = new Map(
    (catalog.capabilities?.effortLevels ?? []).map((e) => [e.id, e.displayName]),
  );
  const maxContext = Math.max(0, ...models.map((m) => m.contextWindow));
  const health = catalogHealth(catalog);
  const sourceLabel = catalogSourceLabel(catalog.source, catalog.authMode, engine.officialSource);

  return (
    <div className="flex flex-col gap-[14px]">
      <SettingsPageHeader id="settings-search-awb-model-catalog" title={t('settings.awb.catalog.title')} />
      {/* 来源与引擎切换单独一行：放在标题行里会比标题高，贴着滚动区顶部时上沿被裁掉。 */}
      <div className="flex items-center justify-between gap-3">
        <span className="min-w-0 truncate text-12 text-[var(--settings-section-sublabel)]">
          {sourceLabel && health !== 'unavailable' ? (
            <>
              {t('settings.awb.catalog.source')}:{' '}
              <span className="font-medium text-[var(--settings-section-title)]">{sourceLabel}</span>
            </>
          ) : null}
        </span>
        <SegmentedControl
          role="tablist"
          aria-label={t('settings.awb.catalog.engineLabel')}
          value={engine.id}
          onValueChange={setEngineId}
          options={ENGINES.map((e) => {
            const count = catalogs[e.id].capabilities?.availableModels.length ?? 0;
            return {
              value: e.id,
              label: (
                <>
                  {e.label}
                  {count > 0 ? <span className="tabular-nums opacity-60">{count}</span> : null}
                </>
              ),
            };
          })}
        />
      </div>

      <div className="overflow-hidden rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)]">
        {/* 目录正常不提示；过期或读不到时说明情况，并给重新读取入口 */}
        {health === 'stale' || health === 'unavailable' ? (
          <div className="flex items-center gap-2 border-b border-[var(--settings-theme-card-border)] px-[18px] py-2.5 text-12 text-[var(--settings-section-sublabel)]">
            <span
              aria-hidden="true"
              className="size-1.5 shrink-0 rounded-full"
              style={{ backgroundColor: HEALTH_DOT[health] }}
            />
            <span className="min-w-0 flex-1 truncate">
              {health === 'stale'
                ? t('settings.awb.catalog.stale')
                : t('settings.awb.catalog.loadFailed')}
              {health === 'unavailable' && catalog.error ? (
                <span className="ml-2 opacity-70">{catalog.error}</span>
              ) : null}
            </span>
            <button
              type="button"
              onClick={() => catalog.refetch()}
              disabled={catalog.loading}
              className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full border border-[var(--settings-theme-card-border)] px-3 text-11 font-medium text-[var(--settings-section-sublabel)] transition-colors hover:bg-[var(--surface-hover-soft)] disabled:opacity-50"
            >
              <RefreshCcw size={12} />
              {t('settings.remote.detail.button.refresh')}
            </button>
          </div>
        ) : null}

        {health === 'loading' ? (
          <div className="flex items-center gap-2 px-[18px] py-5 text-13 text-[var(--settings-section-sublabel)]">
            <Spinner size={16} />
            {t('settings.awb.catalog.loading')}
          </div>
        ) : models.length === 0 ? (
          <div className="px-[18px] py-5 text-13 text-[var(--settings-section-sublabel)]">
            {t('settings.awb.catalog.empty')}
          </div>
        ) : (
          <table className="w-full border-collapse text-13">
            <thead>
              <tr className="border-b border-[var(--settings-theme-card-border)] text-11 text-[var(--settings-section-sublabel)]">
                <th className="px-[18px] py-2.5 text-left font-normal">
                  {t('settings.awb.catalog.modelColumn')}
                </th>
                <th className="px-3 py-2.5 text-left font-normal">
                  {t('settings.awb.catalog.contextColumn')}
                </th>
                <th className="px-[18px] py-2.5 text-left font-normal">
                  {t('settings.awb.catalog.effortColumn')}
                </th>
              </tr>
            </thead>
            <tbody>
              {models.map((m) => (
                <tr
                  key={m.id}
                  className="border-b border-[var(--settings-theme-card-border)] last:border-b-0"
                >
                  <td className="px-[18px] py-2.5">
                    <div className="truncate font-medium text-[var(--settings-section-title)]">
                      {m.displayName}
                    </div>
                  </td>
                  <td className="px-3 py-2.5">
                    <div className="flex items-center gap-2">
                      <span
                        aria-hidden="true"
                        className="h-1 w-12 shrink-0 overflow-hidden rounded-full bg-[var(--surface-chip)]"
                      >
                        <span
                          className="block h-full rounded-full bg-[var(--settings-section-sublabel)]"
                          style={{ width: contextBarWidth(m.contextWindow, maxContext) }}
                        />
                      </span>
                      <span className="tabular-nums text-12 text-[var(--settings-section-sublabel)]">
                        {formatContextWindow(m.contextWindow)}
                      </span>
                    </div>
                  </td>
                  <td className="px-[18px] py-2.5">
                    <div className="flex flex-wrap gap-1">
                      {m.efforts.map((e) => (
                        <span
                          key={e}
                          className="rounded-full bg-[var(--surface-chip)] px-2 py-px text-11 text-[var(--settings-section-sublabel)]"
                        >
                          {t(`effortLevels.${e}`, { defaultValue: effortNames.get(e) ?? e })}
                        </span>
                      ))}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
