/**
 * GitContextBadge — 会话顶栏的 git 上下文徽标(session-git-pr-context)。
 *
 * 组成:
 *   - 分支 chip:GitBranch 图标 + 分支名(detached 显示短 sha)。可信 HEAD
 *     (telemetry/worktree/remote)走 GitBranchSwitcher,与审查工具栏共用切分支;
 *     PR 源分支 / working_dir 兜底仍只读。HEAD 变化由 useSessionGitContext 刷新。
 *   - PR / MR chip:手动关联优先。点击打开详情，支持复制和打开网页。
 *
 * PR 状态视觉:用 lucide 图标形状区分四态(色弱友好),颜色只用已注册 token:
 *   open   GitPullRequest        --diff-add-fg(语义绿,规则 16 豁免色)
 *   draft  GitPullRequestDraft   --text-tertiary
 *   merged GitMerge              --focus-ring(语义蓝;项目无紫 token,不为此新增)
 *   closed GitPullRequestClosed  --error-fg(语义红)
 *   未知(no-token / 查询失败)    GitPullRequest + --text-tertiary,tooltip 给提示
 */
// Modified by the Kwork project.

import { isDialogueSession } from '@/lib/sessionKind';
import { useEffect, useRef, useState } from 'react';
import { GitBranch, GitPullRequest, MessageSquare } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { Tooltip } from '@/components/ui/tooltip';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Button } from '@/components/ui/button';
import { toast } from '@/lib/toast';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import type { Session } from '@/lib/ccAgent.types';
import type { PrStatusKind, PrStatusResult, SessionPrRef } from '@/lib/gitContext.types';
import { useSessionGitContext } from '@/hooks/useSessionGitContext';
import { prNumberLabel, prStatusKey, MAX_STATUS_QUERIES } from '@/lib/prStatus';
import { GitBranchSwitcher } from '@/features/git/GitBranchSwitcher';
import { PR_STATUS_COLOR, PR_STATUS_ICON, pickBranchLabel } from './gitContextPrVisuals';
import { isTrustedGitHeadSource } from '@/features/git/gitBranchSwitcherLogic';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';

async function allSessionPrsMerged(
  sessionId: string,
  isCurrent: () => boolean,
  openMr?: { url: string; result: Promise<PrStatusResult | undefined> },
): Promise<boolean> {
  const api = window.electronAPI.gitContext;
  try {
    const refs = await api.listPrRefs(sessionId);
    if (!refs.length) return false;
    for (let start = 0; start < refs.length; start += MAX_STATUS_QUERIES) {
      if (!isCurrent()) return false;
      const batch = refs.slice(start, start + MAX_STATUS_QUERIES);
      const result = await Promise.all(batch.map(async (ref) => {
        if (ref.provider === 'gitlab') {
          return openMr?.url === ref.url
            ? openMr.result
            : api.getGitLabMrDetails({ sessionId, url: ref.url });
        }
        const statuses = await api.getPrStatuses([{ owner: ref.owner, repo: ref.repo, prNumber: ref.prNumber }]);
        return statuses.find((status) => prStatusKey(status) === prStatusKey(ref));
      }));
      if (result.some((status) => !status?.ok || status.status !== 'merged')) return false;
    }
    return isCurrent();
  } catch {
    return false;
  }
}

export function GitContextBadge({ session, onArchive }: { session: Session; onArchive?: () => Promise<void> }) {
  const { t } = useTranslation();
  const { head, branchSource, prRefs, prStatuses, refreshHead } = useSessionGitContext(session);

  if (!head && prRefs.length === 0) return null;

  // 工作目录 HEAD 的可读分支名(branch 名 / detached 短 sha)。
  const localBranch =
    head?.kind === 'branch'
      ? head.branch
      : head?.kind === 'detached'
        ? `${t('ccAgent.gitContext.detached')} ${head.shortSha}`
        : null;
  // 最近一条 PR(lastSeenAt 降序)的源分支(head.ref);worktree 已删时兜底分支。
  const mostRecentPr = prRefs[0];
  const mostRecentPrStatus = mostRecentPr ? prStatuses.get(prStatusKey(mostRecentPr)) : undefined;
  const prBranch = mostRecentPrStatus?.ok ? mostRecentPrStatus.branch : null;
  // 优先级:遥测/worktree 真实目录分支(可信)→ PR 源分支 → working_dir 兜底
  //(仅在无 PR 引用时;有 PR 则宁可留空也不退回共享分支冒充)。
  const branchLabel = pickBranchLabel({
    localBranch,
    prBranch,
    branchSource,
    hasPrRefs: prRefs.length > 0,
  });

  return (
    <div className="ml-1.5 flex min-w-0 shrink items-center gap-1">
      {branchLabel && (
        isTrustedGitHeadSource(branchSource) ? (
          <GitBranchSwitcher
            sessionId={session.id}
            label={branchLabel}
            isDialogue={isDialogueSession(session)}
            remoteHostId={session.remoteHostId}
            deviceLinkDeviceId={session.deviceLinkDeviceId}
            compact
            triggerClassName="text-[var(--cmd-palette-item-meta)]"
            onSwitched={() => refreshHead()}
          />
        ) : (
          <Tooltip.Root>
            <Tooltip.Trigger asChild>
              <span
                className={cn(
                  'inline-flex min-w-0 max-w-44 items-center gap-1 rounded-md px-1.5 py-0.5',
                  'text-xs text-[var(--cmd-palette-item-meta)]',
                )}
                aria-label={t('ccAgent.gitContext.branchAria', { branch: branchLabel })}
              >
                <GitBranch size={12} strokeWidth={1.5} className="shrink-0" />
                <span className="truncate">{branchLabel}</span>
              </span>
            </Tooltip.Trigger>
            <Tooltip.Content side="bottom" variant="mono">
              {t('ccAgent.gitContext.branchTooltip', { branch: branchLabel })}
            </Tooltip.Content>
          </Tooltip.Root>
        )
      )}

      {prRefs.slice(0, MAX_STATUS_QUERIES).map((ref) => (
        <PrChip
          key={`${session.id}:${ref.id}`}
          prRef={ref}
          status={prStatuses.get(prStatusKey(ref))}
          refIdentity={prRefs.map(prStatusKey).join('\n')}
          onArchive={onArchive}
        />
      ))}
    </div>
  );
}

function PrChip({ prRef, status: githubStatus, refIdentity, onArchive }: {
  prRef: SessionPrRef;
  status: PrStatusResult | undefined;
  refIdentity: string;
  onArchive?: () => Promise<void>;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [mrStatus, setMrStatus] = useState<PrStatusResult>();
  const [loading, setLoading] = useState(false);
  const [archiveReady, setArchiveReady] = useState<string | null>(null);
  const [checkingArchive, setCheckingArchive] = useState(false);
  const currentRef = useRef<string | null>(null);
  const gitlab = prRef.provider === 'gitlab';
  const canArchive = Boolean(onArchive);
  currentRef.current = open && canArchive ? refIdentity : null;
  useEffect(() => () => { currentRef.current = null; }, []);
  useEffect(() => {
    setArchiveReady(null);
    if (!open) return;
    let cancelled = false;
    const owner = getDataOwnerGeneration();
    const isCurrent = () => !cancelled && isDataOwnerGenerationCurrent(owner);
    const details = gitlab ? window.electronAPI.gitContext.getGitLabMrDetails({
      sessionId: prRef.sessionId, url: prRef.url,
    }).catch(() => undefined) : undefined;
    if (details) {
      setLoading(true);
      void details.then((detail) => {
        if (isCurrent()) {
          setMrStatus(detail);
          setLoading(false);
        }
      });
    }
    if (canArchive) {
      void allSessionPrsMerged(prRef.sessionId, isCurrent,
        details ? { url: prRef.url, result: details } : undefined).then((merged) => {
        if (isCurrent()) setArchiveReady(merged ? refIdentity : null);
      });
    }
    return () => { cancelled = true; };
  }, [canArchive, gitlab, open, prRef.sessionId, prRef.url, refIdentity]);

  async function archiveTask() {
    if (!onArchive || checkingArchive || archiveReady !== refIdentity) return;
    const owner = getDataOwnerGeneration();
    setCheckingArchive(true);
    try {
      if (!await allSessionPrsMerged(prRef.sessionId,
        () => isDataOwnerGenerationCurrent(owner) && currentRef.current === refIdentity)) {
        setArchiveReady(null);
        return;
      }
      setOpen(false);
      await onArchive();
    } catch {
      toast.error(t('ccAgent.sidebar.archiveFailed'));
    } finally {
      setCheckingArchive(false);
    }
  }

  const status = gitlab ? mrStatus : githubStatus;
  const numberLabel = prNumberLabel(prRef);

  const kind: PrStatusKind | null = status?.ok ? status.status : null;
  const Icon = kind ? PR_STATUS_ICON[kind] : GitPullRequest;
  const color = kind ? PR_STATUS_COLOR[kind] : 'var(--text-tertiary)';

  const statusLine = kind
    ? t(`ccAgent.gitContext.pr.status.${kind}`)
    : !gitlab && status && !status.ok && status.reason === 'no-token'
      ? t('ccAgent.gitContext.pr.needsToken')
      : t('ccAgent.gitContext.pr.statusUnknown');

  // 未解决 review thread 数:>0 才显示;GraphQL 拿不到(null)时整个信号隐藏。
  const unresolved = status?.ok && status.unresolvedCount ? status.unresolvedCount : 0;

  const openLink = () => {
    void window.electronAPI.openExternal(prRef.url).then((result) => {
      if (!result.success) toast.error(t('chat.markdownRenderer.openLinkFailed'));
    }).catch(() => toast.error(t('chat.markdownRenderer.openLinkFailed')));
  };
  const copyLink = () => {
    void navigator.clipboard.writeText(prRef.url)
      .then(() => toast.success(t('chat.markdownRenderer.linkCopied')))
      .catch(() => toast.error(t('chat.media.copyFailed')));
  };
  const remove = () => {
    void window.electronAPI.gitContext.setManualPrRef({ sessionId: prRef.sessionId, url: prRef.url, added: false })
      .then(() => setOpen(false))
      .catch(() => toast.error(t('ccAgent.gitContext.pr.updateFailed')));
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          onClick={(event) => {
            if (!open) return;
            event.preventDefault();
            setOpen(false);
            openLink();
          }}
          data-manual-pr-ref={prRef.manual ? '' : undefined}
          aria-label={t('ccAgent.gitContext.pr.detailsAria', { number: numberLabel })}
          style={WINDOW_NO_DRAG_STYLE}
          className={cn(
            'inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5',
            'text-xs text-[var(--cmd-palette-item-meta)]',
            'hover:bg-titlebar-button-hover hover:text-foreground',
            'transition-colors focus-visible:outline-none',
          )}
        >
          <Icon size={12} strokeWidth={1.5} className="shrink-0" style={{ color }} />
          <span>{numberLabel}</span>
          {unresolved > 0 && (
            <span
              className="inline-flex items-center gap-0.5 text-10 font-medium leading-none"
              style={{ color: 'var(--status-bar-accent)' }}
              aria-label={t('ccAgent.gitContext.pr.unresolved', { count: unresolved })}
            >
              <MessageSquare size={9} strokeWidth={2} className="shrink-0" />
              {unresolved > 99 ? '99+' : unresolved}
            </span>
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent side="bottom" align="start" className="flex flex-col gap-2 p-3">
          <div className="text-13 font-medium [overflow-wrap:anywhere]">
            {status?.ok ? status.title : `${prRef.owner}/${prRef.repo} ${numberLabel}`}
          </div>
          {status?.ok && (
            <div className="text-12 text-[var(--text-secondary)] [overflow-wrap:anywhere]">
              {prRef.owner}/{prRef.repo} {numberLabel}{status.branch ? ` · ${status.branch}` : ''}
            </div>
          )}
          <div className="text-12 text-[var(--text-secondary)]" aria-live="polite">
            {loading ? t('ccAgent.gitContext.pr.loadingDetails') : statusLine}
          </div>
          {unresolved > 0 && (
            <div className="text-12">{t('ccAgent.gitContext.pr.unresolved', { count: unresolved })}</div>
          )}
          <div className="flex flex-wrap items-center gap-1">
            <Button size="sm" variant="secondary" onClick={openLink}>{t('chat.markdownRenderer.openInDefaultBrowser')}</Button>
            <Button size="sm" variant="secondary" tone="quiet" onClick={copyLink}>{t('chat.markdownRenderer.copyLink')}</Button>
            {prRef.manual && <Button size="sm" variant="secondary" tone="quiet" onClick={remove}>{t('ccAgent.gitContext.pr.removeFromHeader')}</Button>}
            {onArchive && archiveReady === refIdentity && (
              <Button size="sm" variant="secondary" tone="quiet" disabled={checkingArchive} onClick={() => void archiveTask()}>
                {t('ccAgent.sidebar.confirmArchive.confirm')}
              </Button>
            )}
          </div>
      </PopoverContent>
    </Popover>
  );
}
