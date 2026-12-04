/**
 * AWB 产品：Claude 原生插件的远程详情页。
 *
 * 数据来自 Server plugin_list 的 management catalog（plugins）与命令目录（commands），
 * 全部已随列表返回，这里只做展示 + 启用/停用/卸载入口。
 * 骨架复刻原版 Ghost/Market 详情页（PluginDetailTopBar + plugin-detail-frame）。
 */
import { Copy, RefreshCw, Trash2, Wrench, Radio } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { Switch } from '@/components/ui/switch';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { PluginDetailTopBar, usePluginDetailScrolled } from './PluginDetailTopBar';
import './plugin-motion.css';

export interface AwbDetailPlugin {
  name: string;
  description?: string;
  path?: string;
  manifest?: string;
  manifestSummary?: { tools?: string[]; hooks?: string[] };
  enabled?: boolean;
  install?: string;
  pluginId?: string;
  marketplace?: string;
  version?: string;
  sourceUrl?: string;
}

export interface AwbDetailPluginCommand {
  name: string;
  description?: string;
  path?: string;
  kind?: string;
  plugin?: string;
  runtimeCommandName?: string;
}

interface AwbClaudePluginDetailViewProps {
  plugin: AwbDetailPlugin;
  commands: AwbDetailPluginCommand[];
  busy: boolean;
  onBack: () => void;
  onToggleEnabled: (name: string, enabled: boolean, marketplace?: string) => Promise<void>;
  onUninstall: (name: string, marketplace?: string) => Promise<void>;
  /** 从 URL 导入的插件（带 sourceUrl）才显示「从来源更新」 */
  onRefreshFromSource?: (plugin: AwbDetailPlugin) => Promise<void>;
}

const DETAIL_SECTION_CLASS = 'mt-10';
const DETAIL_SECTION_HEADING_CLASS =
  'text-18 font-medium leading-[1.444] text-[var(--text-primary)]';
const DETAIL_SECTION_CONTENT_CLASS = 'mt-5 max-w-[760px]';
const DETAIL_SURFACE_CLASS =
  'border border-[color-mix(in_srgb,var(--border-default)_72%,transparent)] bg-[color-mix(in_srgb,var(--surface-elevated)_82%,var(--surface))]';

function DetailSectionHeader({ id, title }: { id: string; title: string }) {
  return (
    <div className="flex min-h-[26px] items-center justify-between gap-4">
      <h2 id={id} className={DETAIL_SECTION_HEADING_CLASS}>
        {title}
      </h2>
    </div>
  );
}

/** 复制到剪贴板：成功/失败文案由调用方给（要 t()，不能放在模块级）。 */
function copyText(text: string, onCopied: () => void, onFailed: () => void) {
  void navigator.clipboard.writeText(text).then(onCopied, onFailed);
}

export function AwbClaudePluginDetailView({
  plugin,
  commands,
  busy,
  onBack,
  onToggleEnabled,
  onUninstall,
  onRefreshFromSource,
}: AwbClaudePluginDetailViewProps) {
  const { t } = useTranslation();
  const { scrolled, onScroll } = usePluginDetailScrolled();
  const installLabel = (install: string | undefined): string => {
    if (install === 'ledger') return t('awbPlugin.installLedger');
    if (install === 'directory') return t('awbPlugin.installDirectory');
    return install ?? t('awbPlugin.installUnknown');
  };
  const enabled = plugin.enabled !== false;
  const initial = plugin.name.trim().charAt(0).toUpperCase() || '?';
  // "kwork-local" 是 Codex 插件走本地导入时的内部 marketplace 占位符
  // (fs.py _CODEX_PLUGIN_LOCAL_MARKETPLACE)，不是用户认得出来的来源名。
  const rawMarketplace = plugin.marketplace?.trim();
  const sourceLabel =
    rawMarketplace && rawMarketplace !== 'kwork-local' ? rawMarketplace : t('awbPlugin.sourceRemotePersonal');
  const tools = plugin.manifestSummary?.tools ?? [];
  const hooks = plugin.manifestSummary?.hooks ?? [];
  const hasDeclaredSurface = tools.length > 0 || hooks.length > 0;

  const facts: Array<{
    key: string;
    label: string;
    value: string;
    monospace?: boolean;
    fullWidth?: boolean;
    action?: ReactNode;
  }> = [
    ...(plugin.version
      ? [
          {
            key: 'version',
            label: t('awbPlugin.factVersion'),
            value: `v${plugin.version}`,
          },
        ]
      : []),
    {
      key: 'source',
      label: t('awbPlugin.factSource'),
      value: sourceLabel,
    },
    ...(plugin.sourceUrl
      ? [{ key: 'sourceUrl', label: t('awbPlugin.factSourceUrl'), value: plugin.sourceUrl, monospace: true, fullWidth: true }]
      : []),
    ...(plugin.pluginId && plugin.pluginId !== plugin.name
      ? [
          {
            key: 'identifier',
            label: t('awbPlugin.factPluginId'),
            value: plugin.pluginId,
            monospace: true,
          },
        ]
      : []),
    ...(plugin.path
      ? [
          {
            key: 'location',
            label: t('awbPlugin.factPath'),
            value: plugin.path,
            monospace: true,
            fullWidth: true,
            action: (
              <button
                type="button"
                onClick={() => copyText(
                  plugin.path ?? '',
                  () => toast.success(t('awbPlugin.copied', { label: t('awbPlugin.factPath') })),
                  () => toast.error(t('awbPlugin.copyFailed')),
                )}
                title={t('awbPlugin.copyPath')}
                aria-label={t('awbPlugin.copyPath')}
                className="grid size-7 shrink-0 place-items-center rounded-md text-[var(--text-tertiary)] transition-colors hover:bg-[var(--surface-hover-soft)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
              >
                <Copy size={14} aria-hidden="true" />
              </button>
            ),
          },
        ]
      : []),
  ];

  return (
    <main
      className="app-wallpaper-surface plugin-motion-root h-full min-h-0 w-full overflow-y-auto bg-[var(--surface)] [scrollbar-gutter:stable_both-edges]"
      onScroll={onScroll}
    >
      <PluginDetailTopBar label={t('awbPlugin.backToList')} onBack={onBack} scrolled={scrolled} />
      <article className="plugin-detail-frame mx-auto w-full max-w-[824px] px-8 pb-16 pt-5 max-[760px]:px-6">
        <header>
          <div className="plugin-detail-hero grid grid-cols-[64px_minmax(0,1fr)_auto] items-center gap-3">
            <div className="grid size-16 shrink-0 select-none place-items-center rounded-[16px] border border-[var(--border-default)] bg-[var(--surface-elevated)] text-20 font-semibold text-[var(--text-secondary)]">
              {initial}
            </div>
            <div className="min-w-0">
              <h1 className="truncate text-28 font-medium leading-[1.214] text-[var(--text-primary)]">
                {plugin.name}
              </h1>
              <div className="plugin-detail-metadata mt-2 flex min-w-0 flex-nowrap items-center gap-2 overflow-hidden whitespace-nowrap text-13 leading-5 text-[var(--text-tertiary)]">
                {plugin.version ? <span className="shrink-0">v{plugin.version}</span> : null}
                {plugin.version ? <span aria-hidden="true">·</span> : null}
                <span className="shrink-0">{sourceLabel}</span>
                {plugin.install ? (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="shrink-0">{installLabel(plugin.install)}</span>
                  </>
                ) : null}
              </div>
            </div>

            <div className="plugin-detail-actions flex shrink-0 flex-nowrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  if (!busy) void onToggleEnabled(plugin.name, !enabled, plugin.marketplace);
                }}
                disabled={busy}
                aria-pressed={enabled}
                aria-label={enabled
                  ? t('awbPlugin.disableAria', { name: plugin.name })
                  : t('awbPlugin.enableAria', { name: plugin.name })}
                className={cn(
                  'flex shrink-0 items-center gap-2 rounded-full py-1 pl-3 pr-1 transition-colors duration-150',
                  'hover:bg-[var(--surface-hover-soft)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                  'disabled:cursor-not-allowed disabled:opacity-60',
                )}
              >
                <span
                  className={cn(
                    'text-12',
                    enabled ? 'text-[var(--text-secondary)]' : 'text-[var(--text-tertiary)]',
                  )}
                >
                  {enabled ? t('awbPlugin.enabled') : t('awbPlugin.disabledLabel')}
                </span>
                <Switch
                  checked={enabled}
                  disabled={busy}
                  aria-hidden="true"
                  tabIndex={-1}
                  className="pointer-events-none"
                />
              </button>
              {plugin.sourceUrl && onRefreshFromSource ? (
                <button
                  type="button"
                  onClick={() => {
                    if (!busy) void onRefreshFromSource(plugin);
                  }}
                  disabled={busy}
                  className={cn(
                    'inline-flex h-10 items-center justify-center gap-1.5 whitespace-nowrap rounded-full border border-[var(--border-default)] px-4 text-13 font-medium',
                    'text-[var(--text-primary)] transition-[background-color,transform,opacity] duration-150',
                    'hover:bg-[var(--surface-hover-soft)] active:scale-[0.98]',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                    'disabled:cursor-not-allowed disabled:opacity-40 disabled:active:scale-100',
                  )}
                >
                  <RefreshCw size={15} aria-hidden="true" />
                  {t('awbPlugin.refreshFromSource')}
                </button>
              ) : null}
              <button
                type="button"
                onClick={() => {
                  if (!busy) void onUninstall(plugin.name, plugin.marketplace);
                }}
                disabled={busy}
                className={cn(
                  'inline-flex h-10 items-center justify-center gap-1.5 whitespace-nowrap rounded-full border border-[var(--border-default)] px-4 text-13 font-medium',
                  'text-[var(--error-fg)] transition-[background-color,transform,opacity] duration-150',
                  'hover:bg-[var(--error-bg)] active:scale-[0.98]',
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                  'disabled:cursor-not-allowed disabled:opacity-40 disabled:active:scale-100',
                )}
              >
                <Trash2 size={15} aria-hidden="true" />
                {t('awbPlugin.uninstall')}
              </button>
            </div>
          </div>

          <div className="mt-5">
            <p className="text-14 leading-[1.571] text-[var(--text-secondary)]">
              {plugin.description || t('awbPlugin.noDescription')}
            </p>
          </div>
        </header>

        <section className={DETAIL_SECTION_CLASS} aria-labelledby="awb-plugin-commands-title">
          <DetailSectionHeader
            id="awb-plugin-commands-title"
            title={t('awbPlugin.exportedCommands', { count: commands.length })}
          />
          <div className={cn(DETAIL_SECTION_CONTENT_CLASS)}>
            {commands.length > 0 ? (
              <div
                className={cn(
                  DETAIL_SURFACE_CLASS,
                  'divide-y divide-[var(--border-default)] rounded-xl px-5',
                )}
              >
                {commands.map((command) => (
                  <div key={`${command.name}-${command.kind ?? ''}`} className="py-3.5">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-13 font-medium text-[var(--text-primary)]">
                        {command.kind === 'command' ? `/${command.runtimeCommandName ?? command.name}` : command.name}
                      </span>
                      {command.kind ? (
                        <span className="shrink-0 rounded-full bg-[var(--surface-chip)] px-2 py-0.5 text-11 text-[var(--text-tertiary)]">
                          {command.kind === 'command' ? t('awbPlugin.kindCommand') : 'Skill'}
                        </span>
                      ) : null}
                    </div>
                    {command.description ? (
                      <p className="mt-1 text-13 leading-5 text-[var(--text-secondary)]">
                        {command.description}
                      </p>
                    ) : null}
                  </div>
                ))}
              </div>
            ) : (
              <div
                className={cn(
                  DETAIL_SURFACE_CLASS,
                  'rounded-xl px-5 py-4 text-13 leading-5 text-[var(--text-secondary)]',
                )}
              >
                {enabled ? t('awbPlugin.noCommandsEnabled') : t('awbPlugin.noCommandsDisabled')}
              </div>
            )}
          </div>
        </section>

        <section className={DETAIL_SECTION_CLASS} aria-labelledby="awb-plugin-surface-title">
          <DetailSectionHeader id="awb-plugin-surface-title" title={t('awbPlugin.declaredSurface')} />
          <div className={cn(DETAIL_SECTION_CONTENT_CLASS)}>
            {hasDeclaredSurface ? (
              <div
                className={cn(
                  DETAIL_SURFACE_CLASS,
                  'divide-y divide-[var(--border-default)] rounded-xl px-5',
                )}
              >
                {tools.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-2 py-3.5">
                    <Wrench
                      size={14}
                      className="shrink-0 text-[var(--text-tertiary)]"
                      aria-hidden="true"
                    />
                    <span className="shrink-0 text-13 text-[var(--text-tertiary)]">
                      tools ({tools.length})
                    </span>
                    {tools.map((tool) => (
                      <span
                        key={tool}
                        className="truncate rounded-full bg-[var(--surface-chip)] px-2.5 py-1 text-12 text-[var(--text-secondary)]"
                      >
                        {tool}
                      </span>
                    ))}
                  </div>
                ) : null}
                {hooks.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-2 py-3.5">
                    <Radio
                      size={14}
                      className="shrink-0 text-[var(--text-tertiary)]"
                      aria-hidden="true"
                    />
                    <span className="shrink-0 text-13 text-[var(--text-tertiary)]">
                      hooks ({hooks.length})
                    </span>
                    {hooks.map((hook) => (
                      <span
                        key={hook}
                        className="truncate rounded-full bg-[var(--surface-chip)] px-2.5 py-1 text-12 text-[var(--text-secondary)]"
                      >
                        {hook}
                      </span>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : (
              <div
                className={cn(
                  DETAIL_SURFACE_CLASS,
                  'rounded-xl px-5 py-4 text-13 leading-5 text-[var(--text-secondary)]',
                )}
              >
                {t('awbPlugin.noManifestSurface')}
              </div>
            )}
          </div>
        </section>

        <section className={DETAIL_SECTION_CLASS} aria-labelledby="awb-plugin-details-title">
          <DetailSectionHeader id="awb-plugin-details-title" title={t('awbPlugin.details')} />
          <div className={cn(DETAIL_SECTION_CONTENT_CLASS, 'grid grid-cols-3 gap-x-10 gap-y-7')}>
            {facts.map((fact) => (
              <div key={fact.key} className={cn('min-w-0', fact.fullWidth && 'col-span-full')}>
                <p className="truncate text-13 leading-5 text-[var(--text-secondary)]">
                  {fact.label}
                </p>
                <div className="mt-0.5 flex min-w-0 items-center gap-1.5">
                  <span
                    className={cn(
                      'min-w-0 truncate text-14 leading-5 text-[var(--text-primary)]',
                      fact.monospace && 'font-mono text-13',
                    )}
                    title={fact.value}
                  >
                    {fact.value}
                  </span>
                  {fact.action}
                </div>
              </div>
            ))}
          </div>
        </section>
      </article>
    </main>
  );
}
