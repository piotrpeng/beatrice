/**
 * 终端默认 shell 偏好的 main 进程持久化（electron-store 后端）。
 *
 * 跟 `sidebarSettingsStore.ts` 同款 pattern：单独 JSON 文件（`userData/terminal-prefs.json`），
 * 跨 dev (http://localhost) / installed (file://) 共享。
 *
 * 设计取舍：不走 Drizzle 表，因为这是单值偏好，不值得跑 migration；电池容量小、
 * 启动开销也小。如果未来加更多终端偏好（per-tab 设置等）再统一迁过去。
 */
// Modified by the Kwork project.

import Store from 'electron-store';

import type { ShellId } from './shellResolver.js';

/**
 * 终端面板停靠在哪。终端属于工作区、可以在两种宿主里显示同一组终端，用户按手头
 * 的事切换：读代码时贴右栏、跑长命令时拉到底部横条。偏好是全局的（不是每工作区
 * 各记一份）——「我习惯把终端放哪」不随项目变。
 *
 * 缺省是底部：终端输出是横着读的，底部横条能给到全宽。VS Code
 * （`terminal.integrated.defaultLocation`）与 Codex（`defaultTerminalLocation`）
 * 的缺省同样是底部。切换入口在终端页签的右键菜单里，不占页签行宽度。
 */
export type TerminalDock = 'sidebar' | 'bottom';

interface TerminalPrefsShape {
  /** 'auto' = 走 resolveAutoDetectShell；具体 id = 锁定该 shell（不可用时仍 fallback auto） */
  defaultShellPref: ShellId;
  dock: TerminalDock;
}

const VALID_SHELL_IDS: ReadonlySet<ShellId> = new Set<ShellId>([
  'auto',
  'zsh',
  'bash',
  'fish',
  'sh',
  'pwsh',
  'powershell',
  'cmd',
  'gitbash',
  'wsl',
]);

const VALID_DOCKS: ReadonlySet<TerminalDock> = new Set<TerminalDock>(['sidebar', 'bottom']);

let storeInstance: Store<TerminalPrefsShape> | null = null;

function getStore(): Store<TerminalPrefsShape> {
  if (!storeInstance) {
    storeInstance = new Store<TerminalPrefsShape>({
      name: 'terminal-prefs',
      defaults: { defaultShellPref: 'auto', dock: 'bottom' },
      schema: {
        defaultShellPref: { type: 'string' },
        dock: { type: 'string' },
      },
      clearInvalidConfig: true,
    });
  }
  return storeInstance;
}

export function getDefaultShellPref(): ShellId {
  const raw = getStore().get('defaultShellPref', 'auto');
  return VALID_SHELL_IDS.has(raw as ShellId) ? (raw as ShellId) : 'auto';
}

export function setDefaultShellPref(value: ShellId): void {
  if (!VALID_SHELL_IDS.has(value)) {
    throw new Error(`invalid shell id: ${value}`);
  }
  getStore().set('defaultShellPref', value);
}

export function getTerminalDock(): TerminalDock {
  const raw = getStore().get('dock', 'bottom');
  return VALID_DOCKS.has(raw as TerminalDock) ? (raw as TerminalDock) : 'bottom';
}

export function setTerminalDock(value: TerminalDock): void {
  if (!VALID_DOCKS.has(value)) {
    throw new Error(`invalid terminal dock: ${value}`);
  }
  getStore().set('dock', value);
}
