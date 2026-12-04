/**
 * 设置·属性（照 Multica properties-tab）：任务的自定义字段。表格每行名称、类型、选项、说明，可筛选、显示已归档；
 * owner/admin 新建 / 编辑（名称、说明、单选多选的选项；类型建后不能改）/ 归档 / 恢复，成员只读。
 * 启用中的最多 20 个。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { Archive, ArchiveRestore, MoreHorizontal, Pencil, Plus, Search, SlidersHorizontal, Trash2, X } from 'lucide-react';
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { SETTINGS_CARD_CLASS } from '@/components/settings/settingsRowClasses';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { FormField } from '@/components/ui/form-field';
import { Input, Textarea } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { LoadFailed } from '../../components/LoadStates';
import { TeamTip } from '../../components/TeamTip';
import { teamApi } from '../../api';
import { useContextMenu } from '../../components/contextMenu';
import { matchesPinyin } from '../../employees/activity';
import { DialogHeader } from '../../issues/DialogHeader';
import { LABEL_COLORS, LabelDot } from '../../issues/pickers';
import type { PropertyOption, PropertyType, TeamProperty } from '../../issues/types';
import { useTeamSpaceId } from '../../nav';
import { teamQueryClient } from '../../query/client';
import { propertyAllOptions } from '../../query/pageQueries';
import { propertyKeys } from '../../query/queries';
import { useTeamQuery } from '../../query/useTeamQuery';
import { spaceErrorText } from '../../spaces/spaceForm';
import { useSpace } from '../../spaces/useSpace';
import { SettingsTab } from './SettingsLayout';
import { SelectField } from '@/components/ui/select';

const TYPES: PropertyType[] = ['text', 'number', 'select', 'multi_select', 'date', 'checkbox', 'url', 'actor', 'multi_actor', 'multi_text', 'multi_url'];
const MAX_ACTIVE = 20;
const hasOptions = (type: PropertyType) => type === 'select' || type === 'multi_select';

interface Draft {
  name: string;
  type: PropertyType;
  description: string;
  options: (Omit<PropertyOption, 'id'> & { id?: string })[];
}

function PropertyDialog({
  open,
  property,
  onOpenChange,
  onSubmit,
}: {
  open: boolean;
  property: TeamProperty | null;
  onOpenChange: (open: boolean) => void;
  onSubmit: (draft: Draft) => Promise<boolean>;
}) {
  const { t } = useTranslation('teamSpaces');
  const blank: Draft = { name: '', type: 'text', description: '', options: [] };
  const [draft, setDraft] = useState<Draft>(blank);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!open) return;
    setDraft(property
      ? { name: property.name, type: property.type, description: property.description, options: property.config.options ?? [] }
      : blank);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, property]);

  const setType = (type: PropertyType) =>
    setDraft({ ...draft, type, options: hasOptions(type) && draft.options.length === 0 ? [{ name: '', color: LABEL_COLORS[0] }] : draft.options });
  const setOption = (i: number, patch: Partial<Draft['options'][number]>) =>
    setDraft({ ...draft, options: draft.options.map((o, j) => (j === i ? { ...o, ...patch } : o)) });
  const options = hasOptions(draft.type) ? draft.options : [];
  const valid = draft.name.trim() !== '' && (!hasOptions(draft.type) || (options.length > 0 && options.every((o) => o.name.trim())));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!valid || busy) return;
    setBusy(true);
    const ok = await onSubmit({
      ...draft,
      name: draft.name.trim(),
      description: draft.description.trim(),
      options: options.map((o) => ({ ...o, name: o.name.trim() })),
    });
    setBusy(false);
    if (ok) onOpenChange(false);
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          className="modal-panel fixed inset-0 z-[10000] m-auto flex h-fit max-h-[90vh] w-[520px] max-w-[calc(100vw-32px)] flex-col overflow-auto"
          style={WINDOW_NO_DRAG_STYLE}
          aria-describedby={undefined}
        >
          <DialogHeader title={property ? t('properties.editTitle') : t('properties.createTitle')} />
          <form className="flex flex-col gap-4 px-6 pb-5 pt-2" onSubmit={(e) => void submit(e)}>
            <FormField label={t('properties.name')}>
              {(control) => (
                <Input {...control} autoFocus value={draft.name} maxLength={32} placeholder={t('properties.namePlaceholder')}
                  onChange={(name) => setDraft({ ...draft, name })} />
              )}
            </FormField>
            <FormField label={t('properties.type')} hint={property ? t('properties.typeLocked') : undefined}>
              {(control) => (
                <SelectField
                  id={control.id}
                  ariaLabel={t('properties.type')}
                  className="w-full"
                  disabled={property !== null}
                  value={draft.type}
                  onValueChange={setType}
                  options={TYPES.map((type) => ({ value: type, label: t(`properties.types.${type}`) }))}
                />
              )}
            </FormField>
            <FormField label={t('properties.description')}>
              {(control) => (
                <Textarea {...control} rows={2} value={draft.description} maxLength={256}
                  placeholder={t('properties.descriptionPlaceholder')} onChange={(description) => setDraft({ ...draft, description })} />
              )}
            </FormField>
            {hasOptions(draft.type) && (
              <fieldset className="flex flex-col gap-2">
                <legend className="mb-2 text-13 font-medium text-[var(--settings-section-title)]">{t('properties.options')}</legend>
                {options.map((o, i) => (
                  <div key={o.id ?? `new-${i}`} className="flex items-center gap-2">
                    <button
                      type="button"
                      aria-label={t('properties.optionColor')}
                      onClick={() => setOption(i, { color: LABEL_COLORS[(LABEL_COLORS.indexOf(o.color) + 1) % LABEL_COLORS.length] })}
                      className="flex size-7 shrink-0 items-center justify-center rounded-full hover:bg-[var(--surface-hover)]"
                    >
                      <LabelDot color={o.color} />
                    </button>
                    <Input className="min-w-0 flex-1" value={o.name} maxLength={64} placeholder={t('properties.optionPlaceholder')}
                      ariaLabel={t('properties.optionName', { index: i + 1 })} onChange={(name) => setOption(i, { name })} />
                    <Button size="xs" variant="secondary" tone="quiet" compact aria-label={t('properties.removeOption')}
                      disabled={options.length <= 1}
                      onClick={() => setDraft({ ...draft, options: options.filter((_, j) => j !== i) })}>
                      <X size={14} />
                    </Button>
                  </div>
                ))}
                <Button size="xs" variant="secondary" tone="quiet" className="self-start"
                  onClick={() => setDraft({ ...draft, options: [...options, { name: '', color: LABEL_COLORS[options.length % LABEL_COLORS.length] }] })}>
                  <Plus size={14} className="mr-1" />
                  {t('properties.addOption')}
                </Button>
              </fieldset>
            )}
            <div className="mt-1 flex justify-end gap-2">
              <Dialog.Close asChild>
                <Button variant="secondary">{t('common.cancel')}</Button>
              </Dialog.Close>
              <Button type="submit" variant="cta" disabled={!valid} loading={busy}>
                {property ? t('properties.save') : t('properties.create')}
              </Button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function PropertiesSettings() {
  const { t } = useTranslation('teamSpaces');
  const { confirm } = useConfirmDialog();
  const spaceId = useTeamSpaceId();
  const { space } = useSpace(spaceId);
  const [query, setQuery] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  const [dialog, setDialog] = useState<{ property: TeamProperty | null } | null>(null);
  // 行上右键弹「…」那份菜单，记住右键的是哪一行
  const ctx = useContextMenu();
  const [menuId, setMenuId] = useState<string | null>(null);
  const rowMenu = (p: TeamProperty) => (
    <>
      <DropdownMenuItem onSelect={() => setDialog({ property: p })}>
        <Pencil size={14} className="mr-2" />
        {t('properties.edit')}
      </DropdownMenuItem>
      <DropdownMenuItem disabled={Boolean(p.archived_at) && active >= MAX_ACTIVE}
        onSelect={() => void setArchived(p, !p.archived_at)}>
        {p.archived_at ? <ArchiveRestore size={14} className="mr-2" /> : <Archive size={14} className="mr-2" />}
        {p.archived_at ? t('properties.restore') : t('properties.archive')}
      </DropdownMenuItem>
      <DropdownMenuItem className="text-[var(--error-fg)]" onSelect={() => void remove(p)}>
        <Trash2 size={14} className="mr-2" />
        {t('properties.delete')}
      </DropdownMenuItem>
    </>
  );
  const res = useTeamQuery<TeamProperty[]>(propertyAllOptions(spaceId), []);
  const all = res.data;
  const refreshProperties = () => void teamQueryClient.invalidateQueries({ queryKey: propertyKeys.all(spaceId) });
  const active = all.filter((p) => !p.archived_at).length;
  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return all.filter((p) => (showArchived || !p.archived_at) && (!q || p.name.toLowerCase().includes(q) || matchesPinyin(p.name, q)));
  }, [all, query, showArchived]);
  const canManage = space?.role === 'owner' || space?.role === 'admin';

  const save = async (draft: Draft): Promise<boolean> => {
    const body = {
      name: draft.name,
      description: draft.description,
      ...(hasOptions(draft.type) ? { config: { options: draft.options } } : {}),
    };
    try {
      if (dialog?.property) await teamApi.patch(`/team/v1/properties/${encodeURIComponent(dialog.property.id)}`, body);
      else await teamApi.post(`/team/v1/spaces/${encodeURIComponent(spaceId)}/properties`, { ...body, type: draft.type });
      toast.success(dialog?.property ? t('properties.saved') : t('properties.created', { name: draft.name }));
      refreshProperties();
      return true;
    } catch (error) {
      toast.error(spaceErrorText(t, error));
      return false;
    }
  };

  const setArchived = async (p: TeamProperty, archived: boolean) => {
    if (archived) {
      const ok = await confirm({
        title: t('properties.archiveConfirmTitle'),
        description: t('properties.archiveConfirmDesc', { name: p.name }),
        confirmText: t('properties.archive'),
      });
      if (!ok) return;
    }
    try {
      await teamApi.patch(`/team/v1/properties/${encodeURIComponent(p.id)}`, { archived });
      toast.success(archived ? t('properties.archived') : t('properties.restored'));
      refreshProperties();
    } catch (error) {
      toast.error(spaceErrorText(t, error));
    }
  };

  const remove = async (p: TeamProperty) => {
    const ok = await confirm({
      title: t('properties.deleteConfirmTitle'),
      description: t('properties.deleteConfirmDesc', { name: p.name }),
      confirmText: t('properties.delete'),
      confirmVariant: 'destructive',
    });
    if (!ok) return;
    try {
      await teamApi.del(`/team/v1/properties/${encodeURIComponent(p.id)}`);
      toast.success(t('properties.deleted'));
      refreshProperties();
    } catch (error) {
      toast.error(spaceErrorText(t, error));
    }
  };

  return (
    <SettingsTab>
      <div className="flex flex-wrap items-center gap-3">
        <div className="relative min-w-0 flex-1">
          <Search size={14} className="pointer-events-none absolute left-3 top-1/2 z-[1] -translate-y-1/2 text-[var(--text-tertiary)]" />
          <Input className="w-full max-w-sm" inputClassName="pl-8" value={query} onChange={setQuery}
            placeholder={t('properties.search')} ariaLabel={t('properties.search')} />
        </div>
        <label className="flex items-center gap-2 text-13 text-[var(--text-secondary)]">
          <Switch checked={showArchived} onCheckedChange={setShowArchived} aria-label={t('properties.showArchived')} />
          {t('properties.showArchived')}
        </label>
        {canManage && (
          <TeamTip text={active >= MAX_ACTIVE ? t('properties.limit', { count: active, max: MAX_ACTIVE }) : null}>
            <span className="inline-flex">
              <Button size="sm" variant="cta" disabled={active >= MAX_ACTIVE} onClick={() => setDialog({ property: null })}>
                <Plus size={14} className="mr-1" />
                {t('properties.new')}
              </Button>
            </span>
          </TeamTip>
        )}
      </div>
      <div className={cn(SETTINGS_CARD_CLASS, 'overflow-hidden')}>
        {rows.length > 0 && (
          <table className="w-full table-fixed">
            <thead>
              <tr className="border-b border-[var(--settings-theme-card-border)] text-left text-12 text-[var(--text-secondary)]">
                <th className="w-[30%] px-4 py-2 font-medium">{t('properties.colName')}</th>
                <th className="w-28 px-3 py-2 font-medium">{t('properties.colType')}</th>
                <th className="px-3 py-2 font-medium">{t('properties.colOptions')}</th>
                <th className="w-12" />
              </tr>
            </thead>
            <tbody>
              {rows.map((p) => (
                <tr key={p.id} className={cn('border-b border-[var(--settings-theme-card-border)] last:border-0', p.archived_at && 'opacity-60')} onContextMenu={canManage ? (e) => { setMenuId(p.id); ctx.onContextMenu(e); } : undefined}>
                  <td className="px-4 py-2.5">
                    <div className="flex min-w-0 items-center gap-2 text-13 font-medium">
                      <span className="truncate" title={p.name}>{p.name}</span>
                      {p.archived_at && (
                        <span className="shrink-0 rounded-full bg-[var(--surface-chip)] px-1.5 text-11 font-normal text-[var(--text-tertiary)]">
                          {t('properties.archivedBadge')}
                        </span>
                      )}
                    </div>
                    {p.description && <div className="truncate text-12 text-[var(--text-tertiary)]" title={p.description}>{p.description}</div>}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2.5 text-13 text-[var(--text-secondary)]">{t(`properties.types.${p.type}`)}</td>
                  <td className="px-3 py-2.5">
                    <span className="flex min-w-0 items-center gap-2 overflow-hidden text-12 text-[var(--text-secondary)]">
                      {(p.config.options ?? []).length === 0 ? '—' : (p.config.options ?? []).map((o) => (
                        <span key={o.id} className="inline-flex shrink-0 items-center gap-1"><LabelDot color={o.color} />{o.name}</span>
                      ))}
                    </span>
                  </td>
                  <td className="py-2.5 pr-3 text-right">
                    {canManage && (
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button size="xs" variant="secondary" tone="quiet" compact aria-label={t('properties.actions', { name: p.name })}>
                            <MoreHorizontal size={14} />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">{rowMenu(p)}</DropdownMenuContent>
                      </DropdownMenu>
                    )}
                    {menuId === p.id && ctx.menu(rowMenu(p))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {res.loadError && <LoadFailed message={res.loadError.message} onRetry={refreshProperties} />}
        {!res.loading && !res.loadError && rows.length === 0 && (
          <div className="px-4 py-10 text-center">
            <SlidersHorizontal size={20} className="mx-auto text-[var(--text-tertiary)]" />
            <p className="mt-2 text-13 font-medium">{query ? t('properties.noResults') : t('properties.empty')}</p>
          </div>
        )}
      </div>
      {canManage && (
        <p className="text-12 text-[var(--text-tertiary)]">{t('properties.limit', { count: active, max: MAX_ACTIVE })}</p>
      )}
      <PropertyDialog
        open={dialog !== null}
        property={dialog?.property ?? null}
        onOpenChange={(open) => !open && setDialog(null)}
        onSubmit={save}
      />
    </SettingsTab>
  );
}
