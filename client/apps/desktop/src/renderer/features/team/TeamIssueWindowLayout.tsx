/**
 * Team 任务详情弹出窗（`?teamIssueWindow=1`，main/secondary-windows.ts openTeamIssueInNewWindow）的整页布局：
 * 照 Multica 的 issue window，只渲染一个任务详情，没有导航栏。登录态、Team 数据、实时事件和主窗共用。
 *
 * 只收任务详情路由：窗口里点到别的页面（项目、数字员工、成员……）弹一条提示并留在原任务，
 * 想看的页面去主窗口；删除任务后会跳到任务列表，这时直接关窗。
 */
import { useEffect, useRef, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { Outlet, useLocation, useNavigate } from 'react-router-dom';

import { CHROME_ACTIONS_GEOMETRY } from '@/components/layout/chromeActionsGeometry';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { WindowControls } from '@/components/title-bar/WindowControls';
import { toast } from '@/lib/toast';

import { SpaceCatalogProvider } from './issues/catalog';
import { TeamQueryProvider } from './query/TeamQueryProvider';

/** `/team/<空间>/issues/<任务>`，不含收件箱等嵌套 */
const ISSUE_DETAIL_PATH = /^\/team\/[^/]+\/issues\/[^/]+\/?$/;
const ISSUE_LIST_PATH = /^\/team\/[^/]+\/issues\/?$/;

export function TeamIssueWindowLayout() {
  return (
    <TeamQueryProvider>
      <SpaceCatalogProvider>
        <IssueWindow />
      </SpaceCatalogProvider>
    </TeamQueryProvider>
  );
}

function IssueWindow() {
  const { t } = useTranslation('teamIssues');
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  const lastIssue = useRef<string | null>(null);
  const isMac = window.electronAPI?.platform === 'darwin';
  const onIssue = ISSUE_DETAIL_PATH.test(pathname);

  useEffect(() => {
    if (onIssue) {
      lastIssue.current = `${pathname}${search}`;
      return;
    }
    if (ISSUE_LIST_PATH.test(pathname)) {
      window.close();
      return;
    }
    toast.info(t('window.mainOnly'));
    if (lastIssue.current) navigate(lastIssue.current, { replace: true });
  }, [onIssue, pathname, search, navigate, t]);

  return (
    <div className="relative flex h-screen bg-content-area text-foreground" data-team-issue-window="true">
      {/* 红绿灯占左边一段，页面标题行用 --team-chrome-inset 让位 */}
      <main
        className="flex min-w-0 flex-1 overflow-hidden bg-content-area"
        style={{ '--team-chrome-inset': isMac ? `${CHROME_ACTIONS_GEOMETRY.macTrafficLightLeft}px` : '0px' } as CSSProperties}
      >
        {onIssue && <Outlet />}
      </main>
      {!isMac && (
        <div className="absolute right-0 top-0 z-50 flex h-[46px] items-center pr-2" style={WINDOW_NO_DRAG_STYLE}>
          <WindowControls />
        </div>
      )}
    </div>
  );
}
