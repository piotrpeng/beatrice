/**
 * 从评论创建子任务的来源快照（照 Multica source-context-preview / -viewer / -content / -comment-list）：
 * - SourceContextPreviewCard：新建弹窗里一行「来自 UX-1 的上下文 · 任务描述 + N 条评论 · 作者」，点开看快照
 * - SourceContextBadge：子任务标题下一行「属于父任务 UX-1 …」，来源变了标「来源有更新」，「上下文快照 ›」打开查看器：
 *   捕获时的任务描述和讨论，捕获后新增 / 修改 / 删除的评论标出来，作者改名、离开、归档写清；来源评论还在时可跳过去
 * 快照里的附件直接引用 blob，来源那边摘掉、删掉后照样能打开。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { AlertTriangle, ChevronRight, LocateFixed, Maximize2, Minimize2, RefreshCw } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';
import { Collapse } from '@/components/ui/collapse';

import { TeamTip } from '../../components/TeamTip';
import { decodeTeamError } from '../../api';
import { teamPath, useTeamSpaceId } from '../../nav';
import { AttachmentCards } from '../attachments';
import { useIssueCatalog } from '../catalog';
import { DIALOG_ICON_BUTTON, DialogHeader } from '../DialogHeader';
import { StatusIcon } from '../icons';
import { TeamMarkdown } from '../mentions';
import type {
  IssueSourceContext,
  SourceContextAttachment,
  SourceContextCommentSnapshot,
  SourceContextIssueSnapshot,
  SourceContextPreview,
  TeamAttachment,
  TeamIssue,
} from '../types';
import { CHEVRON_MOTION } from '../../components/motion';

/** 单列成卡片的附件：从正文嵌入的已经在正文原位显示（Multica 的来源上下文只渲染正文，也不单列） */
const asAttachments = (items: SourceContextAttachment[]): TeamAttachment[] =>
  items.filter((a) => !a.embedded).map((a) => ({ ...a, issue_id: null, comment_id: null, uploader_type: '', uploader_id: '' }));

/** 预览失败的原因（照 Multica useSourceContextFailureMessage）；删了的来源不给「刷新」 */
export function useSourceContextFailure(): (error: unknown) => { message: string; retry: boolean } {
  const { t } = useTranslation('teamIssues');
  return (error) => {
    const err = decodeTeamError(error);
    if (err.code === 'anchor_comment_deleted') return { message: t('sourceContext.previewAnchorDeleted'), retry: false };
    if (err.code === 'source_issue_deleted') return { message: t('sourceContext.previewIssueDeleted'), retry: false };
    if (err.code === 'source_context_changed') return { message: t('sourceContext.errorSourceChanged'), retry: true };
    if (err.code !== 'source_context_too_large') return { message: t('sourceContext.previewFailed'), retry: true };
    const limits = ((err.data as { limits?: Record<string, number> } | undefined)?.limits ?? {}) as Record<string, number>;
    const parts = [
      limits.comment_count > 256 && t('sourceContext.errorCommentLimit', { n: limits.comment_count }),
      limits.text_bytes > 1024 * 1024 && t('sourceContext.errorTextLimit', { size: limits.text_bytes }),
      limits.attachment_count > 100 && t('sourceContext.errorAttachmentCountLimit', { n: limits.attachment_count }),
      limits.attachment_bytes > 500 * 1024 * 1024 && t('sourceContext.errorAttachmentSizeLimit', { size: limits.attachment_bytes }),
    ].filter(Boolean);
    return { message: parts.join(' ') || t('sourceContext.errorTooLarge'), retry: false };
  };
}

type ChangeKind = 'added' | 'changed' | 'deleted';

/** 来源任务（标题 + 描述 + 描述附件）和捕获的讨论，预览和查看器共用 */
function SourceContextContent({
  sourceIssue,
  comments,
  anchorCommentId,
  titleSuffix,
  authorLabel,
  changed = [],
  added = [],
  removed = [],
}: {
  sourceIssue: SourceContextIssueSnapshot;
  comments: SourceContextCommentSnapshot[];
  anchorCommentId: string;
  titleSuffix?: string;
  authorLabel?: (c: SourceContextCommentSnapshot) => string;
  changed?: string[];
  added?: SourceContextCommentSnapshot[];
  removed?: string[];
}) {
  const { t } = useTranslation('teamIssues');
  const captured = new Set(comments.map((c) => c.id));
  const addedOnly = added.filter((c) => !captured.has(c.id));
  const addedIds = new Set(addedOnly.map((c) => c.id));
  const display = [...comments, ...addedOnly].sort((a, b) =>
    a.created_at !== b.created_at ? (a.created_at < b.created_at ? -1 : 1) : a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );
  const kindOf = (id: string): ChangeKind | null =>
    removed.includes(id) ? 'deleted' : addedIds.has(id) ? 'added' : changed.includes(id) ? 'changed' : null;
  const name = (c: SourceContextCommentSnapshot) =>
    c.author.type === 'system' ? t('activity.system') : addedIds.has(c.id) ? c.author.name : (authorLabel?.(c) ?? c.author.name);
  return (
    <div className="space-y-6" data-source-context-content>
      <section className="space-y-2">
        <h3 className="break-words text-sm font-semibold">
          {sourceIssue.identifier} · {sourceIssue.title}
          {titleSuffix}
        </h3>
        {sourceIssue.description && <TeamMarkdown content={sourceIssue.description} />}
        <AttachmentCards attachments={asAttachments(sourceIssue.attachments)} />
      </section>
      <ol className="space-y-3" aria-label={t('sourceContext.threadHistory')}>
        {display.map((c) => {
          const kind = kindOf(c.id);
          return (
            <li key={c.id} className="border-l-2 border-[var(--border-default)] pl-3" data-source-comment={c.id}>
              <div
                className={cn(
                  kind && '-my-1 -mr-2 rounded-md px-2 py-1.5',
                  kind === 'added' && 'bg-[var(--diff-add-bg)]',
                  kind === 'changed' && 'bg-[var(--warning-bg-soft)]',
                  kind === 'deleted' && 'bg-[var(--error-bg)]',
                )}
                data-change-kind={kind ?? undefined}
              >
                <div className="flex min-w-0 items-center gap-2 text-xs font-medium text-[var(--text-secondary)]">
                  <span className="truncate">{name(c)}</span>
                  {c.id === anchorCommentId && (
                    <span className="shrink-0 rounded bg-[var(--surface-chip)] px-1.5 py-0.5 text-[var(--text-primary)]">
                      {t('sourceContext.sourceComment')}
                    </span>
                  )}
                  {kind && <span className="shrink-0 text-[var(--text-tertiary)]">{t(`sourceContext.commentChange.${kind}`)}</span>}
                </div>
                <div className="mt-1 break-words">
                  {c.deleted ? (
                    <p className="text-sm italic text-[var(--text-tertiary)]">{t('comment.deleted')}</p>
                  ) : (
                    <TeamMarkdown content={c.content} />
                  )}
                  <AttachmentCards attachments={asAttachments(c.attachments)} />
                </div>
              </div>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

/** 新建弹窗里的来源预览（照 Multica SourceContextPreviewCard） */
export function SourceContextPreviewCard({
  preview,
  loading,
  error,
  onRetry,
}: {
  preview: SourceContextPreview | null;
  loading: boolean;
  error: unknown;
  onRetry: () => void;
}) {
  const { t } = useTranslation('teamIssues');
  const failure = useSourceContextFailure();
  const [expanded, setExpanded] = useState(false);
  if (loading) {
    return (
      <div className="mx-6 mb-2 flex shrink-0 items-center gap-2 rounded-md border border-[var(--border-default)] px-3 py-2 text-xs text-[var(--text-secondary)]" role="status">
        <Spinner size={14} aria-hidden />
        {t('sourceContext.previewLoading')}
      </div>
    );
  }
  if (!preview) {
    const { message, retry } = failure(error);
    return (
      <div className="mx-6 mb-2 flex shrink-0 items-center justify-between gap-3 rounded-md border border-[var(--error-fg)] px-3 py-2 text-xs" role="alert">
        <span className="min-w-0 break-words">{message}</span>
        {retry && (
          <button type="button" className="flex shrink-0 items-center gap-1 rounded-md px-2 py-1 hover:bg-[var(--surface-hover)]" onClick={onRetry}>
            <RefreshCw className="h-3.5 w-3.5" aria-hidden />
            {t('sourceContext.refresh')}
          </button>
        )}
      </div>
    );
  }
  const anchor = preview.comment_thread.find((c) => c.id === preview.anchor_comment_id);
  return (
    <div className="mx-6 mb-2 shrink-0 overflow-hidden rounded-md border border-[var(--border-default)] bg-[var(--surface-hover-soft)]" data-source-context-preview>
      <button
        type="button"
        aria-expanded={expanded}
        className="flex w-full min-w-0 items-center gap-2 px-3 py-2 text-left text-xs hover:bg-[var(--surface-hover)]"
        onClick={() => setExpanded((v) => !v)}
      >
        <ChevronRight className={cn('h-3.5 w-3.5 shrink-0', CHEVRON_MOTION, expanded && 'rotate-90')} aria-hidden />
        <span className="min-w-0 truncate font-medium">
          {t('sourceContext.previewSummary', { identifier: preview.source_issue.identifier, count: preview.comment_thread.length })}
        </span>
        {anchor?.author.name && <span className="truncate text-[var(--text-secondary)]">· {anchor.author.name}</span>}
      </button>
      <Collapse open={expanded}>
        <div className="max-h-72 overflow-y-auto border-t border-[var(--border-default)] px-3 py-3">
          <SourceContextContent
            sourceIssue={preview.source_issue}
            comments={preview.comment_thread}
            anchorCommentId={preview.anchor_comment_id}
          />
        </div>
      </Collapse>
    </div>
  );
}

/** 子任务标题下的来源条 + 快照查看器（照 Multica SourceContextBadge） */
export function SourceContextBadge({ context, parent }: { context: IssueSourceContext; parent: TeamIssue | null }) {
  const { t, i18n } = useTranslation('teamIssues');
  const catalog = useIssueCatalog();
  const spaceId = useTeamSpaceId();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [wide, setWide] = useState(false);
  const snap = context.snapshot;
  const deleted = context.source_issue_state === 'deleted';
  const stateLabel = deleted
    ? t('sourceContext.issueDeleted')
    : context.display_state === 'unavailable'
      ? t('sourceContext.summaryUnavailable')
      : context.display_state !== 'unchanged'
        ? t('sourceContext.summaryChanged')
        : null;
  const fileChanges = context.change_details.description_attachment_changes;
  const subjects = context.change_reasons
    .filter((r) => r !== 'issue_description_attachments' || fileChanges.length === 0)
    .map((r) => t(`sourceContext.changeSubject.${r}`));
  const filesAdded = fileChanges.filter((c) => c.kind === 'added').map((c) => c.filename);
  const filesRemoved = fileChanges.filter((c) => c.kind === 'removed').map((c) => c.filename);
  const authorLabel = (c: SourceContextCommentSnapshot) => {
    const s = context.source_author_state.find((x) => x.type === c.author.type && x.id === c.author.id);
    const captured = c.author.name;
    if (!s || s.state === 'unavailable') return t('sourceContext.authorAtCapture', { name: captured });
    const renamed = s.current_name && s.current_name !== captured ? t('sourceContext.authorRenamed', { captured, current: s.current_name }) : '';
    if (s.state === 'archived') return `${renamed || captured} · ${t('sourceContext.authorArchived')}`;
    if (s.state === 'deleted_agent') return `${captured} · ${t('sourceContext.authorDeletedAgent')}`;
    if (s.state === 'no_longer_in_workspace') return `${captured} · ${t('sourceContext.authorLeft')}`;
    return renamed || captured;
  };
  const current = context.current_source;
  const canOpen = context.anchor_comment_state === 'available' && context.can_open_current_source && current;
  const originId = parent?.identifier ?? snap.source_issue.identifier;
  const originTitle = parent?.title ?? snap.source_issue.title;
  return (
    <>
      <div
        className="mt-2 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-[var(--border-default)] bg-[var(--surface-hover-soft)] px-2.5 py-1.5 text-xs"
        data-source-context-summary
      >
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <span className="shrink-0 text-[var(--text-secondary)]">{parent ? t('sourceContext.subIssueOf') : t('sourceContext.createdFrom')}</span>
          {parent ? (
            <button
              type="button"
              className="flex min-w-0 items-center gap-1.5 font-medium hover:underline"
              onClick={() => navigate(teamPath(spaceId, `issues/${parent.id}`))}
            >
              <StatusIcon status={catalog.status(parent.status)} className="h-3.5 w-3.5 shrink-0" />
              <span className="shrink-0 tabular-nums">{originId}</span>
              <span className="truncate text-[var(--text-secondary)]">{originTitle}</span>
            </button>
          ) : (
            <span className="flex min-w-0 items-center gap-1.5 font-medium">
              <span className="shrink-0 tabular-nums">{originId}</span>
              <span className="truncate text-[var(--text-secondary)]">{originTitle}</span>
            </span>
          )}
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {stateLabel && (
            <span className={cn('font-medium', deleted ? 'text-[var(--error-fg)]' : 'text-[var(--warning-fg)]')} role="status">
              {stateLabel}
            </span>
          )}
          <button
            type="button"
            className="flex h-6 items-center gap-0.5 rounded-md px-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
            onClick={() => setOpen(true)}
          >
            {t('sourceContext.contextSnapshot')}
            <ChevronRight className="h-3.5 w-3.5" aria-hidden />
          </button>
        </div>
      </div>
      <Dialog.Root open={open} onOpenChange={setOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
          <Dialog.Content
            className={cn(
              'modal-panel fixed inset-0 z-[10000] m-auto flex max-w-[calc(100vw-32px)] flex-col',
              wide ? 'h-[calc(100vh-32px)] w-[calc(100vw-32px)]' : 'h-[min(82vh,56rem)] w-[860px]',
            )}
            style={WINDOW_NO_DRAG_STYLE}
            aria-describedby={undefined}
          >
            <DialogHeader
              title={t('sourceContext.viewerTitle')}
              subtitle={`${t('sourceContext.agentReceived')} · ${new Date(context.captured_at).toLocaleString(i18n.language)}`}
              extra={
                <>
                  <TeamTip text={wide ? t('sourceContext.viewerRestore') : t('sourceContext.viewerExpand')}>
                    <button
                      type="button"
                      aria-label={wide ? t('sourceContext.viewerRestore') : t('sourceContext.viewerExpand')}
                      aria-pressed={wide}
                      className={DIALOG_ICON_BUTTON}
                      onClick={() => setWide((v) => !v)}
                    >
                      {wide ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
                    </button>
                  </TeamTip>
                  {canOpen && (
                    <TeamTip text={t('sourceContext.openCurrent')}>
                      <button
                        type="button"
                        aria-label={t('sourceContext.openCurrent')}
                        className={DIALOG_ICON_BUTTON}
                        onClick={() => {
                          setOpen(false);
                          navigate(teamPath(spaceId, `issues/${current.issue_id}?comment=${encodeURIComponent(current.anchor_comment_id)}`));
                        }}
                      >
                        <LocateFixed size={15} />
                      </button>
                    </TeamTip>
                  )}
                </>
              }
            />
            <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-6 pb-5">
              {context.display_state !== 'unchanged' && (
                <div className="flex gap-2 rounded-md border border-[var(--warning-accent)] bg-[var(--warning-bg-soft)] p-3 text-xs" data-source-context-changes>
                  <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden />
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <p className="break-words font-medium" role="status">
                      {deleted
                        ? t('sourceContext.issueDeletedAfterCapture')
                        : context.display_state === 'unavailable'
                          ? t('sourceContext.sourceCheckFailed')
                          : t('sourceContext.sourceChanged')}
                      {!deleted && subjects.length > 0 && (
                        <span className="font-normal text-[var(--text-secondary)]"> {t('sourceContext.changed')}{subjects.join(' · ')}</span>
                      )}
                    </p>
                    {!deleted && filesAdded.length > 0 && (
                      <p className="break-words text-[var(--text-secondary)]">{t('sourceContext.filesAdded', { names: filesAdded.join(', ') })}</p>
                    )}
                    {!deleted && filesRemoved.length > 0 && (
                      <p className="break-words text-[var(--text-secondary)]">{t('sourceContext.filesRemoved', { names: filesRemoved.join(', ') })}</p>
                    )}
                    {context.display_state === 'unavailable' && <p className="text-[var(--text-secondary)]">{t('sourceContext.capturedStillAvailable')}</p>}
                  </div>
                </div>
              )}
              <SourceContextContent
                sourceIssue={snap.source_issue}
                comments={snap.comment_thread}
                anchorCommentId={snap.anchor_comment_id}
                titleSuffix={
                  current && current.identifier !== snap.source_issue.identifier
                    ? ` · ${t('sourceContext.identifierNow', { identifier: current.identifier })}`
                    : undefined
                }
                authorLabel={authorLabel}
                changed={context.change_details.changed_comment_ids}
                added={context.change_details.added_comments}
                removed={context.change_details.removed_comment_ids}
              />
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}
