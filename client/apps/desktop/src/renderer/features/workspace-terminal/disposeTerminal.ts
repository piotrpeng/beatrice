/**
 * 关闭一条终端时的资源收尾。
 *
 * 这两件事必须成对发生，且**只在用户真的关掉这条终端时**：
 *   - main 侧：`terminal.dispose` 杀掉远端 PTY（AWB 走 WS /term、SSH 走 /ssh-term）；
 *   - renderer 侧：`disposeXterm` 释放 xterm 实例与它的 DOM。
 *
 * 与「收起面板」区分开：收起右栏页签 / 收起底部横条**不**走这里 —— 终端归工作区，
 * 面板收起来它还在跑（旧实现把 dispose 挂在 RSB 页签的 onBeforeClose 上，于是收起
 * 面板就等于杀终端，这正是不该有的行为）。
 */

import { createLogger } from '@/lib/logger';
import { disposeXterm } from './lib/xtermEntries';

const log = createLogger('workspaceTerminal.dispose');

export function disposeTerminalResources(tabId: string): void {
  void window.electronAPI?.terminal
    ?.dispose?.(tabId)
    ?.catch((err: unknown) => {
      // PTY 可能已经不在了（远端 shell 自己退了、或已被平台回收）—— 无害。
      log.warn('terminal dispose IPC failed', { tabId, err });
    });
  disposeXterm(tabId);
}
