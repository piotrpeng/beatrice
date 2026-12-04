/**
 * 成员详情（照 Multica members/member-detail-page）：面包屑「成员 / 名字」，标题区头像、名字、角色徽标；
 * 下面是他的任务（照 Multica ActorIssuesPanel：「已分配 / 已创建」两档，任务页同一个列表，只有列表视图）。
 * Multica 详情页不列名下智能体（只在悬停卡里有），我们在标题区多一行名下的数字员工，点了进员工详情（ADR-0025）。
 * 成员已离开团队空间时显示「未找到该成员」；成员名册还没取到时画头像、名字和任务列表的骨架，不先闪「未找到」。
 */
import { ListTodo, UserRound } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams } from 'react-router-dom';

import { SETTINGS_CARD_CLASS } from '@/components/settings/settingsRowClasses';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { cn } from '@/lib/utils';

import { Skeleton, SkeletonRows } from '../components/LoadStates';
import { TeamPage } from '../components/TeamPage';
import { TeamBreadcrumb } from '../components/TeamBreadcrumb';
import { ActorFace } from '../avatar/ActorAvatar';
import { ZoomableAvatar } from '@/components/avatar/ZoomableAvatar';
import { EmptyState } from '../inbox/EmptyState';
import { useIssueCatalog } from '../issues/catalog';
import { CreateIssueDialog, type IssueDraft } from '../issues/CreateIssueDialog';
import { useIssueCreatedToast } from '../issues/createdToast';
import { IssuesView } from '../issues/IssuesView';
import { RoleBadge, useOwnedEmployees } from '../members/MemberBits';
import { teamPath, teamSettingsPath, useTeamSpaceId } from '../nav';
import { useTeamMe } from '../useTeamMe';

type WorkScope = 'assigned' | 'created';

export function MemberDetailPage() {
  const spaceId = useTeamSpaceId();
  return (
    <MemberDetail spaceId={spaceId} />
  );
}

function MemberDetail({ spaceId }: { spaceId: string }) {
  const { t } = useTranslation('teamSpaces');
  const { userId = '' } = useParams<{ userId: string }>();
  const navigate = useNavigate();
  const catalog = useIssueCatalog();
  const me = useTeamMe();
  const member = catalog.members.find((m) => m.user_id === userId);
  const owned = useOwnedEmployees(userId);
  const name = member ? member.display_name || member.username : '';

  const title = (
    <TeamBreadcrumb
      segments={[{ label: t('member.breadcrumb'), to: teamSettingsPath(spaceId, 'members') }]}
      leaf={
        member && (
          <>
            <ActorFace type="member" id={member.user_id} name={name} size="sm" />
            <span className="truncate" title={name}>
              {name}
            </span>
          </>
        )
      }
    />
  );

  if (!member) {
    return (
      <TeamPage title={title}>
        {!catalog.loaded ? (
          <div>
            <div className="flex items-center gap-4 px-6 pt-6">
              <Skeleton className="h-14 w-14 shrink-0 rounded-full" />
              <div className="flex flex-col gap-2">
                <Skeleton className="h-5 w-40" />
                <Skeleton className="h-4 w-20" />
              </div>
            </div>
            <SkeletonRows rows={6} className="mt-6 px-6" />
          </div>
        ) : (
          <div className="flex flex-col items-center justify-center gap-3 px-6 py-16 text-center">
            <UserRound className="h-8 w-8 text-[var(--text-tertiary)]" aria-hidden />
            <div>
              <p className="text-sm font-medium text-[var(--text-primary)]">{t('member.notFound')}</p>
              <p className="mt-1 text-12 text-[var(--text-secondary)]">{t('member.notFoundHint')}</p>
            </div>
          </div>
        )}
      </TeamPage>
    );
  }

  return (
    <TeamPage title={title}>
      {/* 头部和列表一起撑满滚动区，列表卡片才能正好填到窗口底 */}
      <div className="flex min-h-full flex-col">
        <header className="flex min-w-0 items-start gap-4 px-6 pt-6" data-testid="member-detail">
          <ZoomableAvatar kind="member" avatar={member.avatar} name={name} />
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
              <h2 className="min-w-0 truncate text-20 font-semibold text-[var(--settings-section-title)]" title={name}>
                {name}
              </h2>
              <RoleBadge role={member.role} />
              {member.user_id === me?.id && <span className="text-12 text-[var(--text-tertiary)]">{t('members.you')}</span>}
            </div>
            {owned.length > 0 && (
              <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-12 text-[var(--text-secondary)]">
                <span>{t('member.employees', { count: owned.length })}</span>
                {owned.map((e) => (
                  <button
                    key={e.id}
                    type="button"
                    className="inline-flex max-w-48 items-center gap-1 rounded-full bg-[var(--surface-chip)] py-0.5 pl-0.5 pr-2 text-[var(--text-primary)] hover:bg-[var(--surface-hover)]"
                    onClick={() => navigate(teamPath(spaceId, `employees/${encodeURIComponent(e.id)}`))}
                  >
                    <ActorFace type="employee" id={e.id} name={e.name} size="sm" />
                    <span className="truncate">{e.name}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </header>
        <div className="flex flex-1 flex-col px-6 py-5">
          <WorkPanel spaceId={spaceId} userId={member.user_id} />
        </div>
      </div>
    </TeamPage>
  );
}

/** 他的任务：分配给他的 / 他建的（和数字员工详情「工作」页签同一套列表） */
function WorkPanel({ spaceId, userId }: { spaceId: string; userId: string }) {
  const { t } = useTranslation('teamSpaces');
  const [scope, setScope] = useState<WorkScope>('assigned');
  const [creating, setCreating] = useState<Partial<IssueDraft> | null>(null);
  const onCreated = useIssueCreatedToast(spaceId);
  const fixed = useMemo(
    () => (scope === 'assigned' ? { assignee: [`member:${userId}`] } : { creator: [`member:${userId}`] }),
    [scope, userId],
  );
  return (
    <div className="flex flex-1 flex-col gap-3">
      <SegmentedControl<WorkScope>
        role="tablist"
        aria-label={t('member.work.label')}
        value={scope}
        options={(['assigned', 'created'] as WorkScope[]).map((s) => ({ value: s, label: t(`member.work.${s}`), title: t(`member.work.${s}Hint`) }))}
        onValueChange={setScope}
        height={30}
        optionHeight={26}
        className="self-start"
      />
      {/* 跟着窗口高：撑满页签下剩下的地方；窗口太矮时留 400px，整页滚 */}
      <div className={cn(SETTINGS_CARD_CLASS, 'relative min-h-[400px] flex-1 overflow-hidden')}>
        <div className="absolute inset-0">
          <IssuesView
            key={`${userId}.${scope}`}
            spaceId={spaceId}
            fixed={fixed}
            listOnly
            storageKey={`team.issues.view.${spaceId}.member`}
            onCreate={(defaults) => setCreating(defaults as Partial<IssueDraft>)}
            empty={<EmptyState icon={ListTodo} title={t(`member.work.empty.${scope}`)} />}
          />
        </div>
      </div>
      <CreateIssueDialog
        spaceId={spaceId}
        open={creating !== null}
        onOpenChange={(o) => !o && setCreating(null)}
        defaults={creating ?? undefined}
        onCreated={onCreated}
      />
    </div>
  );
}
