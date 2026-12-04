/**
 * 设置·标签（照 Multica labels-tab + label-manager）：「任务标签 / Skill 标签」两套目录分开管；
 * 搜索、新建，表格每行色点 + 名称、说明、使用数、更新时间，行尾「…」编辑（名称、说明、颜色，色板之外有自绘取色器）/
 * 删除（确认框写明会从几个任务或 Skill 上摘掉）。
 * 任何成员都能管（照 Multica，服务端同样只要求是成员）。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { Check, MoreHorizontal, Pencil, Plus, Search, Tag, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { SETTINGS_CARD_CLASS } from '@/components/settings/settingsRowClasses';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { FormField } from '@/components/ui/form-field';
import { Input, Textarea } from '@/components/ui/input';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { teamApi } from '../../api';
import { matchesPinyin } from '../../employees/activity';
import { LABEL_COLORS, LabelDot } from '../../issues/pickers';
import { ColorPicker } from '../../components/ColorPicker';
import { useContextMenu } from '../../components/contextMenu';
import { LoadFailed } from '../../components/LoadStates';
import { DialogHeader } from '../../issues/DialogHeader';
import { useTeamSpaceId } from '../../nav';
import { teamQueryClient } from '../../query/client';
import { typedLabelListOptions } from '../../query/pageQueries';
import { labelKeys } from '../../query/queries';
import { useTeamQuery } from '../../query/useTeamQuery';
import { spaceErrorText } from '../../spaces/spaceForm';
import { TabIndicator } from '../../components/motion';
import { SettingsTab } from './SettingsLayout';

type Scope = 'issue' | 'skill';

interface Label {
  id: string;
  name: string;
  color: string;
  description: string;
  updated_at: string;
  /** 现在挂在几个任务 / Skill 上（服务端数的） */
  usage_count?: number;
}

interface Draft {
  name: string;
  description: string;
  color: string;
}

function LabelDialog({
  open,
  label,
  onOpenChange,
  onSubmit,
}: {
  open: boolean;
  label: Label | null;
  onOpenChange: (open: boolean) => void;
  onSubmit: (draft: Draft) => Promise<boolean>;
}) {
  const { t } = useTranslation('teamSpaces');
  const [draft, setDraft] = useState<Draft>({ name: '', description: '', color: LABEL_COLORS[3] });
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (open) setDraft(label ? { name: label.name, description: label.description, color: label.color } : { name: '', description: '', color: LABEL_COLORS[3] });
  }, [open, label]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!draft.name.trim() || busy) return;
    setBusy(true);
    const ok = await onSubmit({ ...draft, name: draft.name.trim(), description: draft.description.trim() });
    setBusy(false);
    if (ok) onOpenChange(false);
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          className="modal-panel fixed inset-0 z-[10000] m-auto flex h-fit max-h-[90vh] w-[480px] max-w-[calc(100vw-32px)] flex-col overflow-auto"
          style={WINDOW_NO_DRAG_STYLE}
          aria-describedby={undefined}
        >
          <DialogHeader title={label ? t('labels.editTitle') : t('labels.createTitle')} />
          <form className="flex flex-col gap-4 px-6 pb-5 pt-2" onSubmit={(e) => void submit(e)}>
            <FormField label={t('labels.name')}>
              {(control) => (
                <Input {...control} autoFocus value={draft.name} maxLength={64} placeholder={t('labels.namePlaceholder')}
                  onChange={(name) => setDraft({ ...draft, name })} />
              )}
            </FormField>
            <FormField label={t('labels.description')}>
              {(control) => (
                <Textarea {...control} rows={2} value={draft.description} maxLength={256}
                  placeholder={t('labels.descriptionPlaceholder')} onChange={(description) => setDraft({ ...draft, description })} />
              )}
            </FormField>
            <fieldset className="flex flex-col gap-2">
              <legend className="mb-2 text-13 font-medium text-[var(--settings-section-title)]">{t('labels.color')}</legend>
              <div className="flex flex-wrap gap-2">
                {LABEL_COLORS.map((c) => (
                  <button
                    key={c}
                    type="button"
                    aria-label={c}
                    aria-pressed={draft.color === c}
                    onClick={() => setDraft({ ...draft, color: c })}
                    className="flex size-7 items-center justify-center rounded-full outline-none ring-offset-2 ring-offset-[var(--surface-elevated)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]"
                    style={{ backgroundColor: c }}
                  >
                    {draft.color === c && <Check size={14} className="text-white" strokeWidth={2.5} />}
                  </button>
                ))}
                {/* 色板之外的颜色：自绘取色器（照 Multica color-picker），值恒为 #rrggbb */}
                <ColorPicker
                  value={draft.color}
                  onChange={(color) => setDraft({ ...draft, color })}
                  labels={{ trigger: t('labels.colorCustom'), area: t('labels.colorArea'), hue: t('labels.colorHue'), hex: t('labels.colorHex') }}
                />
              </div>
            </fieldset>
            <div className="mt-1 flex justify-end gap-2">
              <Dialog.Close asChild>
                <Button variant="secondary">{t('common.cancel')}</Button>
              </Dialog.Close>
              <Button type="submit" variant="cta" disabled={!draft.name.trim()} loading={busy}>
                {label ? t('labels.save') : t('labels.create')}
              </Button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function LabelsSettings() {
  const { t, i18n } = useTranslation('teamSpaces');
  const tabList = useRef<HTMLDivElement>(null);
  const { confirm } = useConfirmDialog();
  const spaceId = useTeamSpaceId();
  const [params, setParams] = useSearchParams();
  const scope: Scope = params.get('resource_type') === 'skill' ? 'skill' : 'issue';
  const [query, setQuery] = useState('');
  const [dialog, setDialog] = useState<{ label: Label | null } | null>(null);
  // 行上右键弹「…」那份菜单，记住右键的是哪一行
  const ctx = useContextMenu();
  const [menuId, setMenuId] = useState<string | null>(null);
  const rowMenu = (l: Label) => (
    <>
      <DropdownMenuItem onSelect={() => setDialog({ label: l })}>
        <Pencil size={14} className="mr-2" />
        {t('labels.edit')}
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem className="text-[var(--error-fg)]" onSelect={() => void remove(l)}>
        <Trash2 size={14} className="mr-2" />
        {t('labels.delete')}
      </DropdownMenuItem>
    </>
  );
  const issue = useTeamQuery<Label[]>(typedLabelListOptions(spaceId, 'issue'), []);
  const skill = useTeamQuery<Label[]>(typedLabelListOptions(spaceId, 'skill'), []);
  const current = scope === 'issue' ? issue : skill;
  const labels = current.data;
  const refreshLabels = () => void teamQueryClient.invalidateQueries({ queryKey: labelKeys.all(spaceId) });
  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? labels.filter((l) => l.name.toLowerCase().includes(q) || matchesPinyin(l.name, q) || (l.description ?? '').toLowerCase().includes(q)) : labels;
  }, [labels, query]);
  const count = (r: { data: Label[] }) => r.data.length;

  const save = async (draft: Draft): Promise<boolean> => {
    try {
      if (dialog?.label) await teamApi.patch(`/team/v1/labels/${encodeURIComponent(dialog.label.id)}`, draft);
      else await teamApi.post(`/team/v1/spaces/${encodeURIComponent(spaceId)}/labels`, { ...draft, resource_type: scope });
      toast.success(dialog?.label ? t('labels.saved') : t('labels.created', { name: draft.name }));
      refreshLabels();
      return true;
    } catch (error) {
      toast.error(spaceErrorText(t, error));
      return false;
    }
  };

  const remove = async (label: Label) => {
    const ok = await confirm({
      title: t('labels.deleteConfirmTitle', { name: label.name }),
      description: t(`labels.deleteConfirmDesc.${scope}`, { count: label.usage_count ?? 0 }),
      confirmText: t('labels.delete'),
      confirmVariant: 'destructive',
    });
    if (!ok) return;
    try {
      await teamApi.del(`/team/v1/labels/${encodeURIComponent(label.id)}`);
      toast.success(t('labels.deleted'));
      refreshLabels();
    } catch (error) {
      toast.error(spaceErrorText(t, error));
    }
  };

  return (
    <SettingsTab>
      {/* 两套目录是两页内容，用和用量页「用量 / 错误」、员工详情同一种下划线页签 */}
      <div ref={tabList} role="tablist" aria-label={t('labels.scope')} className="relative flex gap-1 border-b border-[var(--border-default)]">
        {(['issue', 'skill'] as const).map((s) => (
          <button
            key={s}
            type="button"
            role="tab"
            aria-selected={scope === s}
            onClick={() => {
              const next = new URLSearchParams(params);
              if (s === 'skill') next.set('resource_type', s);
              else next.delete('resource_type');
              setParams(next, { replace: true });
              setQuery('');
            }}
            className={cn(
              '-mb-px shrink-0 border-b-2 border-transparent px-2.5 py-2 text-13 text-[var(--text-secondary)] transition-colors',
              scope === s ? 'font-medium text-[var(--text-primary)]' : 'hover:text-[var(--text-primary)]',
            )}
          >
            {`${t(`labels.scopes.${s}`)} ${count(s === 'issue' ? issue : skill)}`}
          </button>
        ))}
        <TabIndicator list={tabList} active={scope} className="-bottom-px" />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <Search size={14} className="pointer-events-none absolute left-3 top-1/2 z-[1] -translate-y-1/2 text-[var(--text-tertiary)]" />
          <Input className="w-full max-w-sm" inputClassName="pl-8" value={query} onChange={setQuery}
            placeholder={t('labels.search')} ariaLabel={t('labels.search')} />
        </div>
        <Button size="sm" variant="cta" onClick={() => setDialog({ label: null })}>
          <Plus size={14} className="mr-1" />
          {t('labels.new')}
        </Button>
      </div>
      <div className={cn(SETTINGS_CARD_CLASS, 'overflow-hidden')}>
        {rows.length > 0 && (
          <table className="w-full table-fixed">
            <thead>
              <tr className="border-b border-[var(--settings-theme-card-border)] text-left text-12 text-[var(--text-secondary)]">
                <th className="w-[34%] px-4 py-2 font-medium">{t('labels.colName')}</th>
                <th className="px-3 py-2 font-medium">{t('labels.colDescription')}</th>
                <th className="w-24 px-3 py-2 font-medium">{t('labels.colUsage')}</th>
                <th className="w-28 px-3 py-2 font-medium">{t('labels.colUpdated')}</th>
                <th className="w-12" />
              </tr>
            </thead>
            <tbody>
              {rows.map((l) => (
                <tr key={l.id} className="border-b border-[var(--settings-theme-card-border)] last:border-0" onContextMenu={(e) => { setMenuId(l.id); ctx.onContextMenu(e); }}>
                  <td className="px-4 py-2.5">
                    <span className="flex min-w-0 items-center gap-2.5 text-13 font-medium">
                      <LabelDot color={l.color} />
                      <span className="truncate" title={l.name}>{l.name}</span>
                    </span>
                  </td>
                  <td className="px-3 py-2.5 text-13 text-[var(--text-secondary)]">
                    <span className="block truncate" title={l.description || undefined}>{l.description || '—'}</span>
                  </td>
                  <td className="whitespace-nowrap px-3 py-2.5 text-12 text-[var(--text-secondary)]">
                    {t(scope === 'issue' ? 'labels.usageIssue' : 'labels.usageSkill', { count: l.usage_count ?? 0 })}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2.5 text-12 text-[var(--text-tertiary)]">
                    {l.updated_at ? new Date(l.updated_at).toLocaleDateString(i18n.language) : ''}
                  </td>
                  <td className="py-2.5 pr-3 text-right">
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button size="xs" variant="secondary" tone="quiet" compact aria-label={t('labels.actions', { name: l.name })}>
                          <MoreHorizontal size={14} />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">{rowMenu(l)}</DropdownMenuContent>
                    </DropdownMenu>
                    {menuId === l.id && ctx.menu(rowMenu(l))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {current.loadError && <LoadFailed message={current.loadError.message} onRetry={refreshLabels} />}
        {!current.loading && !current.loadError && rows.length === 0 && (
          <div className="px-4 py-10 text-center">
            <Tag size={20} className="mx-auto text-[var(--text-tertiary)]" />
            <p className="mt-2 text-13 font-medium">{query ? t('labels.noResults') : t(`labels.empty.${scope}`)}</p>
          </div>
        )}
      </div>
      <LabelDialog
        open={dialog !== null}
        label={dialog?.label ?? null}
        onOpenChange={(open) => !open && setDialog(null)}
        onSubmit={save}
      />
    </SettingsTab>
  );
}
