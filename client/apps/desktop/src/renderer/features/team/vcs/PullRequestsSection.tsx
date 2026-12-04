/**
 * 任务侧栏「合并请求」区（照 Multica pull-requests-section / pull-request-list）：关联的 GitLab MR，
 * 合并后会把任务改成什么，以及两个例外——粘贴 MR 链接手动关联、此任务合并后不改状态。
 * 行上 ⋯ 移除关联（之后不再自动关联回来）：移除后提示「已移除 !N」带「撤销」（重新关联）；若因此其余 MR 都已合并、任务被改了状态，提示改成说明新状态、不给撤销（照 Multica）。空间设置·代码里关了「MR 侧栏」（vcs_pr_sidebar）整块不显示。收到本任务相关的 `pull_request:*`、本任务的 `issue:updated` 或
 * `reset` 时由实时层失效重取（数据在 `issueDetailKeys.pullRequests` 缓存里）。
 */
import { useQuery } from '@tanstack/react-query';
import { CircleSlash, FileDiff, MoreHorizontal, Plus, RotateCcw, Settings, Unlink } from 'lucide-react';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { TeamApiError, teamApi } from '../api';
import { teamSettingsPath, useTeamSpaceId } from '../nav';
import { refreshTeamQueries, teamQueryClient } from '../query/client';
import { issueListKeys } from '../query/queries';
import { issueDetailKeys, issuePullRequestsOptions } from '../query/issueDetail';
import { SidebarSectionHeader } from '../issues/detail/SidebarSectionHeader';
import { useSpace } from '../spaces/useSpace';
import { PullRequestDiffDialog } from './PullRequestDiffDialog';
import type { AutoComplete, CiState, IssuePullRequests, MergeStatus, PullRequestState, TeamPullRequest } from './types';
import { listRowState } from '../components/listRow';
import { STATE } from '../stateColors';
import { TOAST_ACTION_MS, TOAST_READ_MS } from '../components/motion';

const STATE_CLASS: Record<PullRequestState, string> = {
  open: 'bg-[var(--surface-chip)] text-[var(--text-primary)]',
  draft: 'bg-[var(--surface-chip)] text-[var(--text-tertiary)]',
  merged: 'bg-[var(--accent-cta-bg)] text-[var(--accent-pure-cta-fg)]',
  closed: 'bg-[var(--error-bg)] text-[var(--error-fg)]',
};

const CI_CLASS: Record<Exclude<CiState, ''>, string> = {
  passed: 'bg-[var(--accent-cta-bg)]',
  failed: 'bg-[var(--error-fg)]',
  pending: 'bg-[var(--warning-fg)]',
};

/** 状态六色表（ADR-0037）：能合是做好了、冲突是出问题、落后 / 被挡是等别的 */
const MERGE_CLASS: Record<Exclude<MergeStatus, ''>, string> = {
  mergeable: STATE.green.text,
  conflict: STATE.red.text,
  behind: STATE.gray.text,
  blocked: STATE.gray.text,
};

const iconButton =
  'flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]';

/** 合并后这个任务已经没有可改的了：移除 MR 让这两种状态出现，就说明任务被改成了目标状态 */
const SETTLED = new Set(['terminal', 'at_target']);

function openExternal(url: string) {
  if (url) void window.electronAPI.openExternal(url);
}

export function PullRequestsSection({ issueId, identifier }: { issueId: string; identifier: string }) {
  const { t } = useTranslation('teamVcs');
  const { data = null } = useQuery(issuePullRequestsOptions(issueId), teamQueryClient);
  const [open, setOpen] = useState(true);
  const base = `/team/v1/issues/${encodeURIComponent(issueId)}`;
  const spaceId = useTeamSpaceId();
  const setData = (next: IssuePullRequests) => {
    teamQueryClient.setQueryData<IssuePullRequests>(issueDetailKeys.pullRequests(issueId), next);
    if (spaceId) void refreshTeamQueries({ queryKey: issueListKeys.all(spaceId) });
  };

  const act = async (run: () => Promise<IssuePullRequests>, failed: string) => {
    try {
      setData(await run());
    } catch {
      toast.error(failed);
    }
  };

  /** 取消关联在途的 PR：连点第二下会 404 并误报失败 */
  const unlinking = useRef(new Set<string>());
  const unlink = async (pr: TeamPullRequest) => {
    if (unlinking.current.has(pr.id)) return;
    unlinking.current.add(pr.id);
    const before = data?.auto_complete.state;
    let after: IssuePullRequests;
    try {
      after = await teamApi.del<IssuePullRequests>(`${base}/pull-requests/${encodeURIComponent(pr.id)}`);
    } catch {
      return toast.error(t('pr.unlinkFailed'));
    } finally {
      unlinking.current.delete(pr.id);
    }
    setData(after);
    const label = `!${pr.number}`;
    if (before && !SETTLED.has(before) && SETTLED.has(after.auto_complete.state)) {
      toast.info(t('pr.unlinkedMoved', { pr: label, status: after.auto_complete.target_status_name }), { duration: TOAST_READ_MS });
      return;
    }
    toast.info(t('pr.unlinked', { pr: label }), {
      duration: TOAST_ACTION_MS,
      action: { label: t('pr.undo'), onClick: () => void act(() => teamApi.post<IssuePullRequests>(`${base}/pull-requests`, { pull_request_id: pr.id }), t('pr.undoFailed')) },
    });
  };
  const setDisabled = (disabled: boolean) =>
    act(() => teamApi.put<IssuePullRequests>(`${base}/pr-auto-complete`, { disabled }), t('pr.updateFailed'));

  // 空间设置·代码里关了「MR 侧栏」就整块不显示（关联和合并后改状态不受影响）；设置还没取到时先显示
  const { space } = useSpace(spaceId);
  if (space?.settings?.vcs_pr_sidebar === false) return null;

  const prs = data?.pull_requests ?? [];
  const showRepo = new Set(prs.map((p) => p.repo)).size > 1;
  if (!prs.length) {
    return <div className="flex min-w-0 items-center gap-1">
      <LinkPopover base={base} onLinked={setData} compact />
      <SectionMenu autoComplete={data?.auto_complete} onToggle={setDisabled} />
    </div>;
  }

  return (
    <section aria-label={t('pr.title')}>
      <SidebarSectionHeader
        title={t('pr.title')}
        count={prs.length > 0 ? prs.length : undefined}
        open={open}
        onToggle={() => setOpen((v) => !v)}
        actions={
          <>
            <LinkPopover base={base} onLinked={setData} />
            <SectionMenu autoComplete={data?.auto_complete} onToggle={setDisabled} />
          </>
        }
      />
      {open && (
        <div className="pl-2">
          <ul className="flex flex-col gap-0.5">
            {prs.map((pr) => (
              <PullRequestRow key={pr.id} pr={pr} issueId={issueId} identifier={identifier} showRepo={showRepo} onUnlink={() => void unlink(pr)} />
            ))}
          </ul>
          {data && <AutoCompleteLine autoComplete={data.auto_complete} onEnable={() => void setDisabled(false)} />}
        </div>
      )}
    </section>
  );
}

function PullRequestRow({
  pr,
  issueId,
  identifier,
  showRepo,
  onUnlink,
}: {
  pr: TeamPullRequest;
  issueId: string;
  identifier: string;
  showRepo: boolean;
  onUnlink: () => void;
}) {
  const { t } = useTranslation('teamVcs');
  const [diffOpen, setDiffOpen] = useState(false);
  return (
    <li className={cn('group relative -mx-2 rounded-md px-2 py-1 transition-colors', listRowState(false))} data-testid="pr-row">
      <button type="button" className="block w-full min-w-0 pr-6 text-left" title={`${pr.repo}!${pr.number}`} onClick={() => openExternal(pr.html_url)}>
        <div className="truncate text-xs text-[var(--text-secondary)] group-hover:text-[var(--text-primary)]">{pr.title}</div>
        <div className="mt-0.5 flex items-center gap-1.5 text-xs text-[var(--text-tertiary)]">
          <span className="shrink-0 tabular-nums">
            {showRepo ? `${pr.repo_name}!${pr.number}` : `!${pr.number}`}
          </span>
            {pr.line_stats && <span className="flex shrink-0 gap-1 tabular-nums" aria-label={t('pr.lineStats', pr.line_stats)}>
              <span aria-hidden className="text-[var(--card-status-done)]">+{pr.line_stats.additions}</span>
              <span aria-hidden className="text-[var(--error-fg)]">−{pr.line_stats.deletions}</span>
            </span>}
          {pr.author_login && <span className="min-w-0 truncate">{pr.author_login}</span>}
          <span className={cn('ml-auto shrink-0 rounded px-1.5 py-px text-[11px] font-medium', STATE_CLASS[pr.state])}>
            {t(`pr.state.${pr.state}`)}
          </span>
        </div>
        {((pr.state === 'open' || pr.state === 'draft') && (pr.changed_files || pr.merge_status)) && (
          <div className="mt-0.5 flex items-center gap-1.5 text-xs text-[var(--text-tertiary)]" data-testid="pr-merge">
            {pr.changed_files && <span>{t('pr.files', { n: pr.changed_files })}</span>}
            {pr.changed_files && pr.merge_status && <span aria-hidden>·</span>}
            {pr.merge_status && <span className={MERGE_CLASS[pr.merge_status]}>{t(`pr.merge.${pr.merge_status}`)}</span>}
          </div>
        )}
      </button>
      {pr.ci_state && pr.state !== 'merged' && pr.state !== 'closed' && (
        <button
          type="button"
          className="mt-1 flex w-full items-center gap-1.5 text-left text-xs text-[var(--text-secondary)]"
          onClick={() => openExternal(pr.ci_url)}
          data-testid="pr-ci"
        >
          <span className={cn('h-1.5 flex-1 rounded-full', CI_CLASS[pr.ci_state])} />
          <span className="shrink-0">{t(`pr.ci.${pr.ci_state}`)}</span>
        </button>
      )}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label={t('pr.rowMenu')}
            className={cn(iconButton, 'absolute right-1 top-0.5 opacity-0 focus:opacity-100 group-hover:opacity-100 data-[state=open]:opacity-100')}
          >
            <MoreHorizontal className="h-3.5 w-3.5" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-56">
          <DropdownMenuLabel className="font-normal">
            {t(`pr.source.${pr.link_source ?? 'auto'}`, { identifier })}
          </DropdownMenuLabel>
          <DropdownMenuItem onSelect={() => setDiffOpen(true)}>
            <FileDiff className="mr-2 h-3.5 w-3.5" />
            {t('pr.viewDiff')}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={onUnlink}>
            <Unlink className="mr-2 h-3.5 w-3.5" />
            {t('pr.unlink')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <PullRequestDiffDialog issueId={issueId} pr={pr} open={diffOpen} onOpenChange={setDiffOpen} />
    </li>
  );
}

function LinkPopover({
  base,
  onLinked,
  compact,
}: {
  base: string;
  compact?: boolean;
  onLinked: (data: IssuePullRequests) => void;
}) {
  const { t } = useTranslation('teamVcs');
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const value = url.trim();
    if (!value || busy) return;
    setBusy(true);
    try {
      onLinked(await teamApi.post<IssuePullRequests>(`${base}/pull-requests`, { url: value }));
      setOpen(false);
      setUrl('');
    } catch (err) {
      setError(err instanceof TeamApiError && err.status === 404 ? t('pr.linkNotFound') : t('pr.linkFailed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) {
          setUrl('');
          setError('');
        }
      }}
    >
      <PopoverTrigger asChild>
        <button type="button" aria-label={t('pr.link')}
          className={compact ? 'flex min-w-0 items-center gap-1 rounded px-1 text-xs text-muted-foreground hover:text-foreground' : iconButton}>
          <Plus className="h-3.5 w-3.5 shrink-0" />
          {compact && <span className="truncate">{t('pr.link')}</span>}
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80">
        <form className="flex flex-col gap-2" onSubmit={(e) => void submit(e)}>
          <label htmlFor="team-link-pr" className="text-xs font-medium">
            {t('pr.link')}
          </label>
          <input
            id="team-link-pr"
            type="text"
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            autoFocus
            value={url}
            placeholder={t('pr.linkPlaceholder')}
            aria-invalid={error ? true : undefined}
            onChange={(e) => {
              setUrl(e.target.value);
              setError('');
            }}
            className="h-8 w-full rounded-md border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2 text-sm"
          />
          {error && (
            <p role="alert" className="text-xs text-[var(--error-fg)]">
              {error}
            </p>
          )}
          <div className="flex justify-end">
            <button
              type="submit"
              disabled={!url.trim() || busy}
              className="h-7 rounded-md bg-[var(--accent-cta-bg)] px-3 text-xs font-medium text-[var(--accent-pure-cta-fg)] disabled:opacity-50"
            >
              {t('pr.linkSubmit')}
            </button>
          </div>
        </form>
      </PopoverContent>
    </Popover>
  );
}

function SectionMenu({
  autoComplete,
  onToggle,
}: {
  autoComplete: AutoComplete | undefined;
  onToggle: (disabled: boolean) => void;
}) {
  const { t } = useTranslation('teamVcs');
  const navigate = useNavigate();
  const spaceId = useTeamSpaceId();
  const disabled = autoComplete?.issue_disabled ?? false;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" aria-label={t('pr.sectionMenu')} className={iconButton}>
          <MoreHorizontal className="h-3.5 w-3.5" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60">
        {/* 空间设置为不改变时，这个开关什么也不影响 */}
        {autoComplete?.workspace_enabled && (
          <>
            <DropdownMenuItem onSelect={() => onToggle(!disabled)}>
              {disabled ? <RotateCcw className="mr-2 h-3.5 w-3.5" /> : <CircleSlash className="mr-2 h-3.5 w-3.5" />}
              {disabled ? t('pr.enable') : t('pr.disable')}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
          </>
        )}
        <DropdownMenuItem onSelect={() => navigate(teamSettingsPath(spaceId, 'code'))}>
          <Settings className="mr-2 h-3.5 w-3.5" />
          {t('pr.settings')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** 列表下一行说明合并会对这个任务做什么；不改变、已是目标状态、已结束时不显示（照 Multica）。 */
function AutoCompleteLine({ autoComplete, onEnable }: { autoComplete: AutoComplete; onEnable: () => void }) {
  const { t } = useTranslation('teamVcs');
  const status = autoComplete.target_status_name;
  let body: React.ReactNode;
  switch (autoComplete.state) {
    case 'waiting':
      body = t('pr.waiting', { prs: autoComplete.pull_requests, status });
      break;
    case 'not_merged':
      body = t('pr.notMerged', { prs: autoComplete.pull_requests });
      break;
    case 'all_merged':
      body = t('pr.allMerged', { status });
      break;
    case 'issue_disabled':
      body = (
        <>
          {t('pr.issueDisabled')} ·{' '}
          <button type="button" className="font-medium text-[var(--text-primary)] underline underline-offset-2" onClick={onEnable}>
            {t('pr.issueDisabledAction')}
          </button>
        </>
      );
      break;
    default:
      return null;
  }
  return (
    <p data-testid="pr-auto-complete-line" className="mt-2 border-t border-[var(--border-default)] pt-2 text-xs text-[var(--text-tertiary)]">
      {body}
    </p>
  );
}
