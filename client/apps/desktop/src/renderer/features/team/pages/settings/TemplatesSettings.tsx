/**
 * 设置·团队模板：把选中的团队配置发布到全公司模板库（owner / admin），
 * 浏览模板库（多于 5 个时可以搜），点开一个模板从右侧滑出详情（和新建团队空间页同一份 `TemplateDetail`），
 * 详情底部把模板装进本团队空间（owner / admin）、撤回自己发布的（二次确认）；在来源团队空间里还能「发布新版本」。
 * 下面「本空间装过的模板」列出每次安装（没装过就整块不显示）：装的第几版、模板有没有新版本、装进来的每项现在还在不在，owner / admin 可以撤销。
 * 新建团队空间时模板没装上、点「去模板页继续」或数字员工页 / 自动化页点「从模板安装」进来时带 `?install=pick`，
 * 直接打开安装（先挑模板）。`template:` 事件让模板库、详情和安装记录一起重取。
 */
import { Search, Upload } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';

import { SETTINGS_CARD_CLASS } from '@/components/settings/settingsRowClasses';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { decodeTeamError } from '../../api';
import { formatDateTime } from '../../autopilots/autopilotData';
import { LoadFailed } from '../../components/LoadStates';
import { useTeamSpaceId } from '../../nav';
import { useSpace } from '../../spaces/useSpace';
import { InstallDialog } from '../../templates/InstallDialog';
import {
  canManageSpace,
  canWithdraw,
  templatesApi,
  useTemplateInstalls,
  useTemplates,
  type InstallRecord,
  type TeamTemplate,
} from '../../templates/model';
import { teamQueryClient } from '../../query/client';
import { templateKeys } from '../../query/pageQueries';
import { PublishDialog } from '../../templates/PublishDialog';
import { SettingsSection, SettingsTab } from './SettingsLayout';
import { TemplateRow } from '../../templates/TemplateDetail';
import { TemplateDrawer } from '../../templates/TemplateDrawer';

export function TemplatesSettings() {
  const { t } = useTranslation('teamTemplates');
  const spaceId = useTeamSpaceId();
  const { space, myId } = useSpace(spaceId);
  const { templates, loading, loadError, refresh } = useTemplates();
  const { confirm } = useConfirmDialog();
  const [params, setParams] = useSearchParams();
  const [publishOpen, setPublishOpen] = useState(false);
  /** 正在给哪个模板发布新版本 */
  const [versioning, setVersioning] = useState<TeamTemplate | null>(null);
  const [installing, setInstalling] = useState<TeamTemplate | null>(null);
  const [viewing, setViewing] = useState<TeamTemplate | null>(null);
  const [query, setQuery] = useState('');
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return templates;
    return templates.filter((tpl) =>
      [tpl.name, tpl.description, tpl.published_by_name, tpl.source_space_name].some((v) => v?.toLowerCase().includes(q)),
    );
  }, [templates, query]);
  const pickOpen = params.get('install') === 'pick';
  const canManage = canManageSpace(space?.role);

  const withdraw = async (tpl: TeamTemplate) => {
    const ok = await confirm({
      title: t('library.withdrawTitle', { name: tpl.name }),
      description: t('library.withdrawDesc'),
      confirmText: t('library.withdraw'),
      confirmVariant: 'destructive',
    });
    if (!ok) return;
    try {
      await templatesApi.withdraw(tpl.id);
      toast.success(t('library.withdrawn', { name: tpl.name }));
      setViewing(null);
      refresh();
    } catch (e) {
      toast.error(t(`errors.${decodeTeamError(e).code}`, { defaultValue: t('errors.generic') }));
    }
  };

  const closePick = () => {
    const next = new URLSearchParams(params);
    next.delete('install');
    setParams(next, { replace: true });
  };

  return (
    <SettingsTab>
      {canManage && (
        <SettingsSection
          title={t('publish.section')}
          action={
            <Button size="sm" variant="cta" onClick={() => setPublishOpen(true)}>
              <Upload size={13} aria-hidden />
              {t('publish.open')}
            </Button>
          }
        />
      )}

      <SettingsSection
        title={t('library.title')}
        action={
          templates.length > 5 && (
            <div className="relative w-56">
              <Search size={13} aria-hidden className="pointer-events-none absolute left-2.5 top-1/2 z-[1] -translate-y-1/2 text-[var(--text-tertiary)]" />
              <Input
                size="sm"
                inputClassName="pl-7"
                value={query}
                aria-label={t('library.search')}
                placeholder={t('library.search')}
                onChange={setQuery}
              />
            </div>
          )
        }
      >
        {loadError ? (
          <LoadFailed onRetry={refresh} />
        ) : loading ? (
          <p className="text-13 text-[var(--text-secondary)]">{t('loading')}</p>
        ) : templates.length === 0 ? (
          <p className="text-13 text-[var(--text-secondary)]">{t('library.empty')}</p>
        ) : shown.length === 0 ? (
          <p className="text-13 text-[var(--text-secondary)]">{t('library.noMatch')}</p>
        ) : (
          <div className={cn(SETTINGS_CARD_CLASS, 'gap-0.5 p-1.5')}>
            {shown.map((tpl) => (
              <TemplateRow key={tpl.id} template={tpl} aria-current={viewing?.id === tpl.id} onClick={() => setViewing(tpl)} />
            ))}
          </div>
        )}
      </SettingsSection>

      <InstallsSection spaceId={spaceId} canManage={canManage} onView={(id) => setViewing(templates.find((tpl) => tpl.id === id) ?? null)} />

      <TemplateDrawer
        template={viewing}
        onClose={() => setViewing(null)}
        hint={canManage ? undefined : t('detail.memberHint')}
        actions={
          viewing && (
            <>
              {canManage && viewing.source_space_id === spaceId && canWithdraw(viewing, myId) && (
                <Button
                  size="md"
                  variant="secondary"
                  onClick={() => {
                    setVersioning(viewing);
                    setViewing(null);
                  }}
                >
                  {t('library.newVersion')}
                </Button>
              )}
              {canWithdraw(viewing, myId) && (
                <Button size="md" variant="secondary" tone="danger" onClick={() => void withdraw(viewing)}>
                  {t('library.withdraw')}
                </Button>
              )}
              {canManage && (
                <Button
                  size="md"
                  variant="cta"
                  onClick={() => {
                    setInstalling(viewing);
                    setViewing(null);
                  }}
                >
                  {t('library.install')}
                </Button>
              )}
            </>
          )
        }
      />

      {canManage && (
        <>
          <PublishDialog spaceId={spaceId} open={publishOpen} onOpenChange={setPublishOpen} onPublished={refresh} />
          <PublishDialog
            spaceId={spaceId}
            template={versioning}
            open={!!versioning}
            onOpenChange={(open) => !open && setVersioning(null)}
            onPublished={refresh}
          />
          <InstallDialog
            spaceId={spaceId}
            template={installing}
            open={!!installing || pickOpen}
            onOpenChange={(open) => {
              if (open) return;
              setInstalling(null);
              if (pickOpen) closePick();
            }}
          />
        </>
      )}
    </SettingsTab>
  );
}

/** 本空间装过的模板：每次安装一行，第二行列出装进来的每项（已经不在的划掉）；还没装过（含加载中）整块不显示 */
function InstallsSection({ spaceId, canManage, onView }: { spaceId: string; canManage: boolean; onView: (templateId: string) => void }) {
  const { t, i18n } = useTranslation('teamTemplates');
  const { installs, loadError, refresh } = useTemplateInstalls(spaceId);
  const { confirm } = useConfirmDialog();
  const [busy, setBusy] = useState('');

  const undo = async (rec: InstallRecord) => {
    const ok = await confirm({
      title: t('installs.undoTitle', { name: rec.template_name }),
      description: t('installs.undoDesc'),
      confirmText: t('installs.undo'),
      confirmVariant: 'destructive',
    });
    if (!ok) return;
    setBusy(rec.id);
    try {
      const res = await templatesApi.undo(rec.id);
      const kept = res?.kept ?? [];
      if (kept.length)
        toast.warning(t('installs.undoneKept', {
          removed: res?.removed?.length ?? 0,
          kept: kept.map((k) => t('installs.keptItem', { name: k.name, reason: t(`installs.reason.${k.reason}`, { defaultValue: k.reason }) })).join('；'),
        }));
      else toast.success(t('installs.undone', { count: res?.removed?.length ?? 0 }));
    } catch (e) {
      toast.error(t(`errors.${decodeTeamError(e).code}`, { defaultValue: t('errors.generic') }));
    } finally {
      setBusy('');
      void teamQueryClient.invalidateQueries({ queryKey: templateKeys.all() });
    }
  };

  if (!loadError && installs.length === 0) return null;

  return (
    <SettingsSection title={t('installs.title')}>
      {loadError ? (
        <LoadFailed onRetry={refresh} />
      ) : (
        <div className={cn(SETTINGS_CARD_CLASS, 'divide-y divide-[var(--settings-theme-card-border)] overflow-hidden')}>
          {installs.map((rec) => {
            const newer = rec.status === 'installed' && rec.latest_version != null && rec.latest_version > rec.template_version;
            return (
              <div key={rec.id} data-testid="template-install-row" className="flex items-start gap-3 px-3.5 py-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2 text-13 font-medium text-[var(--text-primary)]">
                    <span className="truncate">{rec.template_name || t('installs.unknownTemplate')}</span>
                    <span className="text-12 font-normal text-[var(--text-tertiary)]">{t('installs.version', { version: rec.template_version })}</span>
                    {rec.status === 'undone' && (
                      <span className="rounded-full bg-[var(--surface-chip)] px-2 py-0.5 text-12 font-normal text-[var(--text-secondary)]">{t('installs.undoneBadge')}</span>
                    )}
                    {newer && (
                      <span className="rounded-full bg-[var(--warning-bg-soft)] px-2 py-0.5 text-12 font-normal text-[var(--warning-fg)]">
                        {t('installs.newer', { version: rec.latest_version })}
                      </span>
                    )}
                  </div>
                  <p className="text-12 text-[var(--text-tertiary)]">
                    {t('installs.meta', { name: rec.installed_by_name ?? '', time: formatDateTime(rec.created_at, i18n.language) })}
                  </p>
                  {rec.items.length > 0 && (
                    <div className="mt-1.5 flex flex-wrap gap-1.5">
                      {rec.items.map((item) => (
                        <span
                          key={`${item.kind}:${item.id}`}
                          title={item.present ? undefined : t('installs.gone')}
                          className={cn(
                            'inline-flex items-center gap-1 rounded-full bg-[var(--surface-chip)] px-2 py-0.5 text-12 text-[var(--text-secondary)]',
                            !item.present && 'text-[var(--text-tertiary)] line-through',
                          )}
                        >
                          <span className="text-[var(--text-tertiary)]">{t(`kinds.${item.kind}`)}</span>
                          <span>{item.name}</span>
                        </span>
                      ))}
                    </div>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {newer && (
                    <Button size="sm" variant="secondary" onClick={() => onView(rec.template_id)}>
                      {t('installs.viewNewer')}
                    </Button>
                  )}
                  {canManage && rec.status === 'installed' && rec.items.some((i) => i.present) && (
                    <Button size="sm" variant="secondary" tone="danger" loading={busy === rec.id} disabled={!!busy} onClick={() => void undo(rec)}>
                      {t('installs.undo')}
                    </Button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </SettingsSection>
  );
}
