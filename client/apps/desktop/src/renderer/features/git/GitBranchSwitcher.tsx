/**
 * Shared git branch pill: review toolbar and session header use the same
 * popover. Listing is local `refs/heads` only; switching uses git-review IPC.
 */

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Check, ChevronDown, GitBranch, GitMerge, Plus, Search } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { extractIpcError } from '@/utils/ipcError';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Tip } from '@/components/ui/tooltip';
import { Spinner } from '@/components/ui/spinner';
import { toast } from '@/lib/toast';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { makerChatStore } from '@/lib/makerChatStore';
import { isAwbRemoteHostId } from '../../../shared/awbProfile';
import type { ReviewData, ReviewLocalBranch, ReviewSwitchRequest, ReviewSwitchResult } from '@/lib/gitReview.types';
import {
  canOfferGitBranchSwitch,
  defaultCheckpointMessage,
  filterLocalBranches,
  gitBranchSwitcherCompletionKind,
  shouldShowBranchListSpinner,
  withCurrentLocalBranch,
} from './gitBranchSwitcherLogic';
import { GitGraphDialog } from './GitGraphDialog';

interface GitBranchSwitcherProps {
  sessionId: string | null;
  label: string;
  isDialogue?: boolean;
  remoteHostId?: string | null;
  deviceLinkDeviceId?: string | null;
  canWrite?: boolean;
  writeDisabledReason?: string;
  compact?: boolean;
  className?: string;
  triggerClassName?: string;
  trailing?: ReactNode;
  onSwitched?: (data: ReviewData, kind: 'switched' | 'created' | 'already-on-branch') => void;
  onError?: (message: string) => void;
}

export function GitBranchSwitcher({
  sessionId,
  label,
  isDialogue,
  remoteHostId,
  deviceLinkDeviceId,
  canWrite = true,
  writeDisabledReason,
  compact = false,
  className,
  triggerClassName,
  trailing,
  onSwitched,
  onError,
}: GitBranchSwitcherProps) {
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const runningSnapshot = useSyncExternalStore(
    makerChatStore.subscribeAll,
    makerChatStore.getRunningSnapshot,
    makerChatStore.getRunningSnapshot,
  );
  const agentRunning = sessionId ? runningSnapshot.get(sessionId)?.isRunning === true : false;
  const offerSwitch = canOfferGitBranchSwitch({
    sessionId,
    isDialogue,
    remoteHostId,
    deviceLinkDeviceId,
    awbRemote: isAwbRemoteHostId(remoteHostId),
  });
  const blockedReason = !offerSwitch
    ? t('rightSidebar.review.switcher.readOnly')
    : agentRunning
      ? t('rightSidebar.review.writeDisabledReasons.agent-running')
      : !canWrite
        ? writeDisabledReason || t('rightSidebar.review.switcher.readOnly')
        : null;
  const interactive = offerSwitch && !blockedReason;
  const canOpenMenu = Boolean(sessionId);
  const [open, setOpen] = useState(false);
  const [graphOpen, setGraphOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [branches, setBranches] = useState<ReviewLocalBranch[]>([]);
  const [loading, setLoading] = useState(false);
  const [pending, setPending] = useState(false);
  const [optimisticLabel, setOptimisticLabel] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [createName, setCreateName] = useState('');
  const switchingRef = useRef(false);
  const displayLabel = optimisticLabel ?? label;

  const visibleBranches = useMemo(() => filterLocalBranches(branches, query), [branches, query]);
  const listSpinner = shouldShowBranchListSpinner(loading, branches.length);

  const loadBranches = useCallback(async () => {
    if (!sessionId) return;
    setLoading(true);
    try {
      const result = await window.electronAPI.gitReview.localBranches({ sessionId });
      setBranches(result.branches);
    } catch (err) {
      onError?.(extractIpcError(err)?.message ?? (err instanceof Error ? err.message : String(err)));
    } finally {
      setLoading(false);
    }
  }, [onError, sessionId]);

  useEffect(() => {
    setBranches([]);
    setOptimisticLabel(null);
  }, [sessionId]);

  useEffect(() => {
    if (optimisticLabel && label === optimisticLabel) setOptimisticLabel(null);
  }, [label, optimisticLabel]);

  useEffect(() => {
    if (!open) return;
    void loadBranches();
  }, [loadBranches, open]);

  const reportSuccess = useCallback((result: ReviewSwitchResult) => {
    const kind = gitBranchSwitcherCompletionKind(result);
    if (!kind) return false;
    onSwitched?.(result.data, kind);
    toast.success(t(
      kind === 'created'
        ? 'rightSidebar.review.switcher.toast.createSuccess'
        : 'rightSidebar.review.switcher.toast.switchSuccess',
      { branchName: result.branchName },
    ));
    return true;
  }, [onSwitched, t]);

  const runSwitch = useCallback(async (request: ReviewSwitchRequest): Promise<boolean> => {
    if (!sessionId) return false;
    switchingRef.current = true;
    setPending(true);
    try {
      let result = await window.electronAPI.gitReview.switch(request);
      if (result.kind === 'needs-leave-managed') {
        const ok = await confirm({
          title: t('rightSidebar.review.switcher.leaveManagedTitle'),
          description: t('rightSidebar.review.switcher.leaveManagedDesc', {
            managed: result.managedBranch,
            branch: result.branchName,
          }),
          confirmText: t('rightSidebar.review.switcher.leaveManagedConfirm'),
          cancelText: t('rightSidebar.review.discard.confirm.cancel'),
        });
        if (!ok) {
          setOptimisticLabel(null);
          return false;
        }
        result = await window.electronAPI.gitReview.switch({
          ...request,
          confirmLeaveManaged: true,
        });
      }
      if (result.kind === 'needs-commit') {
        const extra = result.extraPathCount > 0
          ? t('rightSidebar.review.switcher.extraPaths', { count: result.extraPathCount })
          : '';
        const ok = await confirm({
          title: t('rightSidebar.review.switcher.blockedTitle'),
          description: t('rightSidebar.review.switcher.blockedDesc', {
            paths: result.paths.join(', '),
            extraPaths: extra,
            branch: result.branchName,
          }),
          confirmText: t('rightSidebar.review.switcher.blockedConfirm'),
          cancelText: t('rightSidebar.review.discard.confirm.cancel'),
        });
        if (!ok) {
          setOptimisticLabel(null);
          return false;
        }
        await window.electronAPI.gitReview.commit({
          sessionId,
          message: defaultCheckpointMessage(result.branchName),
          includeUnstaged: true,
        });
        result = await window.electronAPI.gitReview.switch({
          ...request,
          confirmLeaveManaged: true,
        });
      }
      if (reportSuccess(result)) {
        setCreateOpen(false);
        return true;
      }
      setOptimisticLabel(null);
      return false;
    } catch (err) {
      setOptimisticLabel(null);
      const message = extractIpcError(err)?.message ?? (err instanceof Error ? err.message : String(err));
      onError?.(message);
      toast.error(message);
      return false;
    } finally {
      switchingRef.current = false;
      setPending(false);
    }
  }, [confirm, onError, reportSuccess, sessionId, t]);

  const requestSwitch = useCallback((branchName: string, create = false) => {
    if (!sessionId) return;
    setOpen(false);
    setQuery('');
    setOptimisticLabel(branchName);
    setBranches((current) => withCurrentLocalBranch(current, branchName));
    void runSwitch({ sessionId, branchName, create }).then((ok) => {
      if (!ok && create) setCreateOpen(true);
    });
  }, [runSwitch, sessionId]);

  const trigger = (
    <button
      type="button"
      disabled={!canOpenMenu || pending}
      aria-label={t('rightSidebar.review.switcher.triggerAria')}
      style={compact ? WINDOW_NO_DRAG_STYLE : undefined}
      className={cn(
        'inline-flex min-w-0 items-center gap-1 rounded-md text-[var(--text-primary)]',
        compact ? 'max-w-44 px-1.5 py-0.5 text-xs' : 'min-w-0 flex-1 text-12',
        canOpenMenu && 'hover:bg-[var(--surface-hover)]',
        (!canOpenMenu || pending) && 'cursor-default',
        triggerClassName,
      )}
    >
      <GitBranch size={compact ? 12 : 13} strokeWidth={1.5} className="shrink-0 text-[var(--text-tertiary)]" />
      <span className="min-w-0 truncate font-medium">{displayLabel}</span>
      {canOpenMenu && <ChevronDown size={12} className="shrink-0 text-[var(--text-tertiary)]" />}
      {pending && <Spinner size={12} />}
    </button>
  );

  if (!canOpenMenu) {
    return (
      <div className={cn('flex min-w-0 items-center gap-1.5', className)}>
        <Tip text={blockedReason || t('rightSidebar.review.switcher.readOnly')}>
          <span className="inline-flex min-w-0">{trigger}</span>
        </Tip>
        {trailing}
      </div>
    );
  }

  return (
    <div className={cn('flex min-w-0 items-center gap-1.5', className)}>
      <Popover open={open} onOpenChange={(next) => {
        setOpen(next);
        if (!next) setQuery('');
      }}>
        <PopoverTrigger asChild>
          <Tip text={interactive ? t('rightSidebar.review.switcher.triggerAria') : t('rightSidebar.review.graph.menuAction')}>
            <span className="inline-flex min-w-0">{trigger}</span>
          </Tip>
        </PopoverTrigger>
        <PopoverContent
          align="start"
          sideOffset={6}
          className="w-[18rem] rounded-[12px] border border-[var(--cmd-palette-border)] bg-[var(--cmd-palette-bg)] p-2 shadow-[var(--shadow-menu)]"
        >
          <label className="relative block">
            <Search size={12} className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-[var(--text-tertiary)]" />
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t('rightSidebar.review.switcher.searchPlaceholder')}
              aria-label={t('rightSidebar.review.switcher.searchPlaceholder')}
              className="h-7 w-full rounded-full border border-[var(--border-default)] bg-[var(--surface-elevated)] pl-7 pr-2 text-12 text-[var(--text-primary)] placeholder:text-[var(--text-placeholder)] focus:outline-none focus:ring-2 focus:ring-[var(--focus-ring-soft)]"
            />
          </label>
          {/* Tip 挂在列表容器上：blockedReason 为空时 Tip 透传，不影响可切换时的交互。 */}
          <Tip text={interactive ? '' : blockedReason} side="right">
          <div className="mt-2 max-h-72 overflow-y-auto">
            {listSpinner ? (
              <div className="flex items-center justify-center py-6 text-[var(--text-tertiary)]">
                <Spinner size={16} />
              </div>
            ) : visibleBranches.length === 0 ? (
              <div className="px-2 py-4 text-11 text-[var(--text-tertiary)]">
                {t('rightSidebar.review.switcher.empty')}
              </div>
            ) : (
              visibleBranches.map((branch) => (
                <button
                  key={branch.name}
                  type="button"
                  disabled={pending || branch.current}
                  aria-disabled={!interactive || undefined}
                  onClick={() => { if (interactive) requestSwitch(branch.name); }}
                  className={cn(
                    'flex h-8 w-full min-w-0 items-center gap-2 rounded-[6px] px-2 text-left text-12 hover:bg-[var(--cmd-palette-item-hover)]',
                    interactive ? 'text-[var(--text-primary)]' : 'cursor-default text-[var(--text-tertiary)]',
                    branch.current && 'bg-[var(--surface-chip)]',
                  )}
                >
                  <span className="flex h-4 w-4 items-center justify-center text-[var(--text-secondary)]">
                    {branch.current && <Check size={12} />}
                  </span>
                  <span className="min-w-0 flex-1 truncate">{branch.name}</span>
                </button>
              ))
            )}
          </div>
          </Tip>
          {interactive && (
          <button
            type="button"
            disabled={pending}
            onClick={() => {
              setCreateName('');
              setOpen(false);
              setCreateOpen(true);
            }}
            className="mt-1 flex h-8 w-full items-center gap-2 rounded-[6px] px-2 text-12 text-[var(--text-primary)] hover:bg-[var(--cmd-palette-item-hover)]"
          >
            <Plus size={12} className="text-[var(--text-secondary)]" />
            <span>{t('rightSidebar.review.switcher.createAction')}</span>
          </button>
          )}
          <button
            type="button"
            onClick={() => {
              setOpen(false);
              setGraphOpen(true);
            }}
            className="mt-1 flex h-8 w-full items-center gap-2 rounded-[6px] px-2 text-12 text-[var(--text-primary)] hover:bg-[var(--cmd-palette-item-hover)]"
          >
            <GitMerge size={12} className="text-[var(--text-secondary)]" />
            <span>{t('rightSidebar.review.graph.menuAction')}</span>
          </button>
        </PopoverContent>
      </Popover>
      {trailing}
      <ConfirmDialog
        open={createOpen}
        onOpenChange={(next) => {
          if (!next && switchingRef.current) return;
          setCreateOpen(next);
        }}
        title={t('rightSidebar.review.switcher.createTitle')}
        description={t('rightSidebar.review.switcher.createDesc')}
        confirmText={t('rightSidebar.review.switcher.createConfirm')}
        cancelText={t('rightSidebar.review.discard.confirm.cancel')}
        confirmDisabled={!createName.trim() || pending}
        loading={pending}
        content={(
          <input
            value={createName}
            onChange={(event) => setCreateName(event.target.value)}
            placeholder={t('rightSidebar.review.switcher.createPlaceholder')}
            className="h-8 w-full rounded-[8px] border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2.5 text-12 text-[var(--text-primary)] placeholder:text-[var(--text-placeholder)] focus:outline-none focus:ring-2 focus:ring-[var(--focus-ring-soft)]"
          />
        )}
        onConfirm={() => {
          const name = createName.trim();
          if (!sessionId || !name) return;
          requestSwitch(name, true);
        }}
      />
      <GitGraphDialog
        open={graphOpen}
        sessionId={sessionId}
        deviceLinkDeviceId={deviceLinkDeviceId}
        onOpenChange={setGraphOpen}
      />
    </div>
  );
}
