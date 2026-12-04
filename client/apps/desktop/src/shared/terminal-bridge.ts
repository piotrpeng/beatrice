/**
 * RSB terminal tab 在 main / preload / renderer 之间共享的 typing。
 *
 * preload 把 main 进程的 TERMINAL_INVOKE / TERMINAL_PUSH 通道再封装一层 `window.electronAPI.terminal`，
 * renderer 走类型走这里。channel 字符串常量本身保留在 `main/maker-ipc/channels.ts`，
 * preload 内联字面量；这里只定义 payload / 入参 shape。
 */
// Modified by the Kwork project.

export type ShellId =
  | 'auto'
  | 'zsh'
  | 'bash'
  | 'fish'
  | 'sh'
  | 'pwsh'
  | 'powershell'
  | 'cmd'
  | 'gitbash'
  | 'wsl';

export interface AvailableShell {
  id: Exclude<ShellId, 'auto'>;
  command: string;
  displayName: string;
  isAutoDetectTarget: boolean;
}

export interface TerminalCreateParams {
  /** 跟 RSB tabId 一致（1:1 关系）。 */
  id: string;
  cwd: string;
  cols?: number;
  rows?: number;
  /** Settings 用户偏好；不传走 main 端的 GET_DEFAULT_SHELL_PREF。 */
  shellPref?: ShellId | null;
  /**
   * 非空 = 远程终端后端。
   * - `'awb'`: AWB Server WS `/term`（交互 shell，隔离同 Claude）
   * - 其它 remoteHostId（SSH 等）: MVP 明确失败，尚未接 shell PTY
   * - 省略/null: 本机 node-pty
   */
  remoteHostId?: string | null;
}

export interface TerminalCreateResult {
  shellId: Exclude<ShellId, 'auto'>;
  shellDisplayName: string;
  pid: number;
}

export interface TerminalExitInfo {
  code: number | null;
  signal: string | null;
  /**
   * Set when the platform closed the shell on purpose rather than the process
   * exiting. `'capacity'` = the workspace (or account) hit its terminal limit
   * and this was the least-recently-active shell, so the UI can say that
   * instead of rendering an ordinary "process exited" — which reads as a crash.
   * Absent/null = the shell really ended on its own.
   */
  reason?: TerminalExitReason | null;
}

export type TerminalExitReason = 'capacity';

/**
 * 终端面板停靠在哪。两种宿主显示**同一组**工作区终端（同一份 PTY、同一份持久化），
 * 切换只换挂载位置，不重启终端 —— 见 renderer 的 TerminalDockSurface。
 */
export type TerminalDock = 'sidebar' | 'bottom';

/** main → renderer 推送的 data event payload。 */
export interface TerminalDataEvent {
  id: string;
  chunk: string;
}

/** main → renderer 推送的 exit event payload。 */
export interface TerminalExitEvent {
  id: string;
  exit: TerminalExitInfo;
}

/** preload 暴露给 renderer 的 terminal API 形状。 */
export interface TerminalBridge {
  create(params: TerminalCreateParams): Promise<TerminalCreateResult>;
  write(id: string, data: string): Promise<void>;
  resize(id: string, cols: number, rows: number): Promise<void>;
  dispose(id: string): Promise<void>;
  restart(id: string): Promise<TerminalCreateResult>;
  listAvailableShells(): Promise<AvailableShell[]>;
  getDefaultShellPref(): Promise<ShellId>;
  setDefaultShellPref(value: ShellId): Promise<void>;
  /** 终端面板停靠位置（右栏 / 底部横条）。 */
  getDock(): Promise<TerminalDock>;
  setDock(value: TerminalDock): Promise<void>;
  /**
   * 订阅 PTY 输出（E7 keyed 路由）。`id` 是这条终端的 tabId —— 回调只收命中该
   * id 的帧,不再广播全量帧后由 renderer 过滤。同 id 多订阅各自收到。
   */
  onData(id: string, callback: (event: TerminalDataEvent) => void): () => void;
  /** 订阅 PTY 退出（与 onData 同一套 keyed 订阅形状）。 */
  onExit(id: string, callback: (event: TerminalExitEvent) => void): () => void;
}
