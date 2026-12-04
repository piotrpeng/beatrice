/**
 * 一个项目里的任务能用哪些状态、进入各状态交给谁（照 Multica 状态菜单 / 看板列跟随工作流）。
 *
 *   const { statuses, isAllowed, handlerLabel } = useIssueStatuses(spaceId, issue.project_id);
 *   statuses.map((s) => <Item key={s.key}>{s.name}{handlerLabel(s.key) && ` → ${handlerLabel(s.key)}`}</Item>)
 *
 * - `statuses`：看板列 / 状态菜单，按项目工作流的顺序（没项目或项目用 Default 时是 Default 的列）
 * - `isAllowed(key)`：命名工作流和 Default 都只收它列的状态；任务已在别的状态上时照旧显示、保存当前状态不被拒
 * - `handlerLabel(key)` / `handlerActor(key)`：进入该状态会交给谁；没项目、不交接或项目负责人没设时为空
 * - `handlerLabelFor(projectId, key)`：同上，但给任意项目（跨项目的看板逐张卡用）
 * - `handoffFor(projectId, key)`：同上，另带「会不会开始运行」（处理人是数字员工或小队）；拖着卡片经过交接列时的提示用，不交接为 null
 * - `blockedFor(projectId, key)`：任意项目里的任务进不了 key 时是那个工作流的名字（拖放遮罩 / 提示用），能进为 null
 * - `data`：底下的工作流数据（看板列头的交接直接用，不再各取一份）
 */
import { useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import { isAgentAssignee } from '../issues/catalog';
import { handsOff, projectWorkflow, stepHandlerActor, type TeamStatus, type WorkflowStep } from './model';
import { useWorkflowData } from './useWorkflowData';

export function useIssueStatuses(spaceId: string, projectId: string | null | undefined) {
  const { t } = useTranslation('teamWorkflows');
  const data = useWorkflowData(spaceId);
  const project = data.projectById(projectId);
  const loadingProject = Boolean(projectId && !project && data.archivedProjectsPending);
  const workflow = projectWorkflow(data.workflows, project);

  const statuses = useMemo<TeamStatus[]>(() => {
    // 没取到任何工作流（还没加载完，或空间从没存过 Default）时不限制，给全部状态
    if (!workflow) return data.statuses;
    return workflow.steps.flatMap((s) => {
      const row = data.statusOf.get(s.status_key);
      return row ? [row] : [];
    });
  }, [workflow, data.statuses, data.statusOf]);

  const stepFor = useCallback(
    (key: string): WorkflowStep | undefined => workflow?.steps.find((s) => s.status_key === key),
    [workflow],
  );
  const isAllowed = useCallback(
    (key: string) => (workflow ? !!stepFor(key) : data.statusOf.has(key)),
    [workflow, data.statusOf, stepFor],
  );
  const handlerActor = useCallback(
    (key: string) => (project ? stepHandlerActor(stepFor(key), project) : null),
    [project, stepFor],
  );
  /** 任意项目里的任务进入 key 交给谁（看板跨项目时逐张卡判断）；不交接为空。 */
  const handlerLabelFor = useCallback(
    (pid: string | null | undefined, key: string): string => {
      const proj = data.projectById(pid);
      const step = projectWorkflow(data.workflows, proj)?.steps.find((s) => s.status_key === key);
      if (!proj || !handsOff(step)) return '';
      const actor = stepHandlerActor(step, proj);
      if (!actor) return '';
      const name = data.actorName(actor.type, actor.id);
      return step!.handler.type === 'project_lead' ? t('handler.projectLeadNamed', { name }) : name;
    },
    [data, t],
  );
  const handoffFor = useCallback(
    (pid: string | null | undefined, key: string): { name: string; run: boolean } | null => {
      const name = handlerLabelFor(pid, key);
      if (!name) return null;
      const proj = data.projectById(pid);
      const step = projectWorkflow(data.workflows, proj)?.steps.find((s) => s.status_key === key);
      return { name, run: isAgentAssignee(stepHandlerActor(step, proj)?.type) };
    },
    [data, handlerLabelFor],
  );
  /** 任意项目里的任务不能进入 key（命名工作流里没有这个状态）时，返回那个工作流的名字；能进入为 null。 */
  const blockedFor = useCallback(
    (pid: string | null | undefined, key: string): string | null => {
      const proj = data.projectById(pid);
      const wf = projectWorkflow(data.workflows, proj);
      return wf && !wf.is_default && !wf.steps.some((s) => s.status_key === key) ? wf.name : null;
    },
    [data],
  );
  const handlerLabel = useCallback((key: string) => handlerLabelFor(projectId, key), [handlerLabelFor, projectId]);

  return {
    data,
    loaded: data.loaded && !loadingProject,
    loadingProject,
    workflow,
    project,
    statuses,
    allStatuses: data.statuses,
    stepFor,
    isAllowed,
    handlerActor,
    handlerLabel,
    handlerLabelFor,
    handoffFor,
    blockedFor,
  };
}
