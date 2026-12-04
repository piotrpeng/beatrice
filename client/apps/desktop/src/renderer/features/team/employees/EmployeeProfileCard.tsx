/**
 * 数字员工头像的悬停资料卡（照 Multica AgentProfileCard）：头像、名字、当前负载，描述，引擎 · 模型、Skills、所有者；
 * 右上角悬停才出现的「详情 →」进员工页（设置页签从详情页或列表「⋯ → 编辑」进）。Multica 这里写「运行时 / 在线」，我们的员工没有运行时，换成引擎 · 模型和负载。
 * 卡片自己不放头像链接（它就是悬停卡的内容）。数据在打开时才取，走团队共享缓存，随实时事件刷新。
 */
import { useQuery } from '@tanstack/react-query';
import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useInRouterContext, useNavigate } from 'react-router-dom';

import { ActorFace } from '../avatar/ActorAvatar';
import { useIssueCatalog } from '../issues/catalog';
import { teamPath } from '../nav';
import { teamQueryClient } from '../query/client';
import { employeeDetailOptions } from '../query/pageQueries';
import { activeRunsOptions } from '../query/queries';
import { Skeleton } from '../components/LoadStates';
import { WorkloadBadge } from './EmployeeBits';
import { ENGINE_LABEL, workloadOf, type TeamEmployee } from './types';

export function EmployeeProfileCard({ employeeId }: { employeeId: string }) {
  const { t } = useTranslation('teamEmployees');
  const inRouter = useInRouterContext();
  const { spaceId } = useIssueCatalog();
  // 和员工详情页、员工列表同一份缓存：改名、换头像、换模型的实时事件一到就跟着变
  const empQ = useQuery(employeeDetailOptions(spaceId, employeeId), teamQueryClient);
  const emp = empQ.isPending ? undefined : (empQ.data ?? null);
  // 取不到负载（没权限、网络错）就不显示，不当成「空闲」
  const runs = useQuery({ ...activeRunsOptions(spaceId), enabled: !!spaceId && !!emp && !emp.archived_at }, teamQueryClient).data ?? null;

  if (emp === undefined) {
    return <Skeleton className="h-10 rounded" aria-busy />;
  }
  if (!emp)
    return <p className="text-12 text-[var(--text-secondary)]">{t('profileCard.unavailable')}</p>;
  const skills = emp.skills.filter((s) => s.enabled).map((s) => s.name);
  const load = runs ? workloadOf(runs, emp.id) : null;
  return (
    <div className="group flex flex-col gap-3 text-left" data-hover-card="employee">
      <div className="flex items-start gap-3">
        <ActorFace type="employee" id={emp.id} name={emp.name} avatar={emp.avatar} size="xl" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-13 font-semibold text-[var(--text-primary)]">
              {emp.name}
            </span>
            {emp.archived_at && (
              <span className="shrink-0 rounded-md bg-[var(--surface-chip)] px-1.5 py-0.5 text-11 font-medium text-[var(--text-secondary)]">
                {t('profileCard.archived')}
              </span>
            )}
          </div>
          {load && <WorkloadBadge {...load} />}
        </div>
        {!emp.archived_at && inRouter && <DetailLink employee={emp} />}
      </div>
      {emp.description && (
        <p className="line-clamp-2 text-[var(--text-secondary)]">{emp.description}</p>
      )}
      <div className="flex flex-col gap-1.5">
        <Meta label={t('profileCard.engineModel')}>
          {ENGINE_LABEL[emp.engine] ?? emp.engine} · {emp.model}
        </Meta>
        {skills.length > 0 && <Meta label={t('profileCard.skills')}>{skills.join('、')}</Meta>}
        {emp.owner_name && (
          <Meta label={t('profileCard.owner')}>
            <span className="inline-flex items-center gap-1 align-middle">
              <ActorFace type="member" id={emp.owner_id} name={emp.owner_name} />
              {emp.owner_name}
            </span>
          </Meta>
        )}
      </div>
    </div>
  );
}

function Meta({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline gap-2">
      <span className="w-20 shrink-0 text-[var(--text-secondary)]">{label}</span>
      <span
        className="min-w-0 truncate text-[var(--text-primary)]"
        title={typeof children === 'string' ? children : undefined}
      >
        {children}
      </span>
    </div>
  );
}

function DetailLink({ employee }: { employee: TeamEmployee }) {
  const { t } = useTranslation('teamEmployees');
  const navigate = useNavigate();
  return (
    <button
      type="button"
      className="mr-1 mt-0.5 shrink-0 text-12 text-[var(--msg-link)] opacity-0 transition-opacity focus-visible:opacity-100 group-hover:opacity-100"
      onClick={() =>
        navigate(teamPath(employee.space_id, `employees/${encodeURIComponent(employee.id)}`))
      }
    >
      {t('profileCard.detailLink')}
    </button>
  );
}
