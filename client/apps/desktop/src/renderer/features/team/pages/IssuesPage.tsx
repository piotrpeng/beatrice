/**
 * 任务页：保存的视图、范围页签、筛选排序、列表 / 看板 / 表格 / 泳道 / 甘特、批量操作、新建任务（照 Multica issues-page）。
 * 页头照 Solo 自动化页一行：图标、大标题、当前显示的条数、右侧「新建任务」（空空间也在）。空状态正中说明任务能做什么，
 * 下面「用对话拆解需求」把一句开头写进新对话草稿再进对话页，让数字员工问清楚后拆成任务（照 Multica #9843）。
 * 在列表组 / 看板列上点「+」新建时预填那一组的值；建好后提示「已创建 · 查看」，留在当前视图，列表里滚到新任务、短暂高亮。
 */
import { ListTodo, MessageSquare, Plus } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useSearchParams } from 'react-router-dom';

import { Button } from '@/components/ui/button';

import { prefillNewChat } from '../chat/newChatDraft';
import { TeamPage } from '../components/TeamPage';
import { EmptyState } from '../inbox/EmptyState';
import { BUILTIN_VIEWS } from '../issue-views/builtinViews';
import { CreateIssueDialog, type IssueDraft } from '../issues/CreateIssueDialog';
import { useIssueCreatedToast } from '../issues/createdToast';
import { IssuesView } from '../issues/IssuesView';
import type { TeamIssue } from '../issues/types';
import { teamPath, useTeamSpaceId } from '../nav';

export function IssuesPage() {
  const { t } = useTranslation('teamIssues');
  const { t: tTeam } = useTranslation('team');
  const spaceId = useTeamSpaceId();
  const toastCreated = useIssueCreatedToast(spaceId);
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const builtin = BUILTIN_VIEWS.find((view) => view.fixed && view.key === params.get('view'));
  const [creating, setCreating] = useState<Partial<IssueDraft> | null>(null);
  const [total, setTotal] = useState<number | null>(null);
  const [created, setCreated] = useState<string | null>(null);
  useEffect(() => {
    if (!created) return;
    const h = setTimeout(() => setCreated(null), 2000);
    return () => clearTimeout(h);
  }, [created]);
  const onTotal = useCallback((n: number) => setTotal(n), []);
  const [refreshing, setRefreshing] = useState(false);
  const onCreated = (issue: TeamIssue) => {
    setCreated(issue.id);
    toastCreated(issue);
  };
  const view = (
    <IssuesView
      key={`${spaceId}:${builtin?.key ?? ''}`}
      spaceId={spaceId}
      fixed={builtin?.fixed}
      storageKey={builtin ? `team.issues.view.${spaceId}.builtin.${builtin.key}` : undefined}
      savedViews={!builtin}
      defaultMode="board"
      onCreate={(defaults) => setCreating(defaults as Partial<IssueDraft>)}
      onTotal={onTotal}
      onRefreshing={setRefreshing}
      empty={
        <EmptyState
          icon={ListTodo}
          title={t('list.empty')}
          action={
            <Button variant="secondary" size="sm" compact onClick={() => {
              prefillNewChat(spaceId, t('list.breakDownPrompt'));
              navigate(teamPath(spaceId, 'chat'));
            }}>
              <MessageSquare className="h-3.5 w-3.5" />
              {t('list.breakDownWithChat')}
            </Button>
          }
        />
      }
      highlightId={created}
    />
  );
  return (
    <>
      <TeamPage headerVariant="list"
        title={builtin ? tTeam(`search.builtinViews.${builtin.key}`) : t('page.issues')}
        icon={builtin?.icon ?? ListTodo}
        count={total !== null ? t('list.count', { count: total }) : undefined}
        refreshing={refreshing}
        actions={
          <Button variant="cta" size="md" compact onClick={() => setCreating({})}>
            <Plus className="h-3.5 w-3.5" />
            {t('create.button')}
          </Button>
        }
      >
        {view}
      </TeamPage>
      <CreateIssueDialog
        spaceId={spaceId}
        open={creating !== null}
        onOpenChange={(open) => !open && setCreating(null)}
        defaults={creating ?? undefined}
        onCreated={onCreated}
      />
    </>
  );
}
