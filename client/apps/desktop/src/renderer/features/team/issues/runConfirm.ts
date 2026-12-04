/**
 * 「开始 / 暂不开始」确认窗（照 Multica run-confirm）：
 * - 分配给数字员工 / 小队，且任务不在 backlog → 问「确认指派？」
 * - 负责人已是数字员工 / 小队，把任务从 backlog 移到非 backlog、非终态 → 问「现在开始处理？」
 * 正文点名交给谁（加粗）。只有两个按钮：「暂不开始」= 这次写入带 suppress_run:true；主按钮（指派时「确认指派」、移出 backlog 时
 * 「移动并开始」）= 照常写；右上角 × / Esc = 什么都不写。
 * 只管改已有任务（含批量）；新建任务不弹，在对话框里一行小字说会不会开始（照 Multica「No dialog, no blocking」）。
 */
import { createElement as h } from 'react';
import { useTranslation } from 'react-i18next';

import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { toast } from '@/lib/toast';

import { teamApi } from '../api';
import { isAgentAssignee, useIssueCatalog } from './catalog';
import type { IssueWriteResult, StatusCategory, TeamIssue } from './types';

export interface RunShape {
  status: string;
  assignee_type: string | null;
  assignee_id: string | null;
  waitsOnDependencies?: boolean;
}

export function needsRunConfirm(
  prev: RunShape | null,
  next: RunShape,
  categoryOf: (key: string) => StatusCategory | undefined,
): boolean {
  if (!isAgentAssignee(next.assignee_type) || !next.assignee_id || next.waitsOnDependencies) return false;
  const assigneeChanged = !prev || prev.assignee_type !== next.assignee_type || prev.assignee_id !== next.assignee_id;
  if (assigneeChanged) return next.status !== 'backlog';
  if (prev.status !== 'backlog' || next.status === 'backlog') return false;
  const cat = categoryOf(next.status);
  return cat !== 'done' && cat !== 'closed';
}

export type RunChoice = 'start' | 'suppress' | null;

/** assign = 这次写入换了负责人；promote = 负责人没变、把任务移出 backlog */
export type RunConfirmMode = 'assign' | 'promote';

/** 返回一个弹窗函数；没有 ConfirmDialogProvider 时直接当主按钮。 */
export function useRunConfirm(): (agentName: string, mode?: RunConfirmMode, count?: number) => Promise<RunChoice> {
  const { t } = useTranslation('teamIssues');
  const dialog = useOptionalConfirmDialog();
  return async (agentName, mode = 'assign', count = 1) => {
    if (!dialog) return 'start';
    const key = mode === 'promote' ? 'runConfirm.promote' : count > 1 ? 'runConfirm.assignBatch' : 'runConfirm.assign';
    // 名字两边的占位符拆开，名字单独加粗（各语言名字在句中的位置不同）
    const [before, after = ''] = t(key, { name: '\u0000', count }).split('\u0000');
    const content = h(
      'p',
      { className: 'text-base text-[var(--confirm-desc)]' },
      before,
      h('strong', { className: 'font-semibold text-[var(--confirm-title)]' }, agentName),
      after,
    );
    const result = await dialog.confirmThree({
      title: t(mode === 'promote' ? 'runConfirm.titlePromote' : 'runConfirm.titleAssign'),
      content,
      describeContent: true,
      confirmText: t(mode === 'promote' ? 'runConfirm.confirmPromote' : 'runConfirm.confirmAssign'),
      tertiaryText: t(mode === 'promote' ? 'runConfirm.moveOnly' : 'runConfirm.suppress'),
      showCancel: false,
      autoFocusConfirm: true,
    });
    return result === 'confirm' ? 'start' : result === 'tertiary' ? 'suppress' : null;
  };
}

/** 写入已保存但未新开运行时显示服务端给调用者的原因。 */
export function useIssueDispatchNotice() {
  const { t } = useTranslation('teamIssues');
  return (saved: IssueWriteResult): TeamIssue => {
    if (!saved?.trigger_outcomes?.length) return saved;
    const { trigger_outcomes: outcomes, ...issue } = saved;
    for (const outcome of outcomes) {
      if (outcome.status === 'queued' || outcome.status === 'steered') continue;
      const status = t(`outcome.status.${outcome.status}`);
      const reason = t(`outcome.reason.${outcome.reason_code}`, { defaultValue: status });
      const notify = outcome.status === 'blocked' ? toast.warning : toast.info;
      notify(t('outcome.issueSaved', { issue: issue.identifier, reason }));
    }
    return issue;
  };
}

/**
 * 改任务的统一入口：需要时先弹确认窗，再 PATCH（带 suppress_run）。
 * `handoff`：用户已在工作流交接确认窗里确认过（负责人由交接决定），不再弹这个确认窗，带上 stop_previous_assignee_runs。
 * `onSend`：确认窗过了、真要发请求的那一刻调一次（调用方在这里先把新值显示出来，用户取消时不动）。
 * 返回服务端的新任务；用户取消返回 null。错误照常抛出（TeamApiError）。
 */
export function useIssueWriter(): (
  issue: TeamIssue,
  patch: Record<string, unknown>,
  handoff?: { stopPreviousRuns: boolean },
  onSend?: () => void,
) => Promise<TeamIssue | null> {
  const catalog = useIssueCatalog();
  const ask = useRunConfirm();
  const showDispatchNotice = useIssueDispatchNotice();
  return async (issue, patch, handoff, onSend) => {
    if (handoff) {
      onSend?.();
      const saved = await teamApi.patch<IssueWriteResult>(`/team/v1/issues/${issue.id}`, {
        ...patch,
        stop_previous_assignee_runs: handoff.stopPreviousRuns,
      });
      return showDispatchNotice(saved);
    }
    const status = (patch.status as string) ?? issue.status;
    const unblock = patch.unblock as { issue_ids?: string[] } | null | undefined;
    const next: RunShape = {
      status,
      waitsOnDependencies: status === 'blocked' && Boolean('unblock' in patch
        ? unblock?.issue_ids?.length : issue.unblock?.issues?.length),
      assignee_type: 'assignee_type' in patch ? (patch.assignee_type as string | null) : issue.assignee_type,
      assignee_id: 'assignee_id' in patch ? (patch.assignee_id as string | null) : issue.assignee_id,
    };
    let suppress = false;
    if (needsRunConfirm(issue, next, (k) => catalog.status(k)?.category)) {
      const assigneeChanged = next.assignee_type !== issue.assignee_type || next.assignee_id !== issue.assignee_id;
      const choice = await ask(catalog.actorName(next.assignee_type, next.assignee_id), assigneeChanged ? 'assign' : 'promote');
      if (!choice) return null;
      suppress = choice === 'suppress';
    }
    onSend?.();
    const saved = await teamApi.patch<IssueWriteResult>(`/team/v1/issues/${issue.id}`, {
      ...patch,
      ...(suppress ? { suppress_run: true } : {}),
    });
    return showDispatchNotice(saved);
  };
}
