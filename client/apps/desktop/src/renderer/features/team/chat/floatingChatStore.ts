/**
 * 右下角浮动对话（照 Multica chat-store 的 floatingChatEnabled / isOpen 和 floating-chat-visibility）的状态：
 * - `enabled`：「显示右下角对话按钮」偏好（设置 → 个人 → 偏好设置），默认开，只存本机、所有团队空间共用
 * - `open`：面板开着没有，只在内存里；换页不关，重开桌面回到收起
 * - `askDockOpen`：任务详情的「私聊」分栏 / 抽屉开着。两个面板会叠在右下，所以它开着时浮钮和面板都不出，它一开浮动面板就收起
 * - 上次在浮动面板里用的那段对话，按团队空间各存一份（`lastFloatingChat`），没有就是新对话
 * - `size` / `expanded`：面板拖出来的大小和「展开」（照 Multica chatWidth / chatHeight / isExpanded），只存本机、所有团队空间共用；
 *   拖动边缘就退出展开
 */
import { useSyncExternalStore } from 'react';
import { FLOATING_CHAT_DEFAULT, type FloatingChatSize } from '@/components/layout/QuickChatPanelSize';

const ENABLED_KEY = 'kwork.team.floatingChat.enabled';
const QUICK_EMPLOYEE_KEY = (spaceId: string) => `kwork.team.floatingChat.employee:${spaceId}`;
const LAST_CHAT_KEY = (spaceId: string) => `kwork.team.floatingChat.last:${spaceId}`;
const SIZE_KEY = 'kwork.team.floatingChat.size';
const EXPANDED_KEY = 'kwork.team.floatingChat.expanded';

interface FloatingChatState {
  enabled: boolean;
  open: boolean;
  askDockOpen: boolean;
  newChatRequest: number;
  size: FloatingChatSize;
  expanded: boolean;
}

function readSize(): FloatingChatSize {
  try {
    const raw = JSON.parse(localStorage.getItem(SIZE_KEY) ?? 'null') as Partial<FloatingChatSize> | null;
    if (raw && Number(raw.width) > 0 && Number(raw.height) > 0) return { width: Number(raw.width), height: Number(raw.height) };
  } catch {
    /* 坏了就用默认大小 */
  }
  return FLOATING_CHAT_DEFAULT;
}

function readExpanded(): boolean {
  try {
    return localStorage.getItem(EXPANDED_KEY) === '1';
  } catch {
    return false;
  }
}

function readEnabled(): boolean {
  try {
    return localStorage.getItem(ENABLED_KEY) !== '0';
  } catch {
    return true;
  }
}

let state: FloatingChatState | null = null;
const listeners = new Set<() => void>();
const current = () =>
  (state ??= { enabled: readEnabled(), open: false, askDockOpen: false, newChatRequest: 0, size: readSize(), expanded: readExpanded() });
function patch(next: Partial<FloatingChatState>) {
  state = { ...current(), ...next };
  listeners.forEach((l) => l());
}

export function setFloatingChatEnabled(enabled: boolean) {
  try {
    localStorage.setItem(ENABLED_KEY, enabled ? '1' : '0');
  } catch {
    /* 存不了就只在本次生效 */
  }
  patch({ enabled, open: enabled && current().open });
}
export const setFloatingChatOpen = (open: boolean) => patch({ open });

/** 拖出来的大小：记下并退出展开 */
export function setFloatingChatSize(size: FloatingChatSize) {
  try {
    localStorage.setItem(SIZE_KEY, JSON.stringify(size));
    localStorage.removeItem(EXPANDED_KEY);
  } catch {
    /* 存不了就只在本次生效 */
  }
  patch({ size, expanded: false });
}

export function setFloatingChatExpanded(expanded: boolean) {
  try {
    if (expanded) localStorage.setItem(EXPANDED_KEY, '1');
    else localStorage.removeItem(EXPANDED_KEY);
  } catch {
    /* 存不了就只在本次生效 */
  }
  patch({ expanded });
}
export const toggleFloatingChat = () => patch({ open: !current().open });
export function startNewFloatingChat(spaceId: string): void {
  if (current().open && !lastFloatingChat(spaceId)) {
    patch({ open: false });
    return;
  }
  rememberFloatingChat(spaceId, null);
  patch({ open: true, newChatRequest: current().newChatRequest + 1 });
}
export function selectFloatingChat(spaceId: string, chatId: string): void {
  if (current().open && lastFloatingChat(spaceId) === chatId) {
    patch({ open: false });
    return;
  }
  rememberFloatingChat(spaceId, chatId);
  patch({ open: true, newChatRequest: current().newChatRequest + 1 });
}

export const setAskDockOpen = (askDockOpen: boolean) => patch(askDockOpen ? { askDockOpen, open: false } : { askDockOpen });

export function useFloatingChatState(): FloatingChatState {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    current,
  );
}

/** 「对话」页已经整页显示同一段对话，浮动的那份就是重复（照 Multica isFloatingChatRouteSuppressed） */
export function isFloatingChatRouteSuppressed(pathname: string, chatPath: string): boolean {
  return pathname === chatPath || pathname.startsWith(`${chatPath}/`);
}

/** 浮钮和面板出不出：开关开着、不在「对话」页、任务详情的「私聊」没开 */
/** 快捷键开关浮动面板的闸：开关开着、不在「对话」页（照 Multica canToggleFloatingChat） */
export function canToggleFloatingChat(pathname: string, chatPath: string): boolean {
  return current().enabled && !isFloatingChatRouteSuppressed(pathname, chatPath);
}

/** 任务详情的「私聊」开着没有（开着时 Ctrl/⌘J 关它，不开浮动面板） */
export const isAskDockOpen = () => current().askDockOpen;

export function useFloatingChatVisible(pathname: string, chatPath: string): boolean {
  const { enabled, askDockOpen } = useFloatingChatState();
  return enabled && !askDockOpen && !isFloatingChatRouteSuppressed(pathname, chatPath);
}

export function setFloatingChatEmployee(spaceId: string, employeeId: string | null): void {
  try {
    if (employeeId) localStorage.setItem(QUICK_EMPLOYEE_KEY(spaceId), employeeId);
    else localStorage.removeItem(QUICK_EMPLOYEE_KEY(spaceId));
  } catch {
    return;
  }
  listeners.forEach((listener) => listener());
}

export function useFloatingChatEmployee(spaceId: string): string | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => {
      try {
        return localStorage.getItem(QUICK_EMPLOYEE_KEY(spaceId));
      } catch {
        return null;
      }
    },
  );
}

export function lastFloatingChat(spaceId: string): string | null {
  try {
    return localStorage.getItem(LAST_CHAT_KEY(spaceId));
  } catch {
    return null;
  }
}

export function rememberFloatingChat(spaceId: string, chatId: string | null) {
  if (lastFloatingChat(spaceId) === chatId) return;
  try {
    if (chatId) localStorage.setItem(LAST_CHAT_KEY(spaceId), chatId);
    else localStorage.removeItem(LAST_CHAT_KEY(spaceId));
  } catch {
    /* 存不了就下次重新开始 */
    return;
  }
  patch({});
}

/** 测试用：丢掉内存状态，下次从 localStorage 重读。 */
export function resetFloatingChatForTest() {
  state = null;
}
