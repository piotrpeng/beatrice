/** 项目详情右栏「目标」卡片：本项目下有任务挂着的目标（状态圈、标题、暂停标、最近一次评估满足的条数），暂停的排最前，点了进目标详情。没有就不出。 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { SidebarSectionHeader } from '../issues/detail/SidebarSectionHeader';
import { teamPath } from '../nav';
import { GoalPausedTag, GoalStatusIcon } from './GoalBits';
import { isHalted, useGoals } from './model';

export function ProjectGoals({ spaceId, projectId }: { spaceId: string; projectId: string }) {
  const { t } = useTranslation('teamGoals');
  const navigate = useNavigate();
  const { goals } = useGoals(spaceId, { project_id: projectId });
  const [open, setOpen] = useState(true);
  if (!goals.length) return null;
  return (
    <section
      aria-label={t('project.title')}
      className="rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)] p-3.5"
    >
      <SidebarSectionHeader title={t('project.title')} open={open} onToggle={() => setOpen(!open)} />
      {open && <ul className="-mx-1.5 space-y-0.5 pl-2">
        {[...goals].sort((a, b) => Number(isHalted(b)) - Number(isHalted(a))).map((g) => {
          return (
            <li key={g.id}>
              <button
                type="button"
                className="flex w-full items-center gap-2 rounded-md px-1.5 py-1 text-left text-sm hover:bg-[var(--surface-hover)]"
                onClick={() => navigate(teamPath(spaceId, `goals/${g.id}`))}
              >
                <GoalStatusIcon status={g.status} />
                <span className="min-w-0 flex-1 truncate" title={g.title}>{g.title}</span>
                {isHalted(g) && <GoalPausedTag />}
                {g.evaluated && (
                  <span className="shrink-0 text-xs tabular-nums text-[var(--text-tertiary)]" title={t('evaluation.progress', g.evaluated)}>
                    {g.evaluated.met}/{g.evaluated.total}
                  </span>
                )}
              </button>
            </li>
          );
        })}
      </ul>}
    </section>
  );
}
