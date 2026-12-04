/**
 * 新建任务没选负责人、项目的工作流在起始列交给某人时，属性行上方一行小字「创建后交给 X」（照 Multica create-issue
 * WorkflowHandoffHint）：服务端建任务时就按这一列交接（workflows.prepare_issue_write）。
 */
import { useTranslation } from 'react-i18next';

import { ActorAvatar } from '../avatar/ActorAvatar';
import { useIssueStatuses } from './useIssueStatuses';

export function CreateHandoffHint({ spaceId, projectId, status }: { spaceId: string; projectId: string | null; status: string }) {
  const { t } = useTranslation('teamWorkflows');
  // 没选项目就不取工作流数据
  const flow = useIssueStatuses(projectId ? spaceId : '', projectId);
  const label = flow.handlerLabel(status);
  if (!label) return null;
  const actor = flow.handlerActor(status);
  return (
    <div aria-live="polite" data-testid="create-handoff-hint" className="flex shrink-0 items-center gap-1.5 px-6 pb-1 text-xs text-[var(--text-secondary)]">
      {actor && <ActorAvatar name={flow.data.actorName(actor.type, actor.id) || label} type={actor.type} id={actor.id} />}
      <span className="truncate">{t('createHandoffHint', { name: label })}</span>
    </div>
  );
}
