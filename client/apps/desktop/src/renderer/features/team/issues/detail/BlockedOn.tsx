/**
 * 受阻任务的「等谁、等什么」：标题下一行 + 属性区一行，等任务时编号可点；
 * 手动改成受阻（或点属性区那行）时弹出可选填的「等谁 / 做什么」（{@link UnblockDialog}）。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { Hourglass, Plus, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { IssuePickDialog } from './DuplicatesSection';
import { Textarea } from '@/components/ui/input';

import { teamPath } from '../../nav';
import { useIssueCatalog } from '../catalog';
import { ActorAvatar } from '../../avatar/ActorAvatar';
import { AssigneePicker, PropertyButton } from '../pickers';
import type { ActorType, TeamIssue } from '../types';
import { isBlocked, unblockPayload, unblockText, type IssueBlocker } from '../unblock';
import { SidebarSectionHeader } from './SidebarSectionHeader';
import { IssueSearchList } from './IssueSearchList';

/** 标题下：「⌛ 等 张三：提供密码」/「⌛ 等任务 S-12」（编号可点）；没写明或不是受阻时不显示 */
export function BlockedOnLine({ issue, taskDependencies = true }: { issue: TeamIssue; taskDependencies?: boolean }) {
  const { t } = useTranslation('teamIssues');
  const navigate = useNavigate();
  const u = issue.unblock;
  if (!isBlocked(issue.status) || !u || (!taskDependencies && u.issues?.length)) return null;
  return (
    <div
      className="mt-2 flex min-w-0 items-center gap-1.5 rounded-md bg-[var(--error-bg)] px-2.5 py-1.5 text-13 text-[var(--error-fg)]"
      data-blocked-on
    >
      <Hourglass className="h-3.5 w-3.5 shrink-0" />
      {u.issues?.length ? (
        <div className="flex min-w-0 flex-wrap gap-x-3">
          {u.issues.map((blocker) => (
            <button key={blocker.issue_id} type="button" title={blocker.title}
              className="max-w-full truncate text-left hover:underline"
              onClick={() => navigate(teamPath(issue.space_id, `issues/${blocker.issue_id}`))}>
              {t('blocked.onIssue', { identifier: blocker.identifier })}
              {blocker.title && <span className="ml-1 text-[var(--text-secondary)]">{blocker.title}</span>}
            </button>
          ))}
        </div>
      ) : (
        <span className="min-w-0 whitespace-pre-wrap break-words">{unblockText(t, u)}</span>
      )}
    </div>
  );
}

export function AddBlockerDialog({ issue, onClose, onAdd }: {
  issue: TeamIssue;
  onClose: () => void;
  onAdd: (id: string) => void;
}) {
  const { t } = useTranslation('teamIssues');
  return (
    <IssuePickDialog open onOpenChange={(open) => !open && onClose()} title={t('blocked.addDependency')}
      spaceId={issue.space_id} excludeIds={[issue.id, ...(issue.unblock?.issues ?? []).map((item) => item.issue_id)]}
      hide={(item) => item.status_category === 'done' || item.status_category === 'closed'}
      onPick={(item) => onAdd(item.id)} />
  );
}

export function BlockersSection({ issue, onAdd, onRemove }: {
  issue: TeamIssue;
  onAdd: () => void;
  onRemove: (id: string) => void;
}) {
  const { t } = useTranslation('teamIssues');
  const catalog = useIssueCatalog();
  const navigate = useNavigate();
  const [open, setOpen] = useState(true);
  const blockers = issue.unblock?.issues ?? [];
  if (!isBlocked(issue.status) || issue.unblock?.owner_id) return null;
  return (
    <section aria-label={t('blocked.waiting')}>
      <SidebarSectionHeader title={t('blocked.waiting')} count={blockers.length} open={open}
        onToggle={() => setOpen((value) => !value)}
        actions={<Button size="xs" tone="quiet" aria-label={t('blocked.addDependency')} onClick={onAdd}><Plus size={14} /></Button>} />
      {open && blockers.map((blocker) => (
        <div key={blocker.issue_id} className="flex min-w-0 items-center gap-1 px-2">
          <button type="button" className="min-w-0 flex-1 truncate py-1.5 text-left text-xs hover:underline"
            title={blocker.title} onClick={() => navigate(teamPath(issue.space_id, `issues/${blocker.issue_id}`))}>
            {blocker.identifier} {blocker.title}
            <span className="ml-1 text-muted-foreground">{catalog.status(blocker.status)?.name}</span>
          </button>
          <Button size="xs" tone="quiet" aria-label={t('blocked.removeDependency', { id: blocker.identifier })}
            onClick={() => onRemove(blocker.issue_id)}><X size={13} /></Button>
        </div>
      ))}
    </section>
  );
}

/** 属性区「在等」一行的值：点开改等谁 / 做什么；等任务时点编号跳过去 */
export function BlockedOnField({ issue, onEdit }: { issue: TeamIssue; onEdit: () => void }) {
  const { t } = useTranslation('teamIssues');
  const u = issue.unblock;
  return (
    <PropertyButton
      icon={u?.owner_id ? <ActorAvatar name={u.owner_name ?? ''} type={u.owner_type} id={u.owner_id} hoverCard /> : undefined}
      label={u ? unblockText(t, u) : undefined}
      title={u ? unblockText(t, u) : undefined}
      placeholder={t('blocked.notSet')}
      onClick={onEdit}
    />
  );
}

/**
 * 「等谁 / 做什么」（都可不填）：两样都填了确认时带上 `unblock`，对方会收到通知；
 * 改成受阻时「跳过」= 照样标受阻、不写明。
 */
export function UnblockDialog({
  issue,
  open,
  onOpenChange,
  onConfirm,
  initialMode,
}: {
  issue: TeamIssue;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialMode?: 'owner' | 'issues';
  /** null = 不写明（或清掉已写的） */
  onConfirm: (unblock: ReturnType<typeof unblockPayload> | { issue_ids: string[] }) => void;
}) {
  const { t } = useTranslation('teamIssues');
  const catalog = useIssueCatalog();
  const current = issue.unblock?.owner_id ? issue.unblock : null;
  const [owner, setOwner] = useState<{ type: ActorType | null; id: string | null }>({ type: null, id: null });
  const [ask, setAsk] = useState('');
  const [blockers, setBlockers] = useState<IssueBlocker[]>([]);
  const [mode, setMode] = useState<'owner' | 'issues'>('owner');
  useEffect(() => {
    if (!open) return;
    setOwner({ type: (current?.owner_type as ActorType) ?? null, id: current?.owner_id ?? null });
    setAsk(current?.ask ?? '');
    setBlockers(issue.unblock?.issues ?? []);
    setMode(initialMode ?? (issue.unblock?.issues?.length ? 'issues' : 'owner'));
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  const payload = mode === 'owner' ? unblockPayload(owner, ask) : blockers.length ? { issue_ids: blockers.map((item) => item.issue_id) } : null;
  const partial = mode === 'owner' && !payload && Boolean(owner.id || ask.trim());
  const done = (value: typeof payload) => {
    onOpenChange(false);
    onConfirm(value);
  };
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          className="modal-panel fixed inset-x-0 top-[15vh] z-[10000] mx-auto flex h-fit w-[480px] max-w-[calc(100vw-32px)] flex-col gap-3 p-4"
          style={WINDOW_NO_DRAG_STYLE}
          aria-describedby={undefined}
        >
          <Dialog.Title className="text-sm font-medium">{t('blocked.dialogTitle', { id: issue.identifier })}</Dialog.Title>
          <div className="flex gap-2">
            <Button variant="secondary" size="sm" compact aria-pressed={mode === 'owner'} onClick={() => setMode('owner')}>{t('blocked.who')}</Button>
            <Button variant="secondary" size="sm" compact aria-pressed={mode === 'issues'} onClick={() => setMode('issues')}>{t('blocked.addDependency')}</Button>
          </div>
          {mode === 'issues' ? <>
            <div className="flex max-h-28 flex-wrap gap-1 overflow-y-auto">
              {blockers.map((item) => (
                <Button key={item.issue_id} variant="secondary" size="sm" compact
                  aria-label={t('blocked.removeDependency', { id: item.identifier })}
                  onClick={() => setBlockers((list) => list.filter((row) => row.issue_id !== item.issue_id))}>
                  {item.identifier}<X size={12} />
                </Button>
              ))}
            </div>
            {open && blockers.length < 50 && <IssueSearchList
              spaceId={issue.space_id}
              excludeIds={[issue.id, ...blockers.map((item) => item.issue_id)]}
              hide={(item) => item.status_category === 'done' || item.status_category === 'closed'}
              onPick={(item) => setBlockers((rows) => [...rows, { issue_id: item.id, identifier: item.identifier,
                title: item.title, status: item.status }])}
            />}
          </> : <>
          <div className="flex items-center gap-2">
            <span className="w-20 shrink-0 text-xs text-[var(--text-secondary)]">{t('blocked.who')}</span>
            <AssigneePicker
              type={owner.type}
              id={owner.id}
              squads={false}
              allowNone={false}
              ariaLabel={t('blocked.who')}
              onChange={(type, id) => setOwner({ type, id })}
              trigger={
                <PropertyButton
                  icon={owner.id ? <ActorAvatar name={catalog.actorName(owner.type, owner.id)} type={owner.type} id={owner.id} /> : undefined}
                  label={owner.id ? catalog.actorName(owner.type, owner.id) : undefined}
                  placeholder={t('blocked.whoPlaceholder')}
                />
              }
            />
          </div>
          <div className="flex items-start gap-2">
            <span className="w-20 shrink-0 pt-2 text-xs text-[var(--text-secondary)]">{t('blocked.ask')}</span>
            <Textarea
              aria-label={t('blocked.ask')}
              rows={3}
              className="flex-1"
              value={ask}
              placeholder={t('blocked.askPlaceholder')}
              onChange={setAsk}
            />
          </div>
          {partial && <p className="text-xs text-[var(--text-tertiary)]">{t('blocked.partial')}</p>}
          </>}
          <div className="flex justify-end gap-2">
            <Button variant="secondary" size="sm" compact onClick={() => done(null)}>
              {issue.unblock ? t('blocked.clear') : t('blocked.skip')}
            </Button>
            <Button variant="cta" size="sm" compact disabled={!payload} onClick={() => done(payload)}>
              {t('blocked.confirm')}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
