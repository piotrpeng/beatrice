/**
 * 任务侧栏「重复」区（照 Multica IssueDuplicateBanner / IssueDuplicatesSection）：
 * - 本任务是谁的重复：原任务一行（带原任务自己的状态），「不是重复」把状态改回 todo（服务端随之清掉标记）
 * - 哪些任务是本任务的重复：每行带提出人
 * 两样都没有时整区不显示。「标为重复…」入口在状态选择器底部（照 Multica StatusPicker），打开 {@link MarkDuplicateDialog}。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { useQuery } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { Collapse } from '@/components/ui/collapse';

import { teamPath } from '../../nav';
import { teamQueryClient } from '../../query/client';
import { issueDuplicatesOptions, type IssueDuplicates } from '../../query/issueDetail';
import { useIssueCatalog } from '../catalog';
import { StatusIcon } from '../icons';
import { ActorAvatar } from '../../avatar/ActorAvatar';
import type { TeamIssue } from '../types';
import { IssueSearchList } from './IssueSearchList';
import { SidebarSectionHeader } from './SidebarSectionHeader';

const EMPTY: IssueDuplicates = { duplicate_of: null, duplicates: [] };

export function DuplicatesSection({
  issue,
  onChange,
}: {
  issue: TeamIssue;
  /** 改本任务（由页面负责确认窗、乐观更新和冲突处理），返回保存后的任务 */
  onChange: (patch: Record<string, unknown>) => Promise<unknown> | void;
}) {
  const { t } = useTranslation('teamIssues');
  const navigate = useNavigate();
  const catalog = useIssueCatalog();
  const { data = EMPTY } = useQuery(issueDuplicatesOptions(issue.id), teamQueryClient);
  const [open, setOpen] = useState(true);

  const go = (id: string) => navigate(teamPath(issue.space_id, `issues/${id}`));
  const row = (other: TeamIssue, lead: ReactNode, bleed = true) => (
    <button
      key={other.id}
      type="button"
      className={cn(
        'group flex min-w-0 items-center gap-1.5 rounded-md px-2 py-1 text-left text-xs transition-colors hover:bg-[var(--surface-hover)]',
        bleed ? '-mx-2 w-[calc(100%+1rem)]' : 'w-full',
      )}
      onClick={() => go(other.id)}
    >
      {lead}
      <span className="shrink-0 text-[var(--text-secondary)]">{other.identifier}</span>
      <span className="min-w-0 truncate group-hover:text-[var(--text-primary)]">{other.title}</span>
    </button>
  );

  const { duplicate_of: original, duplicates } = data;
  if (!original && duplicates.length === 0) return null;
  return (
    <section aria-label={t('relations.duplicates')}>
      <SidebarSectionHeader
        title={t('relations.duplicates')}
        count={duplicates.length > 0 ? duplicates.length : undefined}
        open={open}
        onToggle={() => setOpen((v) => !v)}
      />
      <Collapse open={open}>
        <div className="pl-2">
          {original && (
            <div className="flex items-center gap-1" data-testid="duplicate-of">
              <span className="shrink-0 text-xs text-[var(--text-secondary)]">{t('relations.duplicateOf')}</span>
              <div className="min-w-0 flex-1">
                {row(original, <StatusIcon status={catalog.status(original.status)} category={original.status_category} />, false)}
              </div>
              <button
                type="button"
                className="h-6 shrink-0 rounded-md px-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                onClick={() => void onChange({ status: 'todo' })}
              >
                {t('relations.unmark')}
              </button>
            </div>
          )}
          {duplicates.map((d) =>
            row(d, <ActorAvatar name={catalog.actorName(d.creator_type, d.creator_id) || '?'} type={d.creator_type} id={d.creator_id} hoverCard />),
          )}
        </div>
      </Collapse>
    </section>
  );
}

/** 照 Multica MarkDuplicateIssueModal：搜原任务，选中后 PATCH duplicate_of_issue_id（服务端同时改成 cancelled）。 */
export function MarkDuplicateDialog(props: {
  issue: TeamIssue;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPick: (original: TeamIssue) => void | Promise<TeamIssue | null>;
}) {
  const { t } = useTranslation('teamIssues');
  const { issue, onPick, ...rest } = props;
  return (
    <IssuePickDialog
      {...rest}
      spaceId={issue.space_id}
      excludeIds={[issue.id]}
      title={t('relations.markDuplicate')}
      onPick={async (original) => {
        const saved = await onPick(original);
        if (saved && saved.duplicate_of?.id === original.id) {
          toast.success(t('relations.markDuplicateSaved', { identifier: original.identifier }));
        }
      }}
    />
  );
}

/** 选一个任务的弹窗（标为重复、设置父任务、添加子任务、项目里添加已有任务共用）：按编号或标题搜本空间的任务，`excludeIds` 和 `hide` 命中的不列。 */
export function IssuePickDialog({
  spaceId,
  excludeIds,
  hide,
  open,
  onOpenChange,
  onPick,
  title,
}: {
  spaceId: string;
  excludeIds: string[];
  hide?: (issue: TeamIssue) => boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPick: (picked: TeamIssue) => void;
  title: string;
}) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          className="modal-panel fixed inset-x-0 top-[15vh] z-[10000] mx-auto h-fit w-[480px] max-w-[calc(100vw-32px)] p-3"
          style={WINDOW_NO_DRAG_STYLE}
          aria-describedby={undefined}
        >
          <Dialog.Title className="mb-2 text-sm font-medium">{title}</Dialog.Title>
          {open && (
            <IssueSearchList
              spaceId={spaceId}
              excludeIds={excludeIds}
              hide={hide}
              onPick={(o) => {
                onOpenChange(false);
                onPick(o);
              }}
            />
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
