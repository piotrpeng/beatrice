/**
 * 目标列表：页头照项目列表（图标、大标题、个数、右侧「新建目标」），暂停的单独一组「等你处理」排最前，其余按状态分组
 * （推进中 / 已达成 / 已取消）。每行：状态圈、标题、暂停标、负责人、最近一次评估满足的条数、截止日期。点行进详情。
 */
import { PauseCircle, Plus, Target } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { Button } from '@/components/ui/button';

import { SkeletonRows } from '../components/LoadStates';
import { TeamPage } from '../components/TeamPage';
import { CreateGoalDialog } from '../goals/CreateGoalDialog';
import { useGoalErrorText } from '../goals/GoalActionBits';
import { GoalStatusIcon } from '../goals/GoalBits';
import { groupGoals, useGoals } from '../goals/model';
import { EmptyState } from '../inbox/EmptyState';
import { ActorAvatar } from '../avatar/ActorAvatar';
import { teamPath, useTeamSpaceId } from '../nav';
import { ProgressBar } from '../projects/controls';

export function GoalsPage() {
  const spaceId = useTeamSpaceId();
  return (
    <Goals spaceId={spaceId} />
  );
}

function Goals({ spaceId }: { spaceId: string }) {
  const { t } = useTranslation('teamGoals');
  const navigate = useNavigate();
  const { goals, loaded, error } = useGoals(spaceId);
  const errorText = useGoalErrorText();
  const [creating, setCreating] = useState(false);
  const groups = groupGoals(goals);
  const empty = loaded && goals.length === 0;
  const newButton = (size: 'sm' | 'md') => (
    <Button variant="cta" size={size} compact onClick={() => setCreating(true)}>
      <Plus className="h-3.5 w-3.5" />
      {t('page.new')}
    </Button>
  );

  return (
    <TeamPage headerVariant="list"
      title={t('page.title')}
      icon={Target}
      count={loaded ? t('page.count', { count: goals.length }) : undefined}
      // 加载完才出按钮：空列表放进空状态里、否则在页头，不会先在页头出现再被收走
      actions={loaded && !empty && newButton('md')}
    >
      <div className="flex h-full flex-col gap-5 px-6 py-4">
        {error && <p className="text-sm text-[var(--error-fg)]">{errorText(error)}</p>}
        {!loaded && <SkeletonRows rows={6} className="p-0" />}
        {empty && <EmptyState icon={Target} title={t('page.empty')} hint={t('page.emptyDescription')} action={newButton('sm')} />}
        {groups.map(({ group, goals: rows }) => (
          <section key={group} aria-label={group === 'paused' ? t('group.paused') : t(`status.${group}`)}>
            <h2 className="mb-1.5 flex items-center gap-2 px-1 text-sm font-medium">
              {group === 'paused' ? <PauseCircle className="h-3.5 w-3.5 text-[var(--warning-fg)]" aria-hidden /> : <GoalStatusIcon status={group} />}
              {group === 'paused' ? t('group.paused') : t(`status.${group}`)}
              <span className="tabular-nums text-[var(--text-tertiary)]">{rows.length}</span>
            </h2>
            <ul className="overflow-hidden rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)]">
              {rows.map((g) => {
                const { met, total } = g.evaluated ?? { met: 0, total: 0 };
                return (
                  <li key={g.id} className="border-b border-[var(--border-default)] last:border-b-0">
                    <button
                      type="button"
                      className="flex w-full items-center gap-3 px-4 py-2 text-left text-sm hover:bg-[var(--surface-hover)]"
                      onClick={() => navigate(teamPath(spaceId, `goals/${g.id}`))}
                      data-goal-id={g.id}
                    >
                      <span className="flex min-w-0 flex-1 items-center gap-2">
                        <span className="truncate" title={g.title}>{g.title}</span>
                      </span>
                      <span className="flex w-36 shrink-0 items-center gap-1.5 truncate text-[var(--text-secondary)]">
                        <ActorAvatar name={g.owner_name} type={g.owner_type} id={g.owner_id} hoverCard />
                        <span className="truncate">{g.owner_name}</span>
                      </span>
                      <span className="w-28 shrink-0" title={g.evaluated ? t('evaluation.progress', { met, total }) : t('evaluation.none')}>
                        {g.evaluated ? <ProgressBar done={met} total={total} /> : <span className="text-xs text-[var(--text-tertiary)]">—</span>}
                      </span>
                      <span className="w-24 shrink-0 text-right text-xs tabular-nums text-[var(--text-secondary)]">
                        {g.due_date ?? '—'}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
        ))}
      </div>
      <CreateGoalDialog
        open={creating}
        onOpenChange={setCreating}
        spaceId={spaceId}
        onCreated={(g) => navigate(teamPath(spaceId, `goals/${g.id}`))}
      />
    </TeamPage>
  );
}
