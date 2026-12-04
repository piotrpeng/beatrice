/**
 * Team 路由表：`#/team/:spaceId/<页面>`，挂在 router 里与 MainLayout 平级。
 * 页面文件都在 `pages/`，各项只改自己的页面文件。
 */
import { useEffect } from 'react';
import { Navigate, useNavigate, useSearchParams, type RouteObject } from 'react-router-dom';

import { RouteErrorFallback } from '@/components/error/RouteErrorFallback';
import { useAuth } from '@/contexts/AuthContext';
import { isTeamIssueWindow } from '@/lib/secondaryWindow';

import { loadMode, modeHomePath, resolveModePath } from './modeStore';
import { teamPath, teamSettingsPath, useTeamSpaceId } from './nav';
import { ONBOARDING_PATH } from './onboarding/onboardingCommon';
import { TeamOnboarding } from './onboarding/TeamOnboarding';
import { AutopilotDetailPage } from './pages/AutopilotDetailPage';
import { AutopilotsPage } from './pages/AutopilotsPage';
import { ChatPage } from './pages/ChatPage';
import { EmployeeDetailPage } from './pages/EmployeeDetailPage';
import { EmployeesPage } from './pages/EmployeesPage';
import { GoalDetailPage } from './pages/GoalDetailPage';
import { GoalsPage } from './pages/GoalsPage';
import { InboxPage } from './pages/InboxPage';
import { IssueDetailPage } from './pages/IssueDetailPage';
import { IssuesPage } from './pages/IssuesPage';
import { MemberDetailPage } from './pages/MemberDetailPage';
import { MyIssuesPage } from './pages/MyIssuesPage';
import { ProjectDetailPage } from './pages/ProjectDetailPage';
import { ProjectFilesPage } from './pages/ProjectFilesPage';
import { ProjectsPage } from './pages/ProjectsPage';
import { SkillDetailPage } from './pages/SkillDetailPage';
import { SkillsPage } from './pages/SkillsPage';
import { SquadDetailPage } from './pages/SquadDetailPage';
import { SquadsPage } from './pages/SquadsPage';
import { UsagePage } from './pages/UsagePage';
import { TeamIssueWindowLayout } from './TeamIssueWindowLayout';
import { TeamLayout } from './TeamLayout';

/**
 * 团队空间设置挪进了设置页：上次停在旧设置页的人重开桌面时（modeStore 记的路由）转到新地址。
 * 旧的「个人资料」分区并进了应用设置「通用」。
 */
function OldSettingsRedirect() {
  const spaceId = useTeamSpaceId();
  const [params] = useSearchParams();
  const { tab, ...extra } = Object.fromEntries(params);
  const to = tab === 'profile' ? '/settings' : teamSettingsPath(spaceId, tab, extra);
  return <Navigate to={to} replace />;
}

/** 不认识的子页面回本空间收件箱。用绝对路径：相对的 `inbox` 在 `automations` 下会拼成 `automations/inbox`，又进兜底，死循环。 */
function UnknownPageRedirect() {
  const spaceId = useTeamSpaceId();
  return <Navigate to={teamPath(spaceId, 'inbox')} replace />;
}

export const teamRoute: RouteObject = {
  path: 'team/:spaceId',
  // 任务详情弹出窗（?teamIssueWindow=1）只渲染任务详情，没有导航栏
  element: isTeamIssueWindow() ? <TeamIssueWindowLayout /> : <TeamLayout />,
  children: [
    {
      // 页面崩溃只占中间区域，左侧导航还能用
      errorElement: <RouteErrorFallback variant="section" />,
      children: [
        { index: true, element: <Navigate to="inbox" replace /> },
        // 收件箱右侧用嵌套路由嵌任务详情（inbox/IssueDetailEmbed）
        { path: 'inbox/*', element: <InboxPage /> },
        { path: 'my-issues', element: <MyIssuesPage /> },
        { path: 'chat', element: <ChatPage /> },
        { path: 'goals', element: <GoalsPage /> },
        { path: 'goals/:goalId', element: <GoalDetailPage /> },
        { path: 'issues', element: <IssuesPage /> },
        { path: 'issues/:issueId', element: <IssueDetailPage /> },
        { path: 'projects', element: <ProjectsPage /> },
        { path: 'projects/:projectId', element: <ProjectDetailPage /> },
        { path: 'projects/:projectId/files', element: <ProjectFilesPage /> },
        { path: 'autopilots', element: <AutopilotsPage /> },
        { path: 'autopilots/:autopilotId', element: <AutopilotDetailPage /> },
        { path: 'employees', element: <EmployeesPage /> },
        { path: 'employees/:employeeId', element: <EmployeeDetailPage /> },
        { path: 'squads', element: <SquadsPage /> },
        { path: 'squads/:squadId', element: <SquadDetailPage /> },
        { path: 'skills', element: <SkillsPage /> },
        { path: 'skills/:skillId', element: <SkillDetailPage /> },
        { path: 'members/:userId', element: <MemberDetailPage /> },
        { path: 'usage', element: <UsagePage /> },
        { path: 'settings', element: <OldSettingsRedirect /> },
        // 不认识的页面（版本切换后恢复了新版本才有的页面）回收件箱，不整页崩
        { path: '*', element: <UnknownPageRedirect /> },
      ],
    },
  ],
};

/** 新建团队空间流程（建空间 → 启用 Amadeus，整页、不挂 TeamLayout）：`#/team-onboarding` */
export const teamOnboardingRoute: RouteObject = {
  path: ONBOARDING_PATH.slice(1),
  element: <TeamOnboarding />,
  errorElement: <RouteErrorFallback />,
};

/** `/`：回到上次所在的模式（打开桌面、退出全局设置都走这里）；团队空间回到上次看的页面。 */
export function ModeIndexRedirect() {
  const { dataOwnerId } = useAuth();
  const navigate = useNavigate();
  const mode = loadMode(dataOwnerId);
  useEffect(() => {
    if (mode === 'solo') return;
    let alive = true;
    void resolveModePath(dataOwnerId, mode).then((path) => alive && navigate(path, { replace: true }));
    return () => {
      alive = false;
    };
  }, [dataOwnerId, mode, navigate]);
  // Solo 照旧回会话区（Solo 自己管停在哪）
  return mode === 'solo' ? <Navigate to={modeHomePath(mode)} replace /> : null;
}
