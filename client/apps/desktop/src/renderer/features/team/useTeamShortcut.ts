/**
 * Team 快捷键：登记在应用级快捷键表里（shared/appShortcuts 的 team-*，「应用设置 → 键盘快捷键 → 团队」可改绑）。
 * 能绑单键的条目（allowBareKey，照 Multica allowInEditable=false）在焦点落在输入框里、或有弹窗 / 菜单 / 下拉开着时让路，
 * 其余（Ctrl/⌘K、Ctrl/⌘J）哪里都生效。`run` 传 null 时不挂。
 *
 *   useTeamShortcut('team-new-issue', openCreateIssue);
 */
import { useLocation, useNavigate } from 'react-router-dom';

import { getAppShortcutDefinition, type AppShortcutId } from '../../../shared/appShortcuts';
import { useAppShortcut } from '@/hooks/useAppShortcut';

import { canToggleFloatingChat, isAskDockOpen, startNewFloatingChat, toggleFloatingChat, useFloatingChatState } from './chat/floatingChatStore';
import { pickerOwnsKey } from './components/pickerKeys';
import { teamPath, teamSettingsPath } from './nav';

const LAYER = '[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"],[data-radix-popper-content-wrapper]';

/** 焦点在可编辑的地方，或页面上有弹层开着（照 Multica isEditableShortcutTarget + isPortalLayerShortcutTarget） */
export function shortcutBlocked(target: EventTarget | null): boolean {
  const el = target instanceof HTMLElement ? target : null;
  if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || el.closest('[contenteditable="true"]'))) return true;
  return shortcutLayerOpen();
}

/** 页面上有弹窗 / 菜单 / 下拉开着 */
export function shortcutLayerOpen(): boolean {
  return document.querySelector(LAYER) !== null;
}

export function useTeamShortcut(id: AppShortcutId, run: (() => void) | null): void {
  const bare = Boolean(getAppShortcutDefinition(id).allowBareKey);
  useAppShortcut(
    id,
    (e) => {
      if (!run || (bare && shortcutBlocked(e.target)) || pickerOwnsKey(e)) return false;
      run();
      return true;
    },
    { enabled: Boolean(run) },
  );
}

/** 各页跳转（默认不绑键，照 Multica go*），和左侧导航同一份页面列表 */
const GO_PAGES = [
  'inbox', 'my-issues', 'chat', 'goals', 'issues', 'projects', 'autopilots', 'employees', 'squads', 'skills', 'usage', 'settings',
] as const;

/**
 * 整个 Team 布局共用的快捷键（照 Multica GlobalShortcuts）：后退 / 前进、各页跳转、开关对话。
 * 开关对话（照 Multica toggleChat）：开关右下角浮动对话（chat/FloatingChat）；任务详情的「私聊」开着时关它
 * （两个面板不叠）；「对话」页（同一段对话已整页显示）和设置里关了浮动对话时不生效。
 */
export function useTeamGlobalShortcuts(spaceId: string): void {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const chatPath = teamPath(spaceId, 'chat');
  const { enabled: floatingChatEnabled } = useFloatingChatState();

  useTeamShortcut('team-go-back', () => navigate(-1));
  useTeamShortcut('team-go-forward', () => navigate(1));
  useTeamShortcut('team-toggle-chat', () => {
    if (isAskDockOpen()) document.querySelector<HTMLButtonElement>('[data-team-ask-employee]')?.click();
    else if (canToggleFloatingChat(pathname, chatPath)) toggleFloatingChat();
  });
  useTeamShortcut('team-new-floating-chat', floatingChatEnabled && canToggleFloatingChat(pathname, chatPath) ? () => {
    if (isAskDockOpen()) document.querySelector<HTMLButtonElement>('[data-team-ask-employee]')?.click();
    startNewFloatingChat(spaceId);
  } : null);
  for (const page of GO_PAGES) {
    // GO_PAGES 是常量，每次渲染调用顺序不变
    // eslint-disable-next-line react-hooks/rules-of-hooks
    useTeamShortcut(`team-go-${page}`, () => {
      const to = page === 'settings' ? teamSettingsPath(spaceId) : teamPath(spaceId, page);
      if (pathname !== to) navigate(to);
    });
  }
}
