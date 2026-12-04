/**
 * 任务详情侧栏的「快捷操作」区（照 Multica quick-actions-section）：点一下立即发出保存好的请求，
 * 结果按第一个目标的 trigger_outcomes 弹 toast；没有调用权限（403 invocation_not_allowed）时弹说明。
 * 没有能用的操作时整块不显示。
 *
 *   <QuickActionsSection spaceId={issue.space_id} issueId={issue.id} />
 */
import { Spinner } from '@/components/ui/spinner';
import { Zap } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { toast } from '@/lib/toast';

import { decodeTeamError, teamApi } from '../api';
import { ActorFace } from '../avatar/ActorAvatar';
import { revealTimelineEnd } from '../issues/detail/reveal';
import { SidebarSectionHeader } from '../issues/detail/SidebarSectionHeader';
import {
  outcomeMessage,
  quickActionErrorText,
  runPath,
  SIDEBAR_LIMIT,
  useQuickActions,
  type QuickAction,
  type QuickActionComment,
} from './model';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { TeamTip } from '../components/TeamTip';

export function QuickActionsSection({ spaceId, issueId, compact = false }: { spaceId: string; issueId: string; compact?: boolean }) {
  const { t } = useTranslation('teamQuickActions');
  const { actions, loaded } = useQuickActions(spaceId);
  const [open, setOpen] = useState(true);
  const [showAll, setShowAll] = useState(false);
  // 各行独立：只有正在跑的那几行转圈 / 禁用，其余照常可点（服务端按目标合并同一员工的待处理请求）
  const [running, setRunning] = useState<ReadonlySet<string>>(new Set());
  const [blocked, setBlocked] = useState<QuickAction | null>(null);

  if (!loaded || actions.length === 0) return null;
  const visible = compact || showAll ? actions : actions.slice(0, SIDEBAR_LIMIT);
  const hidden = actions.length - visible.length;

  const run = async (action: QuickAction) => {
    setRunning((cur) => new Set(cur).add(action.id));
    try {
      const comment = await teamApi.post<QuickActionComment>(runPath(issueId, action.id, 'run'));
      const name = action.target_name || t('section.targetFallback');
      const { message, kind } = outcomeMessage(t, comment.trigger_outcomes?.[0], name);
      toast[kind](message);
      revealTimelineEnd();
    } catch (error) {
      if (decodeTeamError(error).code === 'invocation_not_allowed') setBlocked(action);
      else toast.error(quickActionErrorText(t, error));
    } finally {
      setRunning((cur) => {
        const next = new Set(cur);
        next.delete(action.id);
        return next;
      });
    }
  };

  const actionList = (
        <div className="space-y-0.5 px-2">
          {visible.map((action) => (
            <TeamTip key={action.id} side="left" text={<ActionTip action={action} />}>
              <button
                type="button"
                disabled={running.has(action.id)}
                onClick={() => void run(action)}
                className="-mx-2 flex h-8 w-[calc(100%+1rem)] items-center gap-2 rounded-md px-2 text-left text-xs transition-colors hover:bg-[var(--surface-hover)] disabled:cursor-default disabled:opacity-60"
              >
                {running.has(action.id) ? (
                  <Spinner size={14} className="text-[var(--text-tertiary)]" />
                ) : (
                  <Zap className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" />
                )}
                <span className="min-w-0 flex-1 truncate">{action.name}</span>
                {action.target_type && action.target_name && (
                  <ActorFace size="sm" type={action.target_type} id={action.target_id} name={action.target_name} />
                )}
              </button>
            </TeamTip>
          ))}
          {hidden > 0 && (
            <button
              type="button"
              className="-mx-2 w-[calc(100%+1rem)] rounded-md px-2 py-1 text-left text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
              onClick={() => setShowAll(true)}
            >
              {t('section.more', { count: hidden })}
            </button>
          )}
        </div>
  );

  return (
    <section aria-label={t('section.title')}>
      {compact ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" aria-label={t('section.title')} title={t('section.title')} disabled={running.size > 0}
              className="flex size-7 items-center justify-center rounded-md hover:bg-[var(--surface-hover)] disabled:opacity-60">
              <Zap className="size-3.5" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="max-h-80 min-w-48 overflow-y-auto">
            {actions.map((action) => (
              <DropdownMenuItem key={action.id} onSelect={() => void run(action)}>
                <span className="min-w-0 flex-1 truncate">{action.name}</span>
                {action.target_type && action.target_name && (
                  <ActorFace size="sm" type={action.target_type} id={action.target_id} name={action.target_name} />
                )}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : (
        <>
          <SidebarSectionHeader title={t('section.title')} open={open} onToggle={() => setOpen(!open)} />
          {open && actionList}
        </>
      )}
      <ConfirmDialog
        open={blocked !== null}
        onOpenChange={(next) => !next && setBlocked(null)}
        title={t('section.blockedTitle')}
        description={t('section.blockedBody', { name: blocked?.name ?? '' })}
        confirmText={t('section.blockedOk')}
        showCancel={false}
        onConfirm={() => setBlocked(null)}
      />
    </section>
  );
}

function ActionTip({ action }: { action: QuickAction }) {
  const { t } = useTranslation('teamQuickActions');
  return (
    <span className="flex flex-col gap-0.5">
      <span className="font-medium">{action.name}</span>
      {action.description && <span>{action.description}</span>}
      {action.target_type && (
        <span className="opacity-70">{t('section.runsAs', { name: action.target_name || t('section.targetFallback') })}</span>
      )}
    </span>
  );
}
