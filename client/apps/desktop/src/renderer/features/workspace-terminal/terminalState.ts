/**
 * 单条终端的状态形状 —— 工作区终端面板与终端渲染器共用的契约。
 *
 * 与 RSB 那个「终端页签」的状态分开：页签只表示「终端面板开着」，这里描述的是
 * **一条 shell**（是否已 spawn、用的哪个 shell、退出快照）。列表归工作区
 * （`features/workspace-terminal/store.ts`），每条的状态跟着行一起持久化。
 */

export interface TerminalState {
  /** PTY 是否已在 main 端 spawn。app 重启后 PTY 已死，渲染器靠 xtermPool 的
   *  per-renderer 标记重新 attach，不依赖这个字段的准确性。 */
  created: boolean;
  /**
   * PTY 退出快照，null = 仍在运行。
   * `reason` 非空 = 平台主动关的（工作区/账号终端数量到顶，它是 LRU 牺牲品），
   * 不是 shell 自己退的 —— overlay 据此换文案，否则用户会读成终端崩了。
   */
  exited: { code: number | null; signal: string | null; reason?: string | null } | null;
  /** 用户自定义 tab title（v1 不开放 UI 修改，留扩展）。 */
  title: string;
  /** auto-detect / pref 选中的 shell id；显示用。 */
  shellId: string;
  /** UI 显示用（"zsh" / "PowerShell" / "Git Bash"...）。 */
  shellDisplayName: string;
}

export const DEFAULT_TERMINAL_STATE: TerminalState = {
  created: false,
  exited: null,
  title: '',
  shellId: '',
  shellDisplayName: '',
};

/**
 * 持久化数据 → 状态。PTY 跟 main 进程同生命周期，app 重启后旧的已经没了，所以
 * `created` 一律回落 false（渲染器据此重新 spawn / attach）。字段逐个收窄而不是
 * 直接相信 JSON —— 行可能来自更早的版本。
 */
export function hydrateTerminalState(raw: unknown): TerminalState {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_TERMINAL_STATE };
  const obj = raw as Record<string, unknown>;
  const exited = obj.exited;
  return {
    created: false,
    exited:
      exited && typeof exited === 'object'
        ? (exited as TerminalState['exited'])
        : null,
    title: typeof obj.title === 'string' ? obj.title : '',
    shellId: typeof obj.shellId === 'string' ? obj.shellId : '',
    shellDisplayName: typeof obj.shellDisplayName === 'string' ? obj.shellDisplayName : '',
  };
}

/** 关闭终端路径上丢弃的旁路资源：xterm 实例与远端 PTY 各自有归属方处理。 */
export type { TerminalExitReason } from '../../../shared/terminal-bridge';
