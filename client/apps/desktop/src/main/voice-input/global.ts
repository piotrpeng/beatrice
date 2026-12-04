// Modified by the Kwork project.
import {
  app,
  BrowserWindow,
  clipboard,
  globalShortcut,
  ipcMain,
  screen,
  shell,
  systemPreferences,
} from 'electron';
import type { Display, IpcMainInvokeEvent, NativeImage, Point, Rectangle, WebContents } from 'electron';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import {
  inspectExternalEditedInsertedText,
  type DictationDictionaryAdviceInput,
} from '@cindy/voice-input-core';

import { markAppearanceSettingsReaderWindow } from '../appearance-settings-reader.js';
import { createLogger } from '../logger.js';
import { scheduleMainAppPresenceRestore } from '../appPresence.js';
import { openMainWindowVoiceSettings } from '../deepLink.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { prewarmVoiceInputProvider } from './index.js';
import {
  voiceInputShortcutNeedsMacNativeListener,
  type VoiceInputSettings,
  type VoiceInputShortcut,
} from '../../shared/voiceInputData.js';
import {
  computeOverlayPositionRatio,
  isBoundsCenterOnDisplay,
  resolveDraggedOverlayBounds,
  resolveOverlayInitialBounds,
  type OverlayPlacementDisplay,
} from './overlayPlacement.js';
import { voiceInputOverlayPositionStore } from './overlayPositionStore.js';
import { voiceInputDataStore } from './VoiceInputDataStore.js';
import { installWindowHiddenBroadcast } from '../windowHiddenBroadcast.js';

const log = createLogger('voice-input-global');
type GlobalVoiceInputShortcutPhase = 'start' | 'tap' | 'end';

const modifierShortcutRecordingWebContentsIds = new Set<number>();
/**
 * 正在录制快捷键的 renderer —— 与上面那个「keys 转发名单」是两件事。
 */
const modifierShortcutRecordingSessionIds = new Set<number>();
const activeInlineVoiceInputWebContentsIds = new Set<number>();

type VoiceInputGlobalResult =
  | { ok: true }
  | { ok: false; error: string; errorCode?: VoiceInputGlobalErrorCode };

type VoiceInputSettingsUpdateResult =
  // `pendingInputMonitoring` = 设置已存下来，但 macOS 监听权限还没给，所以快捷键暂不生效。
  // 这不是失败：不把用户的选择存住，设置页那个「去授权」入口就永远出不来（它的显示条件
  // 依赖已保存的 shortcut），用户会被锁在「要授权得先设快捷键、设快捷键得先授权」里。
  | { ok: true; settings: VoiceInputSettings; pendingInputMonitoring?: boolean }
  | { ok: false; error: string; errorCode?: VoiceInputGlobalErrorCode };

type VoiceInputGlobalErrorCode =
  | 'empty'
  | 'unavailable'
  | 'unconfirmed'
  | 'permission'
  | 'failed'
  /**
   * 这次调用在启动 listener 期间被更晚的一轮顶掉了。既不是故障也不该清理状态，
   * renderer 收到后静默丢弃即可——真正的结果由顶掉它的那一轮给出。
   */
  | 'superseded';

export type VoiceInputPermissionSnapshot =
  | { ok: true; status: string }
  | { ok: false; status: string; error: string };

/**
 * 请求监听权限的结果。只回状态枚举、不回 error 字符串：真故障已经在 handler 里抛成
 * 统一 IPC 错误，而 helper 的原始 error 含内部绝对路径，不能过桥（见
 * `docs/dev-rules/electron-security-and-process-boundaries.md` §5）。
 */
type VoiceInputInputMonitoringRequestResult = { ok: true; status: string };

type ClipboardSnapshot = {
  formats: string[];
  text: string;
  html: string;
  rtf: string;
  bookmark: { title: string; url: string } | null;
  image: NativeImage | null;
  buffers: Array<{ format: string; buffer: Buffer }>;
};

const OVERLAY_QUERY = 'view=voice-input-overlay';
const OVERLAY_CARD_WIDTH = 496;
const OVERLAY_CARD_ESTIMATED_HEIGHT = 132;
// The renderer uses the same transparent outer padding around the card. This
// gives the CSS shadow room to fade before it reaches the transparent
// BrowserWindow edge; otherwise macOS shows a hard rectangular cutoff.
const OVERLAY_SHADOW_PADDING = 52;
const OVERLAY_WIDTH = OVERLAY_CARD_WIDTH + OVERLAY_SHADOW_PADDING * 2;
const OVERLAY_HEIGHT = OVERLAY_CARD_ESTIMATED_HEIGHT + OVERLAY_SHADOW_PADDING * 2;
const OVERLAY_VERTICAL_PLACEMENT = 0.86;
const OVERLAY_EDGE_PADDING = 24;
// 拖动时卡片中心距 workArea 水平中线小于该值即吸附到水平居中（灵动岛式，
// 第一版只做 X 轴中线吸附，不做四边吸附）。
const OVERLAY_SNAP_THRESHOLD_X = 48;
// 多屏下等待「前台窗口在哪块屏」的上限。超时就用鼠标所在屏，宁可判定退化
// 也不让浮窗出现明显延迟；答案迟到时不再挪窗，避免可见的跨屏跳动。
const DICTIONARY_TOAST_QUERY = 'view=voice-input-dictionary-toast';
const DICTIONARY_TOAST_CARD_WIDTH = 360;
const DICTIONARY_TOAST_CARD_ESTIMATED_HEIGHT = 68;
const DICTIONARY_TOAST_SHADOW_PADDING = 34;
const DICTIONARY_TOAST_WIDTH = DICTIONARY_TOAST_CARD_WIDTH + DICTIONARY_TOAST_SHADOW_PADDING * 2;
const DICTIONARY_TOAST_HEIGHT = DICTIONARY_TOAST_CARD_ESTIMATED_HEIGHT + DICTIONARY_TOAST_SHADOW_PADDING * 2;
const DICTIONARY_TOAST_DURATION_MS = 5000;
// Defensive caps on toast payload size: entries are passed through the
// renderer URL query (see createDictionaryToastWindow), so a misbehaving
// caller could otherwise blow past Windows URL/file-path limits. UI only
// ever shows the first 3 terms + a count, so 10 is generous.
const DICTIONARY_TOAST_MAX_ENTRIES = 10;
const DICTIONARY_TOAST_MAX_TERM_CHARS = 120;
const OVERLAY_IDLE_BOUNDS: Rectangle = {
  x: -32000,
  y: -32000,
  width: OVERLAY_WIDTH,
  height: OVERLAY_HEIGHT,
};
const DEFAULT_COMMAND_TIMEOUT_MS = 2500;
const CLIPBOARD_RESTORE_DELAY_MS = 600;
const OVERLAY_CANCEL_ACCELERATOR = 'Escape';
const PASTE_DEBUG_TAG = '[global-paste-debug]';
let registered = false;
let registeredAccelerator: string | null = null;
let registeredShortcut: VoiceInputShortcut | null = null;
let overlayCancelRegistered = false;
let overlayWindow: BrowserWindow | null = null;
let overlayLoaded = false;
let overlayPresentationActive = false;
let pendingOverlayStart: { shortcutInvokedAt: number } | null = null;
let pendingModifierOverlaySubmit = false;
let pendingModifierOverlaySuppressNextTap = false;
let pendingModifierOverlaySuppressNextRelease = false;
let dictionaryToastWindow: BrowserWindow | null = null;
let dictionaryToastCloseTimer: NodeJS.Timeout | null = null;
// 浮窗自定义拖动会话：renderer 只报告手势相位（start / move tick / end），
// 坐标一律由 main 从 screen.getCursorScreenPoint() 读取（DIP 坐标系），
// 避免 renderer screenX/screenY 在 Windows 缩放下的坐标系不一致问题。
let overlayDragSession: { startBounds: Rectangle; startCursor: Point } | null = null;
// 最近一次「浮窗真正呈现在哪」的 bounds。浮窗 hide 后会被停到屏幕外，实时
// bounds 不能当锚点，全局浮窗路径的词典 toast 靠这份记录跟到同一块屏、同一位置。
let lastPresentedOverlayBounds: Rectangle | null = null;
// 浮窗呈现代次。显示和延迟提交都是异步的，它们的回调必须能认出「这次呈现还算不算数」：
// 会话被取消（hide / 复位到 idle）或已经开始了新一次呈现时，迟到的回调不得再
// 定位或显示窗口——浮窗是缓存复用的，hide 并不销毁它，只靠 isDestroyed() 判断
// 会让已取消的浮窗重新出现。
let overlayPresentationSeq = 0;

const FOCUSED_WINDOW_SHORTCUT_CLAIM_TIMEOUT_MS = 120;
let focusedWindowShortcutClaimSeq = 0;
let pendingFocusedWindowShortcutClaim: {
  id: string;
  webContentsId: number;
  timer: ReturnType<typeof setTimeout>;
  modifierEndQueued?: boolean;
  modifierTapQueued?: boolean;
} | null = null;

/**
 * Pre-create the overlay BrowserWindow + renderer at idle time so the first
 * global shortcut press does not pay the BrowserWindow / React / i18n cold
 * start cost. The hidden window is kept in an explicit idle presentation state;
 * otherwise macOS can restore it when the app is activated by unrelated menu
 * shortcuts such as Cmd+,.
 */
export function prewarmGlobalVoiceInputOverlay(): void {
  if (!registeredAccelerator) return;
  if (getOverlayWindow()) return;
  const window = createOverlayWindow(Date.now());
  setOverlayIdlePresentationState(window);
  log.info('global overlay prewarmed', {
    shortcut: registeredAccelerator,
    windowId: window.id,
  });
}

export function isGlobalVoiceInputOverlayVisible(): boolean {
  return isOverlayPresentationOpen(getOverlayWindow());
}

/**
 * 一次浮窗呈现是否处于「已打开」状态：呈现生效，且窗口已可见。
 * 快捷键的提交分支、Dock 激活让位判断都必须用这个，而不是裸 isVisible()。
 */
function isOverlayPresentationOpen(overlay: BrowserWindow | null): boolean {
  if (!overlay || overlay.isDestroyed()) return false;
  if (!overlayPresentationActive) return false;
  return overlay.isVisible();
}

/**
 * Snapshot of the AX text surroundings captured when the overlay was last
 * shown, or null if the focused element didn't expose AX text state (e.g.
 * non-text role, AX not trusted, or capture failed). Mostly used internally;
 * external callers should prefer `awaitGlobalOverlayPasteContext` so the
 * in-flight capture is given a chance to settle.
 */
/**
 * Same as getGlobalOverlayPasteContext, but waits up to `timeoutMs` for an
 * in-flight capture to finish first. Capture is fired off when the overlay
 * is shown (~200-500ms before the renderer's voice-input:start IPC arrives),
 * so on a slow Mac the capture promise can still be unresolved at start time
 * and a sync read returns null. Await with a tight cap so a misbehaving
 * helper doesn't stall the start path.
 */
/**
 * True when the given sender is the global voice-input overlay's webContents.
 * Used by voice-input:start to decide whether the AX paste context cached in
 * this module belongs to the caller — ChatInput dictation on the main window
 * has its own selection state and must NOT pick up overlay context that was
 * left behind by a previous global paste.
 */
export function isGlobalVoiceInputOverlaySender(sender: Electron.WebContents): boolean {
  const window = getOverlayWindow();
  if (!window || window.isDestroyed()) return false;
  return window.webContents === sender;
}

export function getVoiceInputAccessibilityPermissionSnapshot(): VoiceInputPermissionSnapshot {
  return { ok: true, status: 'not-required' };
}

/**
 * 「输入监控」(macOS Input Monitoring)是快捷键监听 helper 的前置权限;该 helper 已随
 * macOS 侧下线,Windows 上没有对应系统权限,恒定 not-required。
 */
export function getVoiceInputInputMonitoringPermissionCachedSnapshot(): VoiceInputPermissionSnapshot {
  return { ok: true, status: 'not-required' };
}

export async function refreshVoiceInputInputMonitoringPermissionSnapshot(): Promise<VoiceInputPermissionSnapshot> {
  return { ok: true, status: 'not-required' };
}

export function registerActiveInlineVoiceInputWebContents(sender: WebContents): void {
  if (isGlobalVoiceInputOverlaySender(sender)) return;
  if (activeInlineVoiceInputWebContentsIds.has(sender.id)) return;
  activeInlineVoiceInputWebContentsIds.add(sender.id);
  sender.once('destroyed', () => {
    activeInlineVoiceInputWebContentsIds.delete(sender.id);
  });
}

export function unregisterActiveInlineVoiceInputWebContents(webContentsId: number): void {
  activeInlineVoiceInputWebContentsIds.delete(webContentsId);
}

export type GlobalVoiceInputIpcDeps = {
  /** 主窗口访问器。 */
  getMainWindow: () => BrowserWindow | null;
  /**
   * 是不是「Open in New Window」开出来的会话副窗口。
   *
   * 副窗口跑的是同一套路由，设置页在里面照样打得开，所以弹系统授权窗那两条 IPC 必须认它 ——
   * 否则用户在副窗口里点授权入口只会得到失败，存盘后的自动请求也会静默失效。
   *
   * 用这个而不是 appContentWindows：那个 WeakSet 还包含右侧栏与 Ghost 面板，它们不承载
   * 路由、也就不该拿到弹系统授权窗的能力。
   */
  isSecondaryAppWindow: (win: BrowserWindow) => boolean;
};

/**
 * 把「会弹 macOS 输入监控授权窗」的两条 IPC 锁到**当前聚焦的应用外壳窗口**的顶层 frame。
 *
 * 三层判据，每层挡的是不同的东西：
 *
 * 1. `assertTrustedAppRendererEvent` —— senderFrame 必须是顶层 frame 且 URL 属于 Kwork
 *    自有 renderer，挡掉子 frame / WebView / 导航到别处的页面。
 * 2. 必须是**承载应用外壳（router / MainLayout）的窗口**：主窗口，或 secondary-windows
 *    登记的会话副窗口。不能只用 appContentWindows —— 那个注册表还含右侧栏与 Ghost 面板，
 *    后者装的是插件内容，信任级别与我们自己的外壳完全不同，却同样带着完整 preload。
 *    也不能只认主窗口：设置页在会话副窗口里照样打得开（`/settings` 与 `/cc-agent` 是同一
 *    个 router 下的兄弟路由），只认主窗口会让用户在副窗口里点授权入口直接失败。
 * 3. 必须是**当前聚焦的**那个窗口。这一层针对的正是「外壳窗口里的会话内容被 XSS 拿下」：
 *    窗口身份挡不住它（主窗口同样承载会话内容），但后台/被遮住的窗口凭此再也弹不出系统权限
 *    窗——而合法路径（点徽章、录完快捷键）永远发生在用户正看着的那个窗口里。这是在 Electron
 *    不向 ipcMain 暴露 user-activation 的前提下，最接近「必须由用户手势触发」的判据；仓库里
 *    已有同类先例（windowFocusClassifier 的 isFocusedAppContentWindow）。
 *
 * 能查的就这些：路由 / 页面无从可靠断言（hash 路由随手就能改），所以措辞和日志都只说窗口，
 * 不说「设置页」——写成设置页会让日志读起来像做了更强的检查（对齐 billing 的口径）。
 */
function appShellTopLevelSenderWindow(
  event: IpcMainInvokeEvent,
  deps: GlobalVoiceInputIpcDeps,
): BrowserWindow | null {
  const senderWindow = BrowserWindow.fromWebContents(event.sender);
  // 必须是某个窗口自己的顶层 webContents + 顶层 frame，而不是它内嵌的什么东西。
  const isWindowTopLevelSender = Boolean(
    senderWindow &&
    !senderWindow.isDestroyed() &&
    event.sender === senderWindow.webContents &&
    event.senderFrame === senderWindow.webContents.mainFrame,
  );
  if (!senderWindow || !isWindowTopLevelSender) return null;
  const mainWindow = deps.getMainWindow();
  const isMainWindow = Boolean(mainWindow && !mainWindow.isDestroyed() && senderWindow === mainWindow);
  if (!isMainWindow && !deps.isSecondaryAppWindow(senderWindow)) return null;
  return senderWindow;
}

/**
 * 把录制期那两条**会改动全局监听状态**的 IPC 锁到应用外壳窗口的顶层 frame。
 *
 * 不要求聚焦（那是弹系统授权窗才需要的第三层）。这里挡的是**信任级别**：右侧栏与 Ghost 面板
 * 同样带着完整 preload，但 Ghost 面板装的是插件内容。少了这道闸，那种 renderer 一次调用就能：
 *
 * - `setGlobalShortcut(null, { suspend: true })` —— 把自己登记成「正在录制」。这个登记只在它
 *   自己发 stop 或窗口销毁时才摘掉，期间快捷键被注销、触发被丢弃、同步与兜底恢复都会被
 *   「录制中」守卫拒掉：一次调用就能让语音快捷键在那个窗口的整个生命周期里失效。
 * - `startModifierShortcutRecording()` —— 把自己登记进 keys 转发名单。而 helper 的 keys 事件
 *   不止修饰键：非修饰键会以 `KeyCode:<n>` 一起发出来（helper 的 handleNonModifierKey），
 *   也就是一路系统级按键流。这条比上面那条严重得多。
 *
 * 为什么这里不要求聚焦：合法录制确实发生在聚焦窗口里，但把聚焦也算进来会让「系统授权窗关闭后
 * 焦点异步回到窗口」这类时序把 Fn capture 静默挡掉（用户只看到录制框对 Fn 没反应）。而对
 * 「外壳窗口内容被 XSS 拿下」这一档威胁，聚焦在这里也换不来什么：那种 renderer 本来就能直接
 * 调 update-shortcut 把快捷键改掉。收益在于挡住低信任 renderer，那部分与聚焦无关。
 */
function assertVoiceShortcutRecordingSender(
  event: IpcMainInvokeEvent,
  deps: GlobalVoiceInputIpcDeps,
): void {
  assertTrustedAppRendererEvent(event);
  if (appShellTopLevelSenderWindow(event, deps) === null) {
    throwIpcError(
      'PERMISSION_DENIED',
      'Shortcut recording is only available to app shell windows',
    );
  }
}

function assertVoiceSettingsWindowSender(
  event: IpcMainInvokeEvent,
  deps: GlobalVoiceInputIpcDeps,
): void {
  // 先过通用闸：它额外校验 senderFrame 是顶层 frame 且 URL 属于 Kwork 自有 renderer，
  // 挡掉子 frame / WebView / 导航到别处的页面。下面再收窄到承载应用外壳的窗口。
  assertTrustedAppRendererEvent(event);
  const senderWindow = appShellTopLevelSenderWindow(event, deps);
  if (senderWindow === null || !senderWindow.isFocused()) {
    // 与本模块其它 throwIpcError 一致用英文：这句是给日志/调试看的，renderer 侧要展示
    // 时走 code → i18n 映射，不消费这里的原文。
    //
    // 措辞只说「应用外壳窗口」、不说「设置页」：闸能校验的就是窗口与顶层 frame，路由/页面
    // 无从可靠断言，写成设置页会让日志读起来像做了更强的检查（对齐 billing 的口径）。
    throwIpcError(
      'PERMISSION_DENIED',
      'Input Monitoring permission is only available to the focused app shell window',
    );
  }
}

/**
 * 快捷键变更的串行队列。
 *
 * 两个变更 handler 内部都有多个 await（起 helper、失败后补查权限），而 Electron 不替我们
 * 排队；录制按钮在第一次提交 await 期间仍可点，所以两次提交真的能交错。交错之后旧的那次
 * 会拿着过时的选择继续往下走：注销掉新那次刚注册成功的 accelerator，再把自己存盘覆盖掉
 * 用户最新的选择——用户看到的是「我明明改成了 F16，怎么变回右 Option 且什么都不响应」。
 *
 * 串行化让「最后提交的赢」成为确定行为。相比给每次变更编代次再让旧的中途放弃，这里不需要
 * 判断「放弃到哪一步算干净」：每次变更都在前一次完整收尾后才开始，没有中间态可踩。
 */
let shortcutMutationChain: Promise<unknown> = Promise.resolve();

function queueShortcutMutation<T>(task: () => Promise<T>): Promise<T> {
  const run = shortcutMutationChain.then(task, task);
  // 链上存的是吞掉异常的版本：某次变更抛了不该让后面所有变更跟着 reject。异常本身照常
  // 交给它自己的调用方。
  shortcutMutationChain = run.then(() => undefined, () => undefined);
  return run;
}

/**
 * 登记「这个 renderer 正在录制快捷键」。
 *
 * 两个入口都调它：显式挂起（录制真正的起点）与 recording:start（capture 尝试）。销毁清理挂在
 * 这里，所以哪个先到都不会漏 —— 录制框关掉不发 stop 就崩了的窗口也会被收掉。
 */
function markModifierShortcutRecordingSession(sender: WebContents): void {
  if (modifierShortcutRecordingSessionIds.has(sender.id)) return;
  modifierShortcutRecordingSessionIds.add(sender.id);
  sender.once('destroyed', () => {
    modifierShortcutRecordingSessionIds.delete(sender.id);
  });
}

export function registerGlobalVoiceInputIpc(deps: GlobalVoiceInputIpcDeps): void {
  if (registered) return;
  registered = true;

  /**
   * 这条 channel 只有两种正当用途：**挂起**（录制期，显式带 options.suspend）和**让运行期
   * 对上存盘**（录制结束恢复、授权后重新注册、renderer 收到设置变更后的回声）。
   *
   * 所以：带 suspend 的请求直接放行；不带的一律与当前存盘比对，不一致就是过时的回声，丢掉。
   *
   * 为什么需要这道闸：`useVoiceInputSettings` 里有个 effect，settings.shortcut 一变就调
   * syncVoiceInputGlobalShortcut(settings.shortcut) —— 每个挂载着它的窗口都会回声一次。
   * 两次提交交错时，先落地那次会广播**旧**快捷键（清空提交广播的就是 null），某个后台窗口
   * （渲染被节流，effect 跑得晚）的回声就可能排在更晚那次提交之后，把旧的重新注册上、或者
   * 把新注册好的直接关掉：存盘和界面显示新的，实际生效的却不是。
   *
   * null 必须一起校验 —— 只放行非 null 的话，「清空快捷键」那次的 null 回声照样能迟到落地。
   * 这也是为什么挂起要显式带 intent：它传的 null 恰恰故意与存盘不同，靠值本身分不出来。
   */
  ipcMain.handle(
    'voice-input:global-shortcut:set',
    async (
      event,
      shortcut: VoiceInputShortcut | null | undefined,
      options?: { suspend?: true },
    ): Promise<VoiceInputGlobalResult> => {
      const nextShortcut = shortcut ?? null;
      const suspending = options?.suspend === true;
      // 显式挂起就等于「这个 renderer 的录制开始了」——在入队之前就登记。
      //
      // 录制 effect 是先等挂起返回、再发 recording:start 的（顺序反过来的话，挂起里的
      // listener.stop() 会把 capture 刚起的 helper 一起杀掉）。那两步之间有个窗口：兜底
      // 恢复排在挂起之后执行时，录制会话还没登记，于是它照常把已保存的快捷键注册上；随后
      // startKeyCapture 看见 child 已在跑就直接返回成功、不会清掉那个 shortcut —— 用户在
      // 录制框里按键会真的触发一次语音输入。用挂起这个 intent 当会话起点，窗口就消失了。
      //
      // 登记之前先校验 sender：这个登记会让快捷键在该窗口的整个生命周期里失效，是低信任
      // renderer 一次调用就能造成的持久影响。**只校验挂起**——不带 suspend 的同步是
      // 「让运行期对上存盘」的回声，每个挂载 useVoiceInputSettings 的窗口（含右侧栏里的
      // ChatInput、overlay）都会发，且已经按存盘值校验过、落不下任何新状态。
      if (suspending) {
        assertVoiceShortcutRecordingSender(event, deps);
        markModifierShortcutRecordingSession(event.sender);
      }
      return queueShortcutMutation(async () => {
        if (!suspending) {
          const storedShortcut = voiceInputDataStore.getSettings().shortcut;
          // 用已有的 stableVoiceInputShortcutKey 比对：它把 trigger / code / key / 五个
          // modifier 全铺进去，就是一个快捷键的完整身份，比 JSON 串比较更不受字段顺序影响。
          const storedKey = storedShortcut ? stableVoiceInputShortcutKey(storedShortcut) : null;
          const nextKey = nextShortcut ? stableVoiceInputShortcutKey(nextShortcut) : null;
          if (storedKey !== nextKey) {
            log.debug('ignoring stale global shortcut sync', { code: nextShortcut?.code ?? null });
            return { ok: true };
          }
          // 录制期间是刻意挂起的。别的窗口的回声在这时把它装回来，用户按键试录就会真的
          // 触发一次语音输入 —— 与兜底恢复那条守卫同理。
          if (modifierShortcutRecordingSessionIds.size > 0) {
            log.debug('ignoring global shortcut sync while a recording is in progress');
            return { ok: true };
          }
        }
        return setVoiceInputGlobalShortcut(nextShortcut);
      });
    },
  );

  ipcMain.handle(
    'voice-input:settings:update-shortcut',
    async (_event, shortcut: VoiceInputShortcut | null | undefined): Promise<VoiceInputSettingsUpdateResult> => {
      return queueShortcutMutation(async () => {
        const nextShortcut = shortcut ?? null;
        const registration = await setVoiceInputGlobalShortcut(nextShortcut);
        // 只缺监听权限时仍然存盘：用户的选择要留住，快捷键等授权后自动生效（设置页在
        // 权限转为已授权时会重新 sync）。真故障（冲突、不支持、helper 坏了）照旧不存。
        if (!registration.ok && registration.errorCode !== 'permission') return registration;
        if (!registration.ok) {
          // 存盘意味着「当前快捷键就是这个新的、只是等授权」，所以旧的必须当场停掉。
          //
          // setVoiceInputGlobalShortcut 注销旧 accelerator 只发生在成功路径上，缺权限时
          // 它在那之前就返回了。少了这步：原本绑 F16，改成右 Option 而权限被拒 → 设置页
          // 显示「右 Option 待授权」，但按 F16 这一整个会话里仍会触发语音输入。
          //
          // 交给 setVoiceInputGlobalShortcut(null) 统一收口，别在这里手抠 registered*
          // 那几个模块级变量：注销 accelerator、清 native 状态、停 helper 三件事都在那条
          // 已有路径里，重抄一遍迟早漏一样。
          await setVoiceInputGlobalShortcut(null);
        }
        return {
          ok: true,
          settings: voiceInputDataStore.updateSettings({ shortcut: nextShortcut }),
          ...(registration.ok ? {} : { pendingInputMonitoring: true }),
        };
      });
    },
  );

  ipcMain.handle(
    'voice-input:modifier-shortcut-recording:start',
    async (event): Promise<VoiceInputGlobalResult> => {
      // 授权先于一切：录制期会把 sender 登记进录制会话名单。
      assertVoiceShortcutRecordingSender(event, deps);
      // 裸修饰键 / Fn 的录键需要 macOS 的 native 按键监听 helper,Windows 上不存在。
      return { ok: false, error: 'Modifier shortcut recording is only available on macOS.' };
    },
  );

  ipcMain.handle(
    'voice-input:modifier-shortcut-recording:stop',
    (event): VoiceInputGlobalResult => {
      modifierShortcutRecordingWebContentsIds.delete(event.sender.id);
      modifierShortcutRecordingSessionIds.delete(event.sender.id);
      return { ok: true };
    },
  );

  ipcMain.handle(
    'voice-input:global-paste',
    async (_event, payload: { text?: string; rawTranscriptText?: string } | undefined): Promise<VoiceInputGlobalResult> => {
      const text = payload?.text ?? '';
      const rawTranscriptText = payload?.rawTranscriptText?.trim() || undefined;
      if (!text.trim()) {
        return {
          ok: false,
          error: 'No voice input text to paste.',
          errorCode: 'empty',
        };
      }
      log.debug(PASTE_DEBUG_TAG, 'ipc paste request', {
        chars: text.length,
        overlayOpen: Boolean(getOverlayWindow()),
      });
      try {
        await pasteTextToFocusedTarget(text, rawTranscriptText);
        return { ok: true };
      } catch (error) {
        log.warn('paste failed', {
          error: error instanceof Error ? error.message : String(error),
        });
        return {
          ok: false,
          error: 'Could not paste into the current app.',
          errorCode: 'unavailable',
        };
      }
    },
  );

  ipcMain.handle(
    'voice-input:global-overlay-close',
    async (_event, options: { preservePasteTarget?: boolean } | undefined): Promise<{ ok: true }> => {
      const preservePasteTarget = Boolean(options?.preservePasteTarget);
      log.debug('global overlay close requested', {
        overlayVisible: Boolean(getOverlayWindow()?.isVisible()),
        preservePasteTarget,
      });
      await hideOverlayWindow({ preservePasteTarget });
      return { ok: true };
    },
  );

  ipcMain.handle('voice-input:global-overlay-show-passive', (): VoiceInputGlobalResult => {
    const window = getOverlayWindow();
    log.debug('global overlay passive show requested', {
      overlayVisible: Boolean(window?.isVisible()),
    });
    if (!window) return { ok: false, error: 'Voice input overlay is not available.' };
    showPassiveOverlayWindow(window);
    return { ok: true };
  });

  ipcMain.handle(
    'voice-input:open-settings',
    async (event, tab: unknown): Promise<{ ok: true }> => {
      const window = getOverlayWindow();
      if (!window || event.sender !== window.webContents) {
        throwIpcError(
          'PERMISSION_DENIED',
          'Voice input settings can only be opened from the global overlay.',
        );
      }
      if (tab !== 'voice-input' && tab !== 'providers') {
        throwIpcError('INVALID_PARAMS', 'Unsupported voice input settings tab.');
      }
      await hideOverlayWindow({ restorePasteTarget: false });
      openMainWindowVoiceSettings(tab);
      return { ok: true };
    },
  );

  // ── 浮窗自定义拖动（renderer 手势 + main setBounds）───────────────────
  // 窗口保持 movable: false（透明无边框跨 App 面板走原生 drag region 有
  // Windows 鼠标事件历史坑），拖动由 renderer 捕获 pointer 手势后经这三个
  // fire-and-forget 通道驱动 main 移动窗口。move tick 在 renderer 侧按
  // requestAnimationFrame 节流；main 每 tick 从拖动起点无状态重算（clamp +
  // 中线吸附都在 resolveDraggedOverlayBounds 纯函数里），不写盘。
  ipcMain.on('voice-input:global-overlay-drag-start', (event) => {
    const window = getOverlayWindow();
    if (!window || event.sender !== window.webContents) return;
    overlayDragSession = {
      startBounds: window.getBounds(),
      startCursor: screen.getCursorScreenPoint(),
    };
  });

  ipcMain.on('voice-input:global-overlay-drag-move', (event) => {
    const window = getOverlayWindow();
    if (!window || event.sender !== window.webContents) return;
    const session = overlayDragSession;
    if (!session) return;
    window.setBounds(resolveDraggedOverlayBounds({
      startBounds: session.startBounds,
      startCursor: session.startCursor,
      cursor: screen.getCursorScreenPoint(),
      displays: getOverlayPlacementDisplays(),
      contentInset: OVERLAY_SHADOW_PADDING,
      edgePadding: OVERLAY_EDGE_PADDING,
      snapThresholdX: OVERLAY_SNAP_THRESHOLD_X,
    }));
  });

  ipcMain.on('voice-input:global-overlay-drag-end', (event) => {
    const window = getOverlayWindow();
    if (!window || event.sender !== window.webContents) return;
    if (!overlayDragSession) return;
    overlayDragSession = null;
    // 只在真实拖动结束时落盘（renderer 侧超过阈值才会发 end），下次打开
    // 走 positionOverlayWindow 的记忆优先路径。
    const bounds = window.getBounds();
    const display = screen.getDisplayMatching(bounds);
    lastPresentedOverlayBounds = bounds;
    voiceInputOverlayPositionStore.save({
      x: bounds.x,
      y: bounds.y,
      displayId: display?.id,
      // 同时存屏内相对比例：显示器重排后绝对坐标会失效，比例仍能还原用户
      // 当时把浮窗放在这块屏的哪个位置。
      ...(display ? computeOverlayPositionRatio(bounds, display.workArea) : {}),
      updatedAt: Date.now(),
    });
    log.debug('global overlay drag position saved', { x: bounds.x, y: bounds.y });
  });

  ipcMain.handle('voice-input:global-overlay-position-reset', (event): { ok: true } => {
    const window = getOverlayWindow();
    if (window && event.sender === window.webContents) {
      overlayDragSession = null;
      voiceInputOverlayPositionStore.clear();
      // 复位到「浮窗当前所在这块屏」的默认位置：双击复位时浮窗已经在用户眼前，
      // 不该因为鼠标所在屏判定跑到另一块屏上去。
      const display = screen.getDisplayMatching(window.getBounds());
      const bounds = computeOverlayBounds(display);
      lastPresentedOverlayBounds = bounds;
      window.setBounds(bounds);
      log.debug('global overlay position reset to default');
    }
    return { ok: true };
  });

  ipcMain.on('voice-input:global-shortcut-claim', (event, payload: { id?: unknown } | undefined) => {
    const id = typeof payload?.id === 'string' ? payload.id : '';
    const pending = pendingFocusedWindowShortcutClaim;
    if (!pending || pending.id !== id || pending.webContentsId !== event.sender.id) return;
    clearTimeout(pending.timer);
    pendingFocusedWindowShortcutClaim = null;
    const queuedPhase = pending.modifierEndQueued
      ? 'end'
      : pending.modifierTapQueued
        ? 'tap'
        : null;
    if (queuedPhase) {
      setImmediate(() => {
        if (!event.sender.isDestroyed()) {
          event.sender.send('voice-input:global-shortcut-trigger', { phase: queuedPhase });
        }
      });
    }
    log.debug('focused window claimed global shortcut', { id });
  });

  ipcMain.handle('voice-input:open-accessibility-settings', async (): Promise<VoiceInputGlobalResult> => {
    // macOS 辅助功能授权;Windows 上不存在对应系统权限。
    return {
      ok: false,
      error: 'Accessibility settings are only available on macOS.',
      errorCode: 'unavailable',
    };
  });

  /**
   * renderer 挂载后确认「有没有一条自动恢复失败要提示」。
   *
   * macOS 快捷键监听 helper 已下线,自动恢复这条链路随之消失,恒定返回未失败。
   */
  ipcMain.handle('voice-input:consume-shortcut-recovery-failure', (event): { failed: boolean } => {
    assertTrustedAppRendererEvent(event);
    return { failed: false };
  });

  ipcMain.handle('voice-input:open-input-monitoring-settings', async (event): Promise<VoiceInputGlobalResult> => {
    // 同下面的 request handler：这条也会触发系统授权窗，攻击面完全相同，所以一并上闸。
    assertVoiceSettingsWindowSender(event, deps);
    // macOS 输入监控授权;Windows 上不存在对应系统权限。
    return {
      ok: false,
      error: 'Input Monitoring settings are only available on macOS.',
      errorCode: 'unavailable',
    };
  });

  // 与上面 open-input-monitoring-settings 的区别：这条只弹系统授权请求，不顺手打开
  // 「系统设置」面板。用户刚设完快捷键时该请求授权，但把设置面板怼到脸上就太重了——
  // 授权窗自带「打开系统设置」按钮，想去自己会点。
  //
  // 这是特权动作（会弹系统级授权窗），所以必须过 sender 闸，并且收窄到主窗口顶层 frame。
  // 语音浮窗、词典 toast、右侧栏窗口、Ghost 面板装的都是同一份 preload；后两者还会
  // markAppContentWindow，所以只过 assertTrustedAppRendererEvent 仍然放得进来。见
  // assertVoiceSettingsWindowSender 的注释。
  ipcMain.handle(
    'voice-input:request-input-monitoring-permission',
    async (event): Promise<VoiceInputInputMonitoringRequestResult> => {
      assertVoiceSettingsWindowSender(event, deps);
      // macOS 输入监控授权;Windows 上不存在对应系统权限。
      throwIpcError('UNSUPPORTED_CAPABILITY', 'Input Monitoring permission is only required on macOS.');
    },
  );

  ipcMain.handle(
    'voice-input:dictionary-toast-show',
    (_event, payload: unknown): { ok: true } | { ok: false; error: string } => {
      const entries = normalizeDictionaryToastEntries(payload);
      if (entries.length === 0) return { ok: false, error: 'Dictionary toast payload is incomplete.' };
      // Renderer 侧（应用内听写）触发的 toast 与全局浮窗位置无关。
      showDictionaryToastWindow({ entries });
      return { ok: true };
    },
  );

  ipcMain.handle('voice-input:dictionary-toast-close', (): { ok: true } => {
    closeDictionaryToastWindow();
    return { ok: true };
  });

  ipcMain.on('voice-input:global-overlay-ready', (event) => {
    const window = getOverlayWindow();
    if (!window || event.sender !== window.webContents) return;
    overlayLoaded = true;
    log.debug('global overlay renderer ready');
    if (!pendingOverlayStart) {
      // The overlay renderer can emit ready more than once around startup/HMR.
      // Only park the cached window when it is genuinely idle. During an
      // explicit shortcut activation startLoadedOverlaySession marks the
      // presentation active before asking the renderer to start, so a duplicate
      // ready event cannot hide the first visible overlay.
      if (!overlayPresentationActive && !window.isVisible()) {
        setOverlayIdlePresentationState(window);
      }
      return;
    }
    const start = pendingOverlayStart;
    pendingOverlayStart = null;
    startLoadedOverlaySession(window, start.shortcutInvokedAt);
  });

  app.once('will-quit', () => {
    if (registeredAccelerator) {
      globalShortcut.unregister(registeredAccelerator);
      registeredAccelerator = null;
    }
    registeredShortcut = null;
    unregisterOverlayCancelShortcut();
    destroyOverlayWindow();
  });
}

async function setVoiceInputGlobalShortcut(shortcut: VoiceInputShortcut | null): Promise<VoiceInputGlobalResult> {
  if (process.platform === 'linux' && shortcut) {
    return {
      ok: false,
      error: 'Linux first release does not support global voice input shortcuts.',
      errorCode: 'unavailable',
    };
  }

  if (!shortcut) {
    if (registeredAccelerator) {
      globalShortcut.unregister(registeredAccelerator);
      registeredAccelerator = null;
    }
    registeredShortcut = null;
    destroyOverlayWindow();
    log.info('global shortcut disabled');
    return { ok: true };
  }

  if (voiceInputShortcutNeedsMacNativeListener(shortcut, process.platform)) {
    // Fn / 裸修饰键的全局监听依赖 macOS 的 native 按键监听 helper,Windows 上不存在。
    return { ok: false, error: 'Function/modifier voice input shortcuts are only available on macOS.' };
  }

  const accelerator = toElectronAccelerator(shortcut);
  if (!accelerator) {
    return { ok: false, error: 'Unsupported voice input shortcut.' };
  }
  if (isReservedGlobalShortcut(shortcut)) {
    return { ok: false, error: 'This shortcut conflicts with a system or common editing shortcut.' };
  }
  if (registeredAccelerator === accelerator) {
    return { ok: true };
  }
  const ok = globalShortcut.register(accelerator, handleGlobalVoiceInputShortcut);
  if (!ok) {
    log.warn('global shortcut registration failed', { accelerator });
    return { ok: false, error: `Global shortcut is already in use: ${accelerator}` };
  }

  if (registeredAccelerator && registeredAccelerator !== accelerator) {
    globalShortcut.unregister(registeredAccelerator);
  }
  registeredAccelerator = accelerator;
  registeredShortcut = shortcut;
  log.info('global shortcut registered', { accelerator });
  // First-press warmup: read auth.json now so the very first shortcut press
  // does not pay for it on the critical path.
  void prewarmVoiceInputProvider();
  // Pre-create only a hidden idle overlay. It preserves the latency win without
  // letting app activation restore the overlay for normal menu shortcuts.
  setTimeout(() => prewarmGlobalVoiceInputOverlay(), 1500);
  return { ok: true };
}

function stableVoiceInputShortcutKey(shortcut: VoiceInputShortcut): string {
  const { modifiers } = shortcut;
  return [
    shortcut.trigger,
    shortcut.code,
    shortcut.key,
    modifiers.meta ? '1' : '0',
    modifiers.ctrl ? '1' : '0',
    modifiers.alt ? '1' : '0',
    modifiers.shift ? '1' : '0',
    modifiers.fn ? '1' : '0',
  ].join('|');
}

function handleGlobalVoiceInputShortcut(phase?: Extract<GlobalVoiceInputShortcutPhase, 'start'>): void {
  if (modifierShortcutRecordingSessionIds.size > 0) {
    log.debug('ignoring global shortcut trigger while recording');
    return;
  }
  const invokedAt = Date.now();
  const overlay = getOverlayWindow();
  const overlayOpen = isOverlayPresentationOpen(overlay);
  log.debug('global shortcut invoked', {
    overlayOpen,
    overlayVisible: Boolean(overlay?.isVisible()),
    appFocused: Boolean(BrowserWindow.getFocusedWindow()),
  });
  if (overlay && overlayOpen) {
    if (phase === 'start') {
      pendingModifierOverlaySuppressNextTap = false;
      pendingModifierOverlaySuppressNextRelease = true;
    }
    overlay.webContents.send('voice-input:global-overlay-command', { type: 'submit' });
    return;
  }
  if (overlay && overlay.isVisible()) {
    setOverlayIdlePresentationState(overlay);
  }

  if (sendShortcutToActiveInlineVoiceInput(phase)) return;

  // Warm the provider auth path the moment the shortcut is detected. The
  // overlay/renderer takes ~100ms to ask for `voice-input:start`; doing the
  // disk read + token parse now overlaps that window so the WebSocket dial
  // finds the token already hot in memory.
  void prewarmVoiceInputProvider();

  const focusedWindow = BrowserWindow.getFocusedWindow();
  if (focusedWindow) {
    sendShortcutToFocusedWindowOrFallback(focusedWindow, invokedAt, phase);
    return;
  }

  if (phase === 'start') {
    pendingModifierOverlaySuppressNextTap = true;
  }
  void showOverlayWindow(invokedAt);
}

function handleGlobalVoiceInputShortcutTap(): void {
  if (pendingFocusedWindowShortcutClaim) {
    pendingFocusedWindowShortcutClaim.modifierTapQueued = true;
    return;
  }
  if (pendingModifierOverlaySuppressNextRelease) {
    pendingModifierOverlaySuppressNextRelease = false;
    pendingModifierOverlaySuppressNextTap = false;
    return;
  }
  if (pendingModifierOverlaySuppressNextTap) {
    pendingModifierOverlaySuppressNextTap = false;
    return;
  }
  if (sendShortcutToActiveInlineVoiceInput('tap')) return;
  const overlay = getOverlayWindow();
  if (overlay && isOverlayPresentationOpen(overlay)) {
    overlay.webContents.send('voice-input:global-overlay-command', { type: 'submit' });
    return;
  }
  const focusedWindow = BrowserWindow.getFocusedWindow();
  if (focusedWindow) {
    focusedWindow.webContents.send('voice-input:global-shortcut-trigger', { phase: 'tap' });
  }
}

function handleGlobalVoiceInputShortcutSubmit(): void {
  if (pendingModifierOverlaySuppressNextRelease) {
    pendingModifierOverlaySuppressNextRelease = false;
    pendingModifierOverlaySuppressNextTap = false;
    return;
  }
  pendingModifierOverlaySuppressNextTap = false;
  if (sendShortcutToActiveInlineVoiceInput('end')) return;
  const overlay = getOverlayWindow();
  if (overlay && overlayPresentationActive) {
    overlay.webContents.send('voice-input:global-overlay-command', { type: 'submit' });
    return;
  }
  if (pendingOverlayStart) {
    pendingModifierOverlaySubmit = true;
    return;
  }
  if (pendingFocusedWindowShortcutClaim) {
    pendingFocusedWindowShortcutClaim.modifierEndQueued = true;
    return;
  }

  const focusedWindow = BrowserWindow.getFocusedWindow();
  if (focusedWindow) {
    focusedWindow.webContents.send('voice-input:global-shortcut-trigger', { phase: 'end' });
  }
}

function sendShortcutToFocusedWindowOrFallback(
  focusedWindow: BrowserWindow,
  invokedAt: number,
  phase?: Extract<GlobalVoiceInputShortcutPhase, 'start'>,
): void {
  const id = `${invokedAt}-${++focusedWindowShortcutClaimSeq}`;
  if (pendingFocusedWindowShortcutClaim) {
    if (pendingFocusedWindowShortcutClaim.modifierEndQueued) {
      pendingModifierOverlaySubmit = true;
    }
    clearTimeout(pendingFocusedWindowShortcutClaim.timer);
    pendingFocusedWindowShortcutClaim = null;
  }

  // The main chat composer is the only in-app surface with inline dictation.
  // Give the focused renderer one event-loop turn to claim the shortcut when
  // that composer owns it; otherwise fall back to the global overlay so
  // Settings, dialogs, search boxes, and future text inputs inside the app get
  // the same voice-input method as external apps.
  const timer = setTimeout(() => {
    const pending = pendingFocusedWindowShortcutClaim;
    if (pending?.id !== id) return;
    if (pending.modifierEndQueued) {
      pendingModifierOverlaySubmit = true;
    }
    if (phase === 'start') {
      pendingModifierOverlaySuppressNextTap = !pending.modifierTapQueued && !pending.modifierEndQueued;
    }
    pendingFocusedWindowShortcutClaim = null;
    void showOverlayWindow(invokedAt);
  }, FOCUSED_WINDOW_SHORTCUT_CLAIM_TIMEOUT_MS);
  pendingFocusedWindowShortcutClaim = {
    id,
    webContentsId: focusedWindow.webContents.id,
    timer,
  };
  focusedWindow.webContents.send('voice-input:global-shortcut-trigger', { id, phase });
}

function sendShortcutToActiveInlineVoiceInput(phase?: GlobalVoiceInputShortcutPhase): boolean {
  for (const webContentsId of Array.from(activeInlineVoiceInputWebContentsIds)) {
    const window = BrowserWindow.getAllWindows()
      .find((candidate) => !candidate.isDestroyed() && candidate.webContents.id === webContentsId);
    if (!window || window.webContents.isDestroyed()) {
      activeInlineVoiceInputWebContentsIds.delete(webContentsId);
      continue;
    }
    log.debug('routing global shortcut to active inline voice input', {
      webContentsId,
      phase,
    });
    const shouldRestoreFocus = BrowserWindow.getFocusedWindow()?.webContents.id !== webContentsId;
    window.webContents.send('voice-input:global-shortcut-trigger', { phase });
    if (shouldRestoreFocus) {
      focusActiveInlineVoiceInputWindow(window);
    }
    return true;
  }
  return false;
}

function focusActiveInlineVoiceInputWindow(window: BrowserWindow): void {
  if (window.isDestroyed()) return;
  if (window.isMinimized()) {
    window.restore();
  }
  const wasAlwaysOnTop = window.isAlwaysOnTop();
  if (process.platform === 'win32') {
    window.setAlwaysOnTop(true);
  }
  window.show();
  window.focus();
  if (process.platform === 'win32' && !wasAlwaysOnTop) {
    window.setAlwaysOnTop(false);
  }
}

function getOverlayWindow(): BrowserWindow | null {
  if (!overlayWindow || overlayWindow.isDestroyed()) {
    overlayWindow = null;
    overlayLoaded = false;
    return null;
  }
  return overlayWindow;
}

function getDictionaryToastWindow(): BrowserWindow | null {
  if (!dictionaryToastWindow || dictionaryToastWindow.isDestroyed()) {
    dictionaryToastWindow = null;
    return null;
  }
  return dictionaryToastWindow;
}

function closeDictionaryToastWindow(): void {
  if (dictionaryToastCloseTimer) {
    clearTimeout(dictionaryToastCloseTimer);
    dictionaryToastCloseTimer = null;
  }
  const window = getDictionaryToastWindow();
  dictionaryToastWindow = null;
  if (!window) return;
  window.destroy();
}

type HideOverlayWindowOptions = {
  preservePasteTarget?: boolean;
  restorePasteTarget?: boolean;
};

async function hideOverlayWindow(options?: HideOverlayWindowOptions): Promise<void> {
  void options;
  // Windows: destroy and recreate on the next show. Hiding +
  // showInactive() of a transparent / frameless / focusable:false /
  // alwaysOnTop BrowserWindow leaves it in a state where its own
  // buttons stop receiving mouse events from the 2nd appearance onward.
  // Trade the cached-renderer perf for input correctness.
  destroyOverlayWindow();
}

function destroyOverlayWindow(): void {
  const window = getOverlayWindow();
  overlayWindow = null;
  overlayLoaded = false;
  overlayPresentationActive = false;
  // 同 setOverlayIdlePresentationState：作废本次呈现，pending 的异步定位回调失效。
  overlayPresentationSeq += 1;
  pendingOverlayStart = null;
  pendingModifierOverlaySubmit = false;
  pendingModifierOverlaySuppressNextTap = false;
  pendingModifierOverlaySuppressNextRelease = false;
  overlayDragSession = null;
  unregisterOverlayCancelShortcut();
  if (!window) return;
  window.destroy();
}

function setOverlayIdlePresentationState(window: BrowserWindow): void {
  if (window.isDestroyed()) return;
  overlayPresentationActive = false;
  // 作废本次呈现：pending 的显示回调据此放弃显示。
  overlayPresentationSeq += 1;
  // `show: false` at BrowserWindow construction is not enough on macOS: a
  // prewarmed native window can still be unhidden when the app is activated by
  // a normal menu shortcut such as Cmd+,. Park the warm cache outside visible
  // screen space and make it transparent so even a native AppKit unhide cannot
  // surface it to the user. Explicit voice-input display always repositions and
  // restores opacity before showInactive().
  window.setOpacity(0);
  window.hide();
  window.setBounds(OVERLAY_IDLE_BOUNDS);
  window.setAlwaysOnTop(false);
  // The cached overlay is an input-method panel, not an app document window:
  // keep it out of the taskbar while idle.
  window.setSkipTaskbar(true);
  window.setFocusable(false);
}

function prepareOverlayForDisplay(window: BrowserWindow): void {
  if (window.isDestroyed()) return;
  overlayPresentationActive = true;
  window.setOpacity(1);
  window.setFocusable(true);
}

function registerOverlayCancelShortcut(): void {
  if (overlayCancelRegistered) return;
  const ok = globalShortcut.register(OVERLAY_CANCEL_ACCELERATOR, () => {
    const overlay = getOverlayWindow();
    if (!overlay) return;
    overlay.webContents.send('voice-input:global-overlay-command', { type: 'cancel' });
  });
  if (!ok) {
    log.warn('overlay cancel shortcut registration failed', { accelerator: OVERLAY_CANCEL_ACCELERATOR });
    return;
  }
  overlayCancelRegistered = true;
}

function unregisterOverlayCancelShortcut(): void {
  if (!overlayCancelRegistered) return;
  globalShortcut.unregister(OVERLAY_CANCEL_ACCELERATOR);
  overlayCancelRegistered = false;
}

async function showOverlayWindow(shortcutInvokedAt = Date.now()): Promise<void> {
  const existing = getOverlayWindow();
  // 第一个条件是原有行为（窗口已可见就提交）；第二个补上「呈现已开始、正等着
  // 显示」这段窗口，否则等待期内的第二次按键会再开一次呈现，renderer 收到重复
  // start 会忽略，用户那一下等于丢了。
  if (existing && (existing.isVisible() || isOverlayPresentationOpen(existing))) {
    existing.webContents.send('voice-input:global-overlay-command', { type: 'submit' });
    return;
  }

  log.debug('global overlay show requested', {
    elapsedSinceShortcutMs: Date.now() - shortcutInvokedAt,
  });

  const window = existing ?? createOverlayWindow(shortcutInvokedAt);
  pendingOverlayStart = { shortcutInvokedAt };
  if (overlayLoaded) {
    pendingOverlayStart = null;
    startLoadedOverlaySession(window, shortcutInvokedAt);
  }
}

function createOverlayWindow(shortcutInvokedAt: number): BrowserWindow {
  // 建窗时的 bounds 只是占位：真正的定位在 positionOverlayWindow 里按鼠标所在屏做。
  const bounds = computeOverlayBounds(getCursorDisplay());
  // The global voice overlay behaves like an input-method candidate panel:
  // visible above other apps, not part of normal app switching, and not allowed
  // to take over the text field that will receive the paste.
  //
  // Keep platform responsibilities separate:
  // - This BrowserWindow config only describes the temporary overlay.
  // - appPresence.ts owns the invariant that the primary app remains visible in
  //   the macOS Dock / Windows taskbar.
  // - Paste target focus is restored later by explicit paste-target logic, not
  //   by activating this overlay or the main app.
  const window = new BrowserWindow({
    ...bounds,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    // Platform presence is guarded centrally in appPresence.ts: the overlay is
    // taskbar-hidden, and idle visibility is handled by parking the cached
    // window off-screen and making it non-focusable.
    skipTaskbar: true,
    show: false,
    // The cached hidden overlay must be non-focusable while idle. We switch it
    // to focusable only for explicit overlay display so macOS menu activation
    // cannot restore a stale hidden overlay.
    focusable: false,
    acceptFirstMouse: true,
    // Create the cached window as a plain hidden window. The floating /
    // all-workspaces presentation is applied only in the explicit show path.
    //
    // Do not use the macOS "panel" window type here. In Electron/macOS this can
    // transiently push the whole process into an accessory-like activation state,
    // making the Dock icon disappear until appPresence.ts restores it.
    alwaysOnTop: false,
    // The overlay draws its own card shadow in renderer CSS. Native window
    // shadow is based on the full transparent BrowserWindow bounds, which
    // creates a visible stray outline below the actual card on macOS.
    hasShadow: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      // The overlay is intentionally non-activating. Keep its renderer on the
      // foreground scheduling path so microphone callbacks are not delayed.
      backgroundThrottling: false,
    },
  });

  markAppearanceSettingsReaderWindow(window);
  overlayWindow = window;
  overlayLoaded = false;
  // 浮窗建窗即 backgroundThrottling:false(保住麦克风回调调度),它的 Renderer 也装了
  // 装饰动画闸门(index.tsx 顶层安装,浮窗视图同样经过),但节流关闭会让 visibilityState
  // 恒为 visible。浮窗 hide 后窗口是缓存复用的、Renderer 仍活着,不广播的话 mic 波形
  // 这类常驻动画会在看不见的时候继续跑。
  installWindowHiddenBroadcast(window);
  window.on('show', () => {
    if (!overlayPresentationActive) {
      setImmediate(() => {
        if (!window.isDestroyed() && !overlayPresentationActive) {
          setOverlayIdlePresentationState(window);
        }
      });
    }
  });
  window.once('closed', () => {
    if (overlayWindow === window) overlayWindow = null;
    overlayLoaded = false;
    pendingOverlayStart = null;
    unregisterOverlayCancelShortcut();
    // A non-activating overlay must not leave the whole app in tool/background
    // presence. Restore after close, when paste/focus work is no longer in the
    // critical path.
    scheduleMainAppPresenceRestore('global-voice-overlay-closed');
  });
  window.webContents.once('did-finish-load', () => {
    log.debug('global overlay renderer loaded', {
      elapsedSinceShortcutMs: Date.now() - shortcutInvokedAt,
    });
  });
  const overlayViteDevServerUrl = !app.isPackaged && MAIN_WINDOW_VITE_DEV_SERVER_URL ? MAIN_WINDOW_VITE_DEV_SERVER_URL : null;
  if (overlayViteDevServerUrl) {
    const url = new URL(overlayViteDevServerUrl);
    url.search = OVERLAY_QUERY;
    window.loadURL(url.toString());
  } else {
    window.loadFile(
      path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`),
      { query: { view: 'voice-input-overlay' } },
    );
  }
  return window;
}

type DictionaryToastEntryPayload = {
  entryId: string;
  term: string;
};

function normalizeDictionaryToastEntries(payload: unknown): DictionaryToastEntryPayload[] {
  if (!payload || typeof payload !== 'object') return [];
  const candidate = payload as {
    entryId?: unknown;
    term?: unknown;
    entries?: unknown;
  };
  const rawEntries = Array.isArray(candidate.entries)
    ? candidate.entries
    : [{ entryId: candidate.entryId, term: candidate.term }];
  const seenIds = new Set<string>();
  return rawEntries
    .map((rawEntry) => {
      if (!rawEntry || typeof rawEntry !== 'object') return null;
      const entry = rawEntry as { entryId?: unknown; term?: unknown };
      const entryId = typeof entry.entryId === 'string' ? entry.entryId.trim() : '';
      const term = typeof entry.term === 'string'
        ? entry.term.trim().slice(0, DICTIONARY_TOAST_MAX_TERM_CHARS)
        : '';
      if (!entryId || !term || seenIds.has(entryId)) return null;
      seenIds.add(entryId);
      return { entryId, term };
    })
    .filter((entry): entry is DictionaryToastEntryPayload => Boolean(entry))
    .slice(0, DICTIONARY_TOAST_MAX_ENTRIES);
}

function showDictionaryToastWindow(payload: { entries: DictionaryToastEntryPayload[] }): void {
  // 有浮窗正在呈现（用户正在录音）时不弹 toast。toast 是 alwaysOnTop 的，且它的默认
  // 位置就是浮窗的默认位置——旧会话的建议迟到时退回默认位置，恰好会盖住正在录音的
  // 新浮窗五秒。词条本身已经落库，这个提示不重要到值得挡住用户的操作界面。
  if (isOverlayPresentationOpen(getOverlayWindow())) {
    log.debug('dictionary toast suppressed: overlay presentation is open', {
      entries: payload.entries.length,
    });
    return;
  }
  closeDictionaryToastWindow();
  const window = createDictionaryToastWindow(payload);
  dictionaryToastWindow = window;
  dictionaryToastCloseTimer = setTimeout(() => {
    closeDictionaryToastWindow();
  }, DICTIONARY_TOAST_DURATION_MS);
}

export function showVoiceInputDictionaryToast(
  entries: DictionaryToastEntryPayload[],
): void {
  if (entries.length === 0) return;
  showDictionaryToastWindow({ entries });
}

function createDictionaryToastWindow(payload: { entries: DictionaryToastEntryPayload[] }): BrowserWindow {
  // 词典 toast 贴着当前光标所在屏的浮窗默认位置出现。
  const overlayBounds = computeOverlayBounds(getCursorDisplay());
  const bounds = {
    x: Math.round(overlayBounds.x + (overlayBounds.width - DICTIONARY_TOAST_WIDTH) / 2),
    y: Math.round(overlayBounds.y + (overlayBounds.height - DICTIONARY_TOAST_HEIGHT) / 2),
    width: DICTIONARY_TOAST_WIDTH,
    height: DICTIONARY_TOAST_HEIGHT,
  };
  const window = new BrowserWindow({
    ...bounds,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    show: false,
    focusable: true,
    acceptFirstMouse: true,
    alwaysOnTop: true,
    hasShadow: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      backgroundThrottling: false,
      spellcheck: false,
    },
  });

  markAppearanceSettingsReaderWindow(window);
  window.once('closed', () => {
    if (dictionaryToastWindow === window) dictionaryToastWindow = null;
    if (dictionaryToastCloseTimer) {
      clearTimeout(dictionaryToastCloseTimer);
      dictionaryToastCloseTimer = null;
    }
    scheduleMainAppPresenceRestore('voice-dictionary-toast-closed');
  });
  window.webContents.once('did-finish-load', () => {
    if (window.isDestroyed()) return;
    window.setAlwaysOnTop(true, 'floating');
    window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    window.showInactive();
    scheduleMainAppPresenceRestore('voice-dictionary-toast-shown');
  });

  // 词典 toast 同样 backgroundThrottling:false 且加载主 renderer 入口(index.html
  // ?view=voice-input-dictionary-toast),顶层已安装装饰动画闸门 —— 不广播的话
  // hide(如 Cmd+H)后 visibilityState 恒为 visible,闸门静默失效。
  installWindowHiddenBroadcast(window);

  const toastViteDevServerUrl = !app.isPackaged && MAIN_WINDOW_VITE_DEV_SERVER_URL ? MAIN_WINDOW_VITE_DEV_SERVER_URL : null;
  if (toastViteDevServerUrl) {
    const url = new URL(toastViteDevServerUrl);
    url.search = DICTIONARY_TOAST_QUERY;
    url.searchParams.set('entries', JSON.stringify(payload.entries));
    window.loadURL(url.toString());
  } else {
    window.loadFile(
      path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`),
      {
        query: {
          view: 'voice-input-dictionary-toast',
          entries: JSON.stringify(payload.entries),
        },
      },
    );
  }
  return window;
}

function startLoadedOverlaySession(window: BrowserWindow, shortcutInvokedAt: number): void {
  if (window.isDestroyed()) return;

  const presentationSeq = ++overlayPresentationSeq;
  // Startup ordering is intentional:
  // 1. Position + prepare the overlay window.
  // 2. Tell the renderer to start microphone capture as soon as it is ready.
  // 3. Show the overlay on the next tick so UI display no longer gates mic start.
  positionOverlayWindow(window);
  prepareOverlayForDisplay(window);

  registerOverlayCancelShortcut();
  window.setAlwaysOnTop(true, 'floating');
  window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  window.webContents.send('voice-input:global-overlay-command', { type: 'start' });
  if (pendingModifierOverlaySubmit) {
    pendingModifierOverlaySubmit = false;
    setImmediate(() => {
      // 同 show()：这条延迟提交也必须绑定呈现代次。窗口是跨会话复用的，
      // overlayPresentationActive 是进程级状态，取消后紧接着重启会让它重新为
      // true，届时旧会话的回调会把刚开始录音的新会话直接提交掉。
      if (!isCurrentOverlayPresentation(window, presentationSeq)) {
        log.debug('pending modifier submit dropped: presentation no longer current');
        return;
      }
      window.webContents.send('voice-input:global-overlay-command', { type: 'submit' });
    });
  }
  const show = (): void => {
    // 显示延后一个 tick，期间用户可能已经取消。取消只让缓存窗口进 idle、不销毁，
    // 所以只查 isDestroyed() 会让已取消的浮窗重新出现。
    if (!isCurrentOverlayPresentation(window, presentationSeq)) {
      log.debug('global overlay show skipped: presentation no longer current');
      return;
    }
    log.debug('global overlay ready to show', {
      elapsedSinceShortcutMs: Date.now() - shortcutInvokedAt,
    });
    window.showInactive();
    // showInactive preserves the user's focused app, but some Electron/macOS
    // combinations can still perturb app-level presence. Restore immediately
    // after showing without focusing the main app.
    scheduleMainAppPresenceRestore('global-voice-overlay-shown');
  };
  setImmediate(show);
}

/** 判断一次异步定位结果是否还属于「当前这次浮窗呈现」。 */
function isCurrentOverlayPresentation(window: BrowserWindow, presentationSeq: number): boolean {
  return overlayPresentationSeq === presentationSeq
    && overlayPresentationActive
    && overlayWindow === window
    && !window.isDestroyed();
}

function showPassiveOverlayWindow(window: BrowserWindow): void {
  if (window.isDestroyed()) return;
  // 被动呈现走的是「启动失败 / 粘贴失败后把浮窗重新亮出来」，属于同一次会话的延续，
  // 必须留在它刚才所在的位置：这时重新按鼠标所在屏定位，会让错误提示从用户正在用的
  // 那块屏跳到鼠标那块屏。浮窗 hide 后被停到屏幕外，所以用最近一次实际呈现的 bounds，
  // 那块屏已经不存在时才退回默认定位。
  const previousBounds = lastPresentedOverlayBounds;
  if (previousBounds && isBoundsCenterOnDisplay(previousBounds, getOverlayPlacementDisplays())) {
    window.setBounds(previousBounds);
  } else {
    positionOverlayWindow(window);
  }
  registerOverlayCancelShortcut();
  window.setAlwaysOnTop(true, 'floating');
  window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  prepareOverlayForDisplay(window);
  window.showInactive();
  scheduleMainAppPresenceRestore('global-voice-overlay-passive-shown');
}

/**
 * 把浮窗定位到鼠标所在屏。
 *
 * 屏内位置沿用「记忆优先」：用户拖动过就用保存位置（clamp 进可见区域），
 * 保存位置在别的屏上时按相对比例迁移过来，从未拖动过则用该屏默认位置。
 */
function positionOverlayWindow(window: BrowserWindow): void {
  const display = getCursorDisplay();
  const displays = getOverlayPlacementDisplays();
  const bounds = resolveOverlayInitialBounds({
    savedPosition: voiceInputOverlayPositionStore.read(),
    displays,
    activeDisplay: displays.find((candidate) => candidate.id === display.id) ?? null,
    size: { width: OVERLAY_WIDTH, height: OVERLAY_HEIGHT },
    contentInset: OVERLAY_SHADOW_PADDING,
    edgePadding: OVERLAY_EDGE_PADDING,
    fallbackBounds: computeOverlayBounds(display),
  });
  lastPresentedOverlayBounds = bounds;
  window.setBounds(bounds);
}

function getCursorDisplay(): Display {
  return screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
}

function getOverlayPlacementDisplays(): OverlayPlacementDisplay[] {
  return screen.getAllDisplays().map((display) => ({
    id: display.id,
    workArea: display.workArea,
  }));
}

function computeOverlayBounds(display: Display): Rectangle {
  const x = Math.round(display.workArea.x + (display.workArea.width - OVERLAY_WIDTH) / 2);
  // Place the global dictation panel at 86% of the active screen's usable
  // height. A proportional position keeps it visually balanced across laptop
  // and external displays, unlike a fixed top offset.
  const availableHeight = Math.max(0, display.workArea.height - OVERLAY_HEIGHT);
  const preferredY = display.workArea.y + Math.round(availableHeight * OVERLAY_VERTICAL_PLACEMENT);
  const minY = display.workArea.y + OVERLAY_EDGE_PADDING;
  const maxY = display.workArea.y + display.workArea.height - OVERLAY_HEIGHT - OVERLAY_EDGE_PADDING;
  const y = Math.min(Math.max(preferredY, minY), Math.max(minY, maxY));
  return { x, y, width: OVERLAY_WIDTH, height: OVERLAY_HEIGHT };
}

async function pasteTextToFocusedTarget(text: string, rawTranscriptText?: string): Promise<void> {
  void rawTranscriptText;
  log.debug(PASTE_DEBUG_TAG, 'paste start', { chars: text.length });

  const snapshot = captureClipboardSnapshot();
  clipboard.writeText(text);
  const pasteStartedAt = Date.now();
  try {
    await simulatePasteShortcut();
  } catch (pasteError) {
    // Failure path restores synchronously. The +600ms delay used on success
    // exists so target apps can finish async clipboard reads after Ctrl+V —
    // there is no such reader after a failed paste. Keeping the delay races
    // the renderer copy-fallback button: that button rewrites the same voice
    // text to the clipboard, the scheduled restore then sees
    // readText === expectedTemporaryText, assumes "still our temp text" and
    // overwrites the user's freshly copied text with the snapshot. Tombstone
    // when snapshot is null.
    if (snapshot) {
      restoreClipboardSnapshot(snapshot, text);
    } else {
      try {
        if (clipboard.readText('clipboard') === text) {
          clipboard.clear('clipboard');
          log.warn('cleared clipboard after paste failure with no snapshot', {
            chars: text.length,
          });
        }
      } catch (clipboardError) {
        log.warn('clipboard tombstone after paste failure failed', {
          error: stringifyError(clipboardError),
        });
      }
    }
    throw pasteError;
  }
  log.info('pasted global voice input text', {
    chars: text.length,
    platform: process.platform,
    commandIssued: true,
    verified: false,
    elapsedMs: Date.now() - pasteStartedAt,
  });
  scheduleClipboardRestore(snapshot, text);
}

function scheduleClipboardRestore(snapshot: ClipboardSnapshot | null, expectedTemporaryText: string): void {
  if (!snapshot) return;
  // Windows Ctrl+V 的目标 App 读剪贴板可能比命令返回晚一点。延后一点恢复,
  // 且放在非关键路径上,浮窗可以尽早收起。
  log.debug(PASTE_DEBUG_TAG, 'clipboard restore scheduled', {
    delayMs: CLIPBOARD_RESTORE_DELAY_MS,
  });
  setTimeout(() => {
    restoreClipboardSnapshot(snapshot, expectedTemporaryText);
  }, CLIPBOARD_RESTORE_DELAY_MS);
}

function captureClipboardSnapshot(): ClipboardSnapshot | null {
  try {
    const formats = clipboard.availableFormats('clipboard');
    const image = clipboard.readImage('clipboard');
    const bookmark = readClipboardBookmark();
    return {
      formats,
      text: clipboard.readText('clipboard'),
      html: clipboard.readHTML('clipboard'),
      rtf: clipboard.readRTF('clipboard'),
      bookmark,
      image: image.isEmpty() ? null : image,
      // Electron's typed clipboard helpers do not cover file references and
      // app-specific pasteboard payloads. Keeping the raw format buffers lets
      // us restore those formats when the platform clipboard implementation
      // supports them, while the common fields above remain the reliable
      // fallback for text/html/rtf/image/bookmark content.
      buffers: formats
        .map((format) => readClipboardBuffer(format))
        .filter((entry): entry is { format: string; buffer: Buffer } => Boolean(entry)),
    };
  } catch (error) {
    log.warn('clipboard snapshot failed before global paste', { error: stringifyError(error) });
    return null;
  }
}

function readClipboardBookmark(): { title: string; url: string } | null {
  try {
    const bookmark = clipboard.readBookmark();
    return bookmark.title || bookmark.url ? bookmark : null;
  } catch {
    return null;
  }
}

function readClipboardBuffer(format: string): { format: string; buffer: Buffer } | null {
  try {
    const buffer = clipboard.readBuffer(format);
    return buffer.byteLength > 0 ? { format, buffer: Buffer.from(buffer) } : null;
  } catch {
    return null;
  }
}

function restoreClipboardSnapshot(snapshot: ClipboardSnapshot | null, expectedTemporaryText: string): void {
  if (!snapshot) return;
  try {
    if (clipboard.readText('clipboard') !== expectedTemporaryText) {
      log.info('skip clipboard restore because clipboard changed after global paste');
      return;
    }

    clipboard.clear('clipboard');
    if (shouldPreferRawClipboardRestore(snapshot)) {
      if (!restoreRawClipboardFormats(snapshot)) {
        restoreCommonClipboardFormats(snapshot);
      }
      return;
    }
    if (!restoreCommonClipboardFormats(snapshot)) {
      restoreRawClipboardFormats(snapshot);
    }
  } catch (error) {
    log.warn('clipboard restore failed after global paste', { error: stringifyError(error) });
  }
}

function restoreRawClipboardFormats(snapshot: ClipboardSnapshot): boolean {
  let restored = false;
  for (const { format, buffer } of snapshot.buffers) {
    try {
      clipboard.writeBuffer(format, buffer, 'clipboard');
      restored = true;
    } catch {
      // Some native pasteboard formats are read-only through Electron.
    }
  }
  return restored;
}

function shouldPreferRawClipboardRestore(snapshot: ClipboardSnapshot): boolean {
  if (snapshot.buffers.length === 0) return false;
  if (!snapshot.text && !snapshot.html && !snapshot.rtf && !snapshot.image && !snapshot.bookmark) return true;
  return snapshot.formats.some((format) => {
    const normalized = format.toLowerCase();
    return normalized.includes('file') || normalized.includes('filename');
  });
}

function restoreCommonClipboardFormats(snapshot: ClipboardSnapshot): boolean {
  const data: Parameters<typeof clipboard.write>[0] = {};
  if (snapshot.text) data.text = snapshot.text;
  if (snapshot.html) data.html = snapshot.html;
  if (snapshot.rtf) data.rtf = snapshot.rtf;
  if (snapshot.image) data.image = snapshot.image;
  if (snapshot.bookmark?.url) {
    data.text = data.text || snapshot.bookmark.url;
    data.bookmark = snapshot.bookmark.title || snapshot.bookmark.url;
  }

  if (Object.keys(data).length > 0) {
    clipboard.write(data, 'clipboard');
    return true;
  }
  if (snapshot.formats.length === 0) {
    clipboard.clear('clipboard');
    return true;
  }
  return false;
}

async function simulatePasteShortcut(): Promise<void> {
  await execFilePromise('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    'Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait("^v")',
  ]);
}

function stringifyError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function execFilePromise(
  command: string,
  args: string[],
  fallbackMessage?: string,
  options?: { timeoutMs?: number; input?: string },
): Promise<string> {
  if (options?.input !== undefined) {
    return spawnWithInputPromise(command, args, options.input, fallbackMessage, options.timeoutMs);
  }
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: options?.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS, windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        const detail = stderr?.toString().trim();
        reject(new PasteCommandError(fallbackMessage ?? 'Command failed.', detail || error.message));
        return;
      }
      resolve(stdout?.toString() ?? '');
    });
  });
}

function spawnWithInputPromise(
  command: string,
  args: string[],
  input: string,
  fallbackMessage?: string,
  timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGTERM');
      reject(new PasteCommandError(fallbackMessage ?? 'Command timed out.', `Command timed out after ${timeoutMs}ms.`));
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new PasteCommandError(fallbackMessage ?? 'Command failed.', error.message));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
      if (code !== 0) {
        reject(new PasteCommandError(fallbackMessage ?? 'Command failed.', stderr || `Command exited with code ${code}.`));
        return;
      }
      resolve(stdout);
    });
    child.stdin.end(input, 'utf8');
  });
}

class PasteCommandError extends Error {
  constructor(
    message: string,
    readonly detail: string,
    readonly code: VoiceInputGlobalErrorCode = 'failed',
  ) {
    super(message);
    this.name = 'PasteCommandError';
  }
}

function isReservedGlobalShortcut(shortcut: VoiceInputShortcut): boolean {
  return isWindowsReservedGlobalShortcut(shortcut);
}

function isWindowsReservedGlobalShortcut(shortcut: VoiceInputShortcut): boolean {
  const code = shortcut.code;
  const ctrlOnly = shortcut.modifiers.ctrl &&
    !shortcut.modifiers.alt &&
    !shortcut.modifiers.shift &&
    !shortcut.modifiers.meta;
  const altOnly = shortcut.modifiers.alt &&
    !shortcut.modifiers.ctrl &&
    !shortcut.modifiers.shift &&
    !shortcut.modifiers.meta;
  const ctrlAlt = shortcut.modifiers.ctrl &&
    shortcut.modifiers.alt &&
    !shortcut.modifiers.shift &&
    !shortcut.modifiers.meta;

  if (ctrlOnly && code === 'Space') return true;
  if (altOnly && new Set(['Tab', 'F4', 'Escape']).has(code)) return true;
  if (ctrlAlt && code === 'Delete') return true;
  return shortcut.modifiers.meta;
}

function toElectronAccelerator(shortcut: VoiceInputShortcut): string | null {
  if (shortcut.modifiers.fn) return null;
  const key = toAcceleratorKey(shortcut);
  if (!key) return null;

  const modifiers: string[] = [];
  if (shortcut.modifiers.ctrl) modifiers.push('Ctrl');
  if (shortcut.modifiers.alt) modifiers.push('Alt');
  if (shortcut.modifiers.shift) modifiers.push('Shift');
  if (shortcut.modifiers.meta) modifiers.push('Super');
  return [...modifiers, key].join('+');
}

function toAcceleratorKey(shortcut: VoiceInputShortcut): string | null {
  const { code, key } = shortcut;
  const keyFromCode = code.match(/^Key([A-Z])$/)?.[1] ?? code.match(/^Digit([0-9])$/)?.[1];
  if (keyFromCode) return keyFromCode;
  if (/^F(?:[1-9]|1[0-9]|2[0-4])$/.test(code)) return code;

  const mapped = KEY_CODE_TO_ACCELERATOR[code];
  if (mapped) return mapped;
  if (key && key.length === 1 && /^[A-Za-z0-9]$/.test(key)) return key.toUpperCase();
  return null;
}

const KEY_CODE_TO_ACCELERATOR: Record<string, string> = {
  Backspace: 'Backspace',
  Delete: 'Delete',
  Enter: 'Enter',
  Escape: 'Esc',
  Space: 'Space',
  Tab: 'Tab',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
};
