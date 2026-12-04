/**
 * 我的任务：全部（下面三类的并集，对应 Multica「全部」）/ 分配给我 / 我创建的 / 我的数字员工和小队（我的数字员工或我所在小队负责的，对应 Multica「我的智能体和小队」）。
 * 标题旁是任务数和 Solo 同款分段页签，选中的页签在地址 `?scope=` 上（从任务详情返回时还在原页签）。
 * 一个任务都没有时居中空状态 + 「新建任务」，看板列 / 列表组头的「+」预填那一组的状态（在「分配给我」里新建默认分给自己）。
 */
import { ListTodo, Plus } from 'lucide-react';
import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { SegmentedControl } from '@/components/ui/segmented-control';

import { TeamPage } from '../components/TeamPage';
import { EmptyState } from '../inbox/EmptyState';
import { useSavedViews } from '../issue-views/SavedViews';
import { CreateIssueDialog, type IssueDraft } from '../issues/CreateIssueDialog';
import { useIssueCreatedToast } from '../issues/createdToast';
import { IssuesView } from '../issues/IssuesView';
import type { MyIssuesScope } from '../issues/useIssues';
import { useTeamSpaceId } from '../nav';
import { useTeamMe } from '../useTeamMe';

const SCOPES: MyIssuesScope[] = ['all', 'assigned', 'created', 'involved'];

function parseScope(value: string | null | undefined): MyIssuesScope | undefined {
  return SCOPES.find((scope) => scope === value);
}

export function MyIssuesPage() {
  const { t } = useTranslation('teamIssues');
  const spaceId = useTeamSpaceId();
  const me = useTeamMe();
  const [params, setParams] = useSearchParams();
  const saved = useSavedViews(spaceId, 'my');
  const viewId = params.get('view');
  const active = saved.views.find((view) => view.id === viewId);
  const scope = active ? parseScope(active.config.my_scope) ?? 'all' : parseScope(params.get('scope')) ?? 'assigned';
  const [creating, setCreating] = useState<Partial<IssueDraft> | null>(null);
  const mine: Partial<IssueDraft> = scope === 'assigned' && me ? { assignee_type: 'member', assignee_id: me.id } : {};
  const onCreated = useIssueCreatedToast(spaceId);
  const [total, setTotal] = useState<number | null>(null);
  const onTotal = useCallback((n: number) => setTotal(n), []);
  const [refreshing, setRefreshing] = useState(false);
  const setScope = (s: MyIssuesScope) =>
    setParams(
      (p) => {
        p.delete('view');
        if (s === 'assigned') p.delete('scope');
        else p.set('scope', s);
        return p;
      },
      { replace: true },
    );
  const scopePicker = (
    <SegmentedControl
      role="tablist"
      aria-label={t('page.myIssues')}
      value={scope}
      options={SCOPES.map((s) => ({ value: s, label: t(`my.${s}`) }))}
      onValueChange={setScope}
      height={30}
      optionHeight={26}
      className="font-normal"
      style={WINDOW_NO_DRAG_STYLE}
    />
  );
  return (
    <>
      <TeamPage headerVariant="list" title={t('page.myIssues')} icon={ListTodo}
        count={total !== null ? t('list.count', { count: total }) : undefined}
        refreshing={refreshing || (!!viewId && !saved.loaded)} actions={scopePicker}>
        <div className="h-full">
          {(!viewId || saved.loaded) && <IssuesView
            key={`${spaceId}.${scope}`}
            spaceId={spaceId}
            scope={scope}
            savedViews
            storageKey={`team.issues.view.${spaceId}.my`}
            defaultMode="board"
            onTotal={onTotal}
            onRefreshing={setRefreshing}
            onCreate={(defaults) => setCreating({ ...mine, ...(defaults as Partial<IssueDraft>) })}
            empty={
              <EmptyState
                icon={ListTodo}
                title={t(`my.empty.${scope}`)}
                action={
                  <Button variant="primary" size="sm" compact onClick={() => setCreating(mine)}>
                    <Plus className="h-3.5 w-3.5" />
                    {t('create.button')}
                  </Button>
                }
              />
            }
          />}
        </div>
      </TeamPage>
      <CreateIssueDialog
        spaceId={spaceId}
        open={creating !== null}
        onOpenChange={(o) => !o && setCreating(null)}
        defaults={creating ?? undefined}
        onCreated={onCreated}
      />
    </>
  );
}
