/**
 * 设置·团队空间·空间信息（照 Multica workspace-tab）：「基本信息」一张卡片分行放图标、名称、描述、上下文、URL（只读，旁边复制按钮）、任务前缀，
 * 左边名称和说明、右边控件；没有「保存」按钮，改完自动存（照 Multica use-auto-save）：
 * 名称、描述、上下文离开输入框时存（名称里回车也存），图标选一下就存；名称不能空，清空后离开会恢复成原来的名称；存失败弹 toast、字段恢复成服务端的值。
 * 任务前缀平时只读，旁边「修改前缀…」开弹窗填新前缀、看清编号怎么变，确认后单独保存（照 Multica prefix dialog）。
 * 图标照 Multica Workspace logo 是右边一个头像（统一头像组件，圆角方形），点开选表情、写 1～2 个字或上传图片（裁成 256px，服务端存对象存储）。
 * 卡片行距收紧，常见窗口高度下危险区整块在第一屏。
 * owner/admin 可改，member 只读。危险区：离开（最后一个 owner 不能离开）、删除（仅 owner，输入名称确认）。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { Copy, LogOut } from 'lucide-react';
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import {
  SETTINGS_CARD_CLASS,
  SETTINGS_ROW_CLASS,
  SETTINGS_ROW_DIVIDER_CLASS,
  SETTINGS_ROW_HINT_CLASS,
  SETTINGS_ROW_LABEL_CLASS,
} from '@/components/settings/settingsRowClasses';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { FormField } from '@/components/ui/form-field';
import { Input, Textarea } from '@/components/ui/input';
import { SelectField } from '@/components/ui/select';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { AvatarControl } from '@/components/avatar/AvatarControl';

import { TeamTip } from '../../components/TeamTip';
import { OwnerPrivateProjects } from '../../projects/OwnerPrivateProjects';
import { teamApi } from '../../api';
import { commentDrafts } from '../../comments/drafts';
import { DialogHeader } from '../../issues/DialogHeader';
import { useTeamSpaceId } from '../../nav';
import { normalizePrefix, spaceErrorText } from '../../spaces/spaceForm';
import { useSpace, type SpaceDetail } from '../../spaces/useSpace';
import { SettingsSection, SettingsTab } from './SettingsLayout';

type Draft = Pick<SpaceDetail, 'icon' | 'name' | 'description' | 'context'>;

const draftOf = (s: SpaceDetail): Draft => ({
  icon: s.icon ?? '',
  name: s.name,
  description: s.description ?? '',
  context: s.context ?? '',
});

/** 卡片里的一行：左边名称和说明，右边控件（照 Solo 设置卡片行和 Multica Workspace details）。 */
function Row({
  anchor,
  label,
  hint,
  align = 'stretch',
  children,
}: {
  /** 设置搜索跳转到这一行用的锚点（pages/settings/searchIndex） */
  anchor: string;
  label: string;
  hint?: ReactNode;
  /** end：短控件（图标、前缀）靠右，不拉满 */
  align?: 'stretch' | 'end';
  children: (control: { id: string; 'aria-describedby'?: string }) => ReactNode;
}) {
  const id = useId();
  return (
    <div data-settings-anchor={anchor} className="grid items-start gap-2 px-4 py-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] sm:gap-6">
      <div className="min-w-0 sm:pt-2">
        <label htmlFor={id} className={SETTINGS_ROW_LABEL_CLASS}>{label}</label>
        {hint && <p id={`${id}-hint`} className={cn(SETTINGS_ROW_HINT_CLASS, 'mt-1')}>{hint}</p>}
      </div>
      <div className={cn('min-w-0', align === 'end' && 'flex sm:justify-end')}>
        {children({ id, 'aria-describedby': hint ? `${id}-hint` : undefined })}
      </div>
    </div>
  );
}

const Divider = () => <div className={SETTINGS_ROW_DIVIDER_CLASS} />;

/** 「结束满 N 天自动归档」的可选天数（服务端接受 1–365） */
const AUTO_ARCHIVE_DAYS = [7, 14, 30, 90, 180];

const SPACE_ICONS = ['🚀', '🎯', '🧩', '🛠️', '🧪', '📦', '📝', '📊', '💡', '🔬', '🌐', '🔒', '🎨', '📚', '🧠', '⚡', '🐞', '⭐', '🏠', '🌱', '🔥', '🤖', '💼', '🎮'];

/**
 * 修改任务前缀（照 Multica prefix dialog）：填新前缀，看 `旧-123 → 新-123`，提醒外面的旧编号不会跟着改；
 * 确认后只 PATCH 前缀，所有任务（含已完成、已取消）立即换编号。
 */
function PrefixDialog({ open, current, onOpenChange, onSubmit }: {
  open: boolean;
  current: string;
  onOpenChange: (open: boolean) => void;
  onSubmit: (prefix: string) => Promise<boolean>;
}) {
  const { t } = useTranslation('teamSpaces');
  const [value, setValue] = useState(current);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (open) setValue(current);
  }, [open, current]);
  const changed = value !== '' && value !== current;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!changed || busy) return;
    setBusy(true);
    const ok = await onSubmit(value);
    setBusy(false);
    if (ok) onOpenChange(false);
  };

  return (
    <Dialog.Root open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          className="modal-panel fixed inset-0 z-[10000] m-auto flex h-fit max-h-[90vh] w-[440px] max-w-[calc(100vw-32px)] flex-col overflow-auto"
          style={WINDOW_NO_DRAG_STYLE}
          aria-describedby={undefined}
        >
          <DialogHeader title={t('general.prefixDialogTitle')} subtitle={t('general.prefixDialogDesc')} />
          <form className="flex flex-col gap-4 px-6 pb-5 pt-2" onSubmit={(e) => void submit(e)}>
            <FormField label={t('general.prefixNew')} hint={t('create.prefixRule')}>
              {(control) => (
                <Input {...control} autoFocus mono value={value} maxLength={10} error={value === ''}
                  onChange={(v) => setValue(normalizePrefix(v))} />
              )}
            </FormField>
            <div className="flex items-center gap-2 rounded-lg border border-[var(--border-default)] px-3 py-2 font-mono text-13">
              <span className="text-[var(--text-secondary)] line-through">{`${current}-123`}</span>
              <span aria-hidden className="text-[var(--text-secondary)]">→</span>
              <span className="font-medium">{`${value || current}-123`}</span>
            </div>
            <p className="text-12 leading-5 text-[var(--error-fg)]">{t('general.prefixWarning', { old: current })}</p>
            <div className="mt-1 flex justify-end gap-2">
              <Dialog.Close asChild>
                <Button variant="secondary" disabled={busy}>{t('common.cancel')}</Button>
              </Dialog.Close>
              <Button type="submit" variant="secondary" tone="danger-solid" disabled={!changed} loading={busy}>
                {t('general.prefixConfirm', { prefix: value || current })}
              </Button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function GeneralSettings() {
  const { t } = useTranslation('teamSpaces');
  const navigate = useNavigate();
  const { confirm } = useConfirmDialog();
  const spaceId = useTeamSpaceId();
  const { space, members, refresh } = useSpace(spaceId);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState<'leave' | 'delete' | null>(null);
  const [prefixOpen, setPrefixOpen] = useState(false);

  // 远端变了（自己保存、改前缀或别人改）就以远端为准，只留下本地改过还没保存的字段
  const lastSpace = useRef<SpaceDetail | null>(null);
  useEffect(() => {
    if (!space) return;
    const before = lastSpace.current?.id === space.id ? draftOf(lastSpace.current) : null;
    lastSpace.current = space;
    setDraft((d) => {
      const next = draftOf(space);
      if (d && before) for (const k of Object.keys(next) as (keyof Draft)[]) if (d[k] !== before[k]) next[k] = d[k];
      return next;
    });
  }, [space]);

  /** 在路上的保存（按内容记）：自定义图标 Enter 之后输入框失焦又提交同一份，不再发第二次 */
  const inflight = useRef(new Set<string>());
  /** 改完自动存：只发和服务端不一样的字段；失败时把这些字段恢复成服务端的值 */
  const commit = async (patch: Partial<Draft>) => {
    if (!space || !draft) return;
    const original = draftOf(space);
    const body: Partial<Draft> = {};
    for (const k of Object.keys(patch) as (keyof Draft)[]) {
      const v = k === 'name' ? patch[k]!.trim() : patch[k]!;
      if (k === 'name' && v === '') setDraft((d) => d && { ...d, name: original.name }); // 名称不能空
      else if (v !== original[k]) body[k] = v;
    }
    if (Object.keys(body).length === 0) return;
    const key = JSON.stringify(body);
    if (inflight.current.has(key)) return;
    inflight.current.add(key);
    setDraft((d) => d && { ...d, ...body });
    try {
      await teamApi.patch(`/team/v1/spaces/${encodeURIComponent(spaceId)}`, body);
      toast.success(t('general.saved'));
      refresh();
    } catch (error) {
      setDraft((d) => d && { ...d, ...Object.fromEntries((Object.keys(body) as (keyof Draft)[]).map((k) => [k, original[k]])) });
      toast.error(spaceErrorText(t, error));
    } finally {
      inflight.current.delete(key);
    }
  };

  if (!space || !draft) return null;

  const canManage = space.role === 'owner' || space.role === 'admin';
  const isOwner = space.role === 'owner';
  const soleOwner = isOwner && members.filter((m) => m.role === 'owner').length <= 1;
  const set = (patch: Partial<Draft>) => setDraft({ ...draft, ...patch });

  const savePrefix = async (issue_prefix: string): Promise<boolean> => {
    try {
      await teamApi.patch(`/team/v1/spaces/${encodeURIComponent(spaceId)}`, { issue_prefix });
      toast.success(t('general.saved'));
      refresh();
      return true;
    } catch (error) {
      toast.error(spaceErrorText(t, error));
      return false;
    }
  };

  const autoArchive = typeof space.settings?.auto_archive_days === 'number' ? String(space.settings.auto_archive_days) : 'off';
  const saveAutoArchive = async (value: string) => {
    try {
      await teamApi.patch(`/team/v1/spaces/${encodeURIComponent(spaceId)}`, {
        settings: { auto_archive_days: value === 'off' ? null : Number(value) },
      });
      toast.success(t('general.saved'));
      refresh();
    } catch (error) {
      toast.error(spaceErrorText(t, error));
    }
  };

  const copySlug = async (slug: string) => {
    try {
      await navigator.clipboard.writeText(slug);
      toast.success(t('general.slugCopied'));
    } catch {
      toast.error(t('general.copyFailed'));
    }
  };

  const leave = async () => {
    const ok = await confirm({
      title: t('general.leaveConfirmTitle'),
      description: t('general.leaveConfirmDesc', { name: space.name }),
      confirmText: t('general.leaveButton'),
      confirmVariant: 'destructive',
    });
    if (!ok) return;
    setBusy('leave');
    try {
      await teamApi.post(`/team/v1/spaces/${encodeURIComponent(spaceId)}/leave`);
      commentDrafts.clearSpace(spaceId);
      navigate('/cc-agent', { replace: true });
    } catch (error) {
      toast.error(spaceErrorText(t, error));
      setBusy(null);
    }
  };

  const remove = async () => {
    const ok = await confirm({
      title: t('general.deleteConfirmTitle'),
      description: t('general.deleteConfirmDesc', { name: space.name }),
      confirmText: t('general.deleteButton'),
      confirmVariant: 'destructive',
      requireTypedConfirmation: { expected: space.name, label: t('general.deleteTypeLabel', { name: space.name }) },
    });
    if (!ok) return;
    setBusy('delete');
    try {
      await teamApi.del(`/team/v1/spaces/${encodeURIComponent(spaceId)}`);
      commentDrafts.clearSpace(spaceId);
      navigate('/cc-agent', { replace: true });
    } catch (error) {
      toast.error(spaceErrorText(t, error));
      setBusy(null);
    }
  };

  return (
    <SettingsTab>
      <SettingsSection title={t('general.details')}>
        <div className={SETTINGS_CARD_CLASS}>
          <Row anchor="icon" label={t('general.icon')} align="end">
            {() => (
              <AvatarControl kind="space" size="xl" name={draft.name || space.name} value={draft.icon} emojis={SPACE_ICONS}
                disabled={!canManage} onChange={(icon) => void commit({ icon })} onReset={() => void commit({ icon: '' })} />
            )}
          </Row>
          <Divider />
          <Row anchor="name" label={t('general.name')}>
            {(control) => (
              <Input {...control} value={draft.name} maxLength={128} disabled={!canManage}
                onChange={(name) => set({ name })} onBlur={() => void commit({ name: draft.name })}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.currentTarget.blur();
                }} />
            )}
          </Row>
          <Divider />
          <Row anchor="description" label={t('general.description')}>
            {(control) => (
              <Textarea {...control} rows={2} value={draft.description} disabled={!canManage}
                placeholder={t('general.descriptionPlaceholder')} onChange={(description) => set({ description })} onBlur={() => void commit({ description: draft.description })} />
            )}
          </Row>
          <Divider />
          <Row anchor="context" label={t('general.context')} hint={t('general.contextHint')}>
            {(control) => (
              <Textarea {...control} rows={3} value={draft.context} disabled={!canManage}
                placeholder={t('general.contextPlaceholder')} onChange={(context) => set({ context })} onBlur={() => void commit({ context: draft.context })} />
            )}
          </Row>
          <Divider />
          <Row anchor="slug" label={t('general.slug')}>
            {(control) => (
              <div className="flex items-center gap-1">
                <Input {...control} className="min-w-0 flex-1" mono value={space.slug} readOnly disabled onChange={() => {}} />
                <TeamTip text={t('general.copySlug')}>
                  <Button size="sm" variant="secondary" tone="quiet" compact aria-label={t('general.copySlug')}
                    onClick={() => void copySlug(space.slug)}>
                    <Copy size={14} aria-hidden />
                  </Button>
                </TeamTip>
              </div>
            )}
          </Row>
          <Divider />
          <Row anchor="prefix" label={t('general.prefix')} align="end">
            {() => (
              <span className="flex items-center gap-3 sm:pt-1">
                <code className="font-mono text-13 text-[var(--text-primary)]">
                  {space.issue_prefix}
                </code>
                {canManage && (
                  <Button size="sm" variant="secondary" disabled={busy !== null} onClick={() => setPrefixOpen(true)}>
                    {t('general.prefixChange')}
                  </Button>
                )}
              </span>
            )}
          </Row>
          <Divider />
          <Row anchor="auto-archive" label={t('general.autoArchive')} hint={t('general.autoArchiveHint')} align="end">
            {() => (
              <SelectField
                className="w-36"
                ariaLabel={t('general.autoArchive')}
                value={autoArchive}
                disabled={!canManage}
                onValueChange={(v) => v !== autoArchive && void saveAutoArchive(v)}
                options={[
                  { value: 'off', label: t('general.autoArchiveOff') },
                  ...AUTO_ARCHIVE_DAYS.map((d) => ({ value: String(d), label: t('general.autoArchiveDays', { count: d }) })),
                ]}
              />
            )}
          </Row>
        </div>
        <PrefixDialog open={prefixOpen} current={space.issue_prefix} onOpenChange={setPrefixOpen} onSubmit={savePrefix} />
      </SettingsSection>

      {space.role === 'owner' && <OwnerPrivateProjects spaceId={spaceId} />}
      <SettingsSection
        title={(
          <span className="flex items-center gap-2">
            <LogOut size={15} strokeWidth={1.8} aria-hidden className="text-[var(--text-secondary)]" />
            {t('general.dangerZone')}
          </span>
        )}
      >
        <div className={SETTINGS_CARD_CLASS}>
          <div className={SETTINGS_ROW_CLASS}>
            <div className="min-w-0 flex-1">
              <div className={SETTINGS_ROW_LABEL_CLASS}>{t('general.leaveTitle')}</div>
              {soleOwner && <p className={cn(SETTINGS_ROW_HINT_CLASS, 'mt-1')}>{t('general.leaveSoleOwner')}</p>}
            </div>
            {/* 照 Multica：离开是普通次级按钮；唯一所有者不能离开时整个变成灰底灰字（默认的半透明白底看着还能点），
                悬停写原因（禁用的按钮收不到悬停，提示挂在外层） */}
            <TeamTip text={soleOwner ? t('general.leaveSoleOwner') : null}>
              <span className="shrink-0">
                <Button variant="secondary" disabled={soleOwner || busy !== null} loading={busy === 'leave'}
                  className={cn(soleOwner && 'disabled:opacity-100 [--button-face-bg:var(--surface-chip)] [--button-face-border:transparent] text-[var(--text-tertiary)]')}
                  onClick={() => void leave()}>
                  {t('general.leaveButton')}
                </Button>
              </span>
            </TeamTip>
          </div>
          {isOwner && (
            <>
              <Divider />
              <div className={SETTINGS_ROW_CLASS}>
                <div className="min-w-0 flex-1">
                  <div className="text-13 font-medium text-[var(--error-fg)]">{t('general.deleteTitle')}</div>
                </div>
                {/* 实心红底白字：浅粉底粉字对比度不够 */}
                <Button variant="secondary" tone="danger-solid" disabled={busy !== null} loading={busy === 'delete'}
                  onClick={() => void remove()}>
                  {t('general.deleteButton')}
                </Button>
              </div>
            </>
          )}
        </div>
      </SettingsSection>
    </SettingsTab>
  );
}
