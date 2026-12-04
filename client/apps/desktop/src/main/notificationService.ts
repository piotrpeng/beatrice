/**
 * notificationService — 角落 Q 版 Kwork 桌面通知：Solo 会话终态（完成 / 失败 / 待回复）与 Team 收件箱新通知
 * ---------------------------------------------------------------------------
 * 主进程层。IPC handler：`notification:show-session-event`（Solo 会话）、`notification:set-toast-palette`（当前主题色）；
 * Team 收件箱经 `team:notify`（team/ipc.ts）调 {@link showTeamInboxToast}。两种通知同一张卡、同一档开关：
 *   - 桌面通道只出角落 Q 版 Kwork，卡片第一行是来源（Solo 项目名 / 「个人」，Team 空间名）。
 *   - 点角色后把窗口拉到前台，并通过 `notification:focus-session` 把 sessionId
 *     广播给 renderer，由 renderer 路由跳转。
 *   - 飞书通道:payload.channels.feishu === true 时,额外通过 feishuIm
 *     给当前 bot owner 私聊发一条 markdown 文本(复用 scheduler-host/notifier
 *     的同源 API,不新增通道机制)。
 *
 * 通知偏好仍由 renderer 的 localStorage 持久化。普通会话在 renderer gate 后通过
 * payload.channels 分发；scheduler 从 main 直接发桌面通知，因此 renderer 会把
 * `notifications.chibiMode` 轻量同步到 main。飞书仍只按调用方 channels 分发，
 * 且额外要求 ownerOpenId 存在（TOFU 绑定前不发，只 warn）。
 */
// Modified by the Kwork project.

import { app, BrowserWindow, ipcMain } from 'electron';
import type { FeishuIM } from '@cindy/im';

import { markSessionNeedsAttention } from './appBadgeService';
import { isFocusedAppContentWindow } from './windowFocusClassifier';
import { getMobileNotifyGeneration, sendMobileSessionNotify } from './device-link';
import { latestMessageText } from './localDb/latestMessageText';
import { isSessionNotificationsMutedSync } from './localDb/sessionFlagRegistry';
import { drainPersistQueue } from './messagePersistBroadcaster';
import { createLogger } from './logger';
import { closeSessionChibiToast, setChibiToastPalette, showSessionChibiToast } from './sessionChibiToast';
import { parseChibiToastPalette, type ChibiToastSource } from './sessionChibiToastHtml';
import {
  getSessionExternalNotificationText,
  getSessionNotificationBody,
  getSessionNotificationUntitled,
  getSoloNotificationSource,
  type SessionEventKind,
} from './sessionNotificationCopy';

export type { SessionEventKind } from './sessionNotificationCopy';

export type ChibiNotifyMode = 'always' | 'unfocused' | 'off';

const log = createLogger('notificationService');
let chibiNotifyMode: ChibiNotifyMode = 'always';

export function isChibiNotifyMode(value: unknown): value is ChibiNotifyMode {
  return value === 'always' || value === 'unfocused' || value === 'off';
}

export function getChibiNotifyMode(): ChibiNotifyMode {
  return chibiNotifyMode;
}

export function getChibiToastEnabled(): boolean {
  return chibiNotifyMode !== 'off';
}

/** 角落角色未关闭时，桌面通道就要走。 */
export function shouldDispatchDesktopSessionEvent(): boolean {
  return chibiNotifyMode !== 'off';
}

/**
 * kind:
 *   - 'done'        — agent 真完成了一轮，没有待回复事项
 *   - 'error'       — agent 本轮以报错结束
 *   - 'needs-reply' — agent 抛出 ask-user / permission / plan-review，等用户处理
 */
interface ShowSessionEventPayload {
  sessionId: string;
  eventId?: string;
  title: string;
  kind: SessionEventKind;
  /** 会话所在项目的显示名（和侧栏一致）；不在任何项目下为 null，角落卡片第一行写「个人」 */
  project: string | null;
  /**
   * 渠道偏好。renderer 侧 gate 后填入,缺省时按"仅桌面"兼容,防御漏传——
   * 当前唯一 invoke 调用方 CCAgentSidebarUpper.tsx 总是显式传 channels,
   * 这层 default 仅为新增调用方留兜底。
   * mobile 通道没有桌面侧开关:是否收到由手机端自行注册/注销推送 token 决定,
   * 发送侧的防打扰(远程正在看该会话 / 短窗去重)在 device-link 模块内收口。
   */
  channels?: { desktop?: boolean; feishu?: boolean; mobile?: boolean };
}

export interface WindowPlacement {
  fullscreen: boolean;
  maximized: boolean;
  bounds: { x: number; y: number; width: number; height: number };
}

export function isKworkInForeground(getWindow?: () => BrowserWindow | null): boolean {
  const host = getWindow?.();
  if (host && !host.isDestroyed() && host.isVisible() && !host.isMinimized() && host.isFocused()) return true;
  return BrowserWindow.getAllWindows().some((win) => isFocusedAppContentWindow(win) && win.isVisible() && !win.isMinimized());
}

export function snapshotWindowPlacement(win: BrowserWindow): WindowPlacement {
  const fullscreen = win.isFullScreen() || Boolean(win.isSimpleFullScreen?.());
  return {
    fullscreen,
    maximized: !fullscreen && win.isMaximized(),
    bounds: { ...win.getBounds() },
  };
}

export function restoreWindowPlacement(win: BrowserWindow, placement: WindowPlacement): void {
  if (win.isMinimized()) win.restore();
  if (placement.fullscreen) {
    if (!win.isFullScreen()) win.setFullScreen(true);
    return;
  }
  if (win.isFullScreen()) win.setFullScreen(false);
  if (placement.maximized) {
    if (!win.isMaximized()) win.maximize();
    return;
  }
  if (win.isMaximized()) win.unmaximize();
  win.setBounds(placement.bounds);
}

function bringWindowForward(win: BrowserWindow): void {
  if (!win.isVisible()) win.show();
  if (process.platform === 'win32') {
    app.focus();
    win.moveTop();
  }
  win.focus();
  if (process.platform === 'darwin') app.focus({ steal: true });
}

/**
 * 把窗口拉到前台并广播 sessionId 给 renderer 路由跳转。
 * 全屏 / 最大化 / 普通窗口位置按弹出角色时记下的 placement 还原，
 * 不用 setAlwaysOnTop，避免 Windows 把全屏打回普通窗。
 */
function focusWindow(
  getWindow: () => BrowserWindow | null,
  sessionId: string,
  placement: WindowPlacement | null,
): void {
  const win = getWindow();
  if (!win) return;
  if (placement) restoreWindowPlacement(win, placement);
  else if (win.isMinimized()) win.restore();
  bringWindowForward(win);
  if (sessionId) win.webContents.send('notification:focus-session', sessionId);
}

/**
 * 从 main 内其它模块发送与会话通知同语义的桌面 toast。
 * Scheduler 运行在 main，必须直接调用此入口；`webContents.send` 同名 IPC 只会
 * 发给 renderer，不会命中 main 的 `ipcMain.handle`。
 */
const shownSessionEvents = new Set<string>();
const SHOWN_SESSION_EVENTS_MAX = 1_000;

function firstDesktopSessionEvent(sessionId: string, kind: SessionEventKind, eventId: string): boolean {
  const key = JSON.stringify([getMobileNotifyGeneration(), sessionId, kind, eventId]);
  if (shownSessionEvents.has(key)) return false;
  shownSessionEvents.add(key);
  if (shownSessionEvents.size > SHOWN_SESSION_EVENTS_MAX) {
    const oldest = shownSessionEvents.values().next().value;
    if (oldest !== undefined) shownSessionEvents.delete(oldest);
  }
  return true;
}

export function showDesktopSessionEvent(
  getWindow: () => BrowserWindow | null,
  payload: Pick<ShowSessionEventPayload, 'sessionId' | 'title' | 'kind' | 'project' | 'eventId'>,
): void {
  const { sessionId, title, kind, project, eventId } = payload;
  if (sessionId) markSessionNeedsAttention(sessionId);
  // 「消息免打扰」任务不再走外向提醒通道（系统 toast / 灵动岛 / 手机 / 飞书）；
  // 未读与角标已在上一行照常记账，任务内的提醒不受影响。
  if (isSessionNotificationsMutedSync(sessionId)) return;
  const safeTitle = title?.trim() || sessionId.slice(0, 8) || getSessionNotificationUntitled();
  if (chibiNotifyMode === 'off') return;
  if (chibiNotifyMode === 'unfocused' && isKworkInForeground(getWindow)) return;
  if (eventId && !firstDesktopSessionEvent(sessionId, kind, eventId)) return;
  const host = getWindow();
  const placement = host && !host.isDestroyed() ? snapshotWindowPlacement(host) : null;
  const activate = () => focusWindow(getWindow, sessionId, placement);
  try {
    showSessionChibiToast({
      source: soloSessionSource(project),
      title: safeTitle,
      body: getSessionNotificationBody(kind),
      kind,
      getWindow,
      onActivate: activate,
    });
  } catch (error) {
    log.warn('[notification] session chibi toast failed', error);
  }
}

function soloSessionSource(project: string | null): ChibiToastSource {
  if (project?.trim()) return { label: project.trim(), icon: { kind: 'folder' } };
  const label = getSoloNotificationSource();
  return { label, icon: { kind: 'text', text: Array.from(label)[0] ?? '' } };
}

/** Team 收件箱新通知：渲染进程（主窗口）判断过「正在看」和空间静音后经 `team:notify` 送来 */
export interface TeamInboxToastPayload {
  /** 收件箱通知 id：多个窗口各自收到同一条实时事件时，按它只弹一次 */
  itemId: string;
  spaceName: string;
  /** 空间头像：data URI 图片，或表情 / 文字；没设时为空串，用空间名首字 */
  spaceAvatar: string;
  title: string;
  body: string;
  kind: SessionEventKind;
}

const shownTeamItems = new Set<string>();
const SHOWN_TEAM_ITEMS_MAX = 1_000;

/** 照 Multica notification-gate：同一条通知只弹一次（多窗口、重连补发都会重复收到），记住最近 1000 条 */
function firstTimeTeamItem(itemId: string): boolean {
  if (shownTeamItems.has(itemId)) return false;
  shownTeamItems.add(itemId);
  if (shownTeamItems.size > SHOWN_TEAM_ITEMS_MAX) {
    const oldest = shownTeamItems.values().next().value;
    if (oldest !== undefined) shownTeamItems.delete(oldest);
  }
  return true;
}

/**
 * Team 收件箱通知走和 Solo 会话同一个角落角色（同一档「始终 / 仅失焦 / 关闭」）。
 * 点角色：窗口拉到前台，再由 onActivate 把路由推给发起的窗口。返回是否弹出。
 */
export function showTeamInboxToast(
  getWindow: () => BrowserWindow | null,
  payload: TeamInboxToastPayload,
  onActivate: () => void,
): boolean {
  if (!firstTimeTeamItem(payload.itemId)) return false;
  if (chibiNotifyMode === 'off') return false;
  if (chibiNotifyMode === 'unfocused' && isKworkInForeground(getWindow)) return false;
  const host = getWindow();
  const placement = host && !host.isDestroyed() ? snapshotWindowPlacement(host) : null;
  const avatar = payload.spaceAvatar.trim();
  try {
    showSessionChibiToast({
      source: {
        label: payload.spaceName,
        icon: avatar.startsWith('data:image/')
          ? { kind: 'image', src: avatar }
          : { kind: 'text', text: avatar || (Array.from(payload.spaceName.trim())[0] ?? '') },
      },
      title: payload.title,
      body: payload.body,
      kind: payload.kind,
      getWindow,
      onActivate: () => {
        const win = getWindow();
        if (win && !win.isDestroyed()) {
          if (placement) restoreWindowPlacement(win, placement);
          else if (win.isMinimized()) win.restore();
          bringWindowForward(win);
        }
        onActivate();
      },
    });
  } catch (error) {
    log.warn('[notification] team inbox chibi toast failed', error);
    return false;
  }
  return true;
}

export interface NotificationServiceDeps {
  getWindow: () => BrowserWindow | null;
  /**
   * 飞书 IM 实例,用于飞书通道发消息。来源与 scheduler-host/notifier.ts 相同
   * (main/im 模块单例),保证 owner openId 与卡片回执等行为一致。
   */
  feishuIm: FeishuIM;
}

export function initNotificationService(deps: NotificationServiceDeps): void {
  const { getWindow, feishuIm } = deps;
  app.on('before-quit', () => {
    closeSessionChibiToast();
  });

  ipcMain.handle('notification:set-chibi-mode', (_event, mode: unknown) => {
    if (!isChibiNotifyMode(mode)) {
      throw new TypeError('notification chibi mode must be always, unfocused, or off');
    }
    chibiNotifyMode = mode;
    return { ok: true as const };
  });

  // renderer 每次切主题 / 深浅后推一次当前主题的几种颜色，角落卡片下一条起照着画
  ipcMain.handle('notification:set-toast-palette', (_event, raw: unknown) => {
    const palette = parseChibiToastPalette(raw);
    if (!palette) throw new TypeError('invalid chibi toast palette');
    setChibiToastPalette(palette);
    return { ok: true as const };
  });

  ipcMain.handle(
    'notification:show-session-event',
    async (_event, payload: ShowSessionEventPayload): Promise<void> => {
      // renderer payload 不可信:mobile 通道会把 title/kind 送出本机(经 relay/APNs),
      // main 必须做运行时形状校验,TS 类型不算(electron-security 规则)。正文摘要
      // 不来自 renderer(main 侧读库),relay 有 per-user 频控、main 侧另有 5s
      // 去重与「被远程观看则不推」收口。
      assertValidSessionEventPayload(payload);
      const { sessionId, title, kind, project, channels, eventId } = payload;
      // 兜底：title 为空（极早期 session 还没生成标题）也别炸，用 sessionId 前 8 位顶上。
      const safeTitle = title?.trim() || sessionId.slice(0, 8);

      // channels 缺省/未传 → 默认仅桌面 (防御漏传,见 ShowSessionEventPayload 注释)。
      const wantDesktop = channels?.desktop ?? true;
      const wantFeishu = channels?.feishu === true;
      // 「消息免打扰」任务不再走任何外向提醒通道（系统 toast / 手机 / 飞书）；
      // 未读与角标照常记账，任务内的提醒不受影响。
      if (isSessionNotificationsMutedSync(sessionId)) {
        markSessionNeedsAttention(sessionId);
        return;
      }

      if (wantDesktop) {
        showDesktopSessionEvent(getWindow, { sessionId, title: safeTitle, kind, project, eventId });
      } else {
        // Dock/taskbar 角标独立于外发通道；即便只开飞书或两个通知开关都关闭，
        // session 进入终态后仍要在 Kwork 内标记为需要关注。
        markSessionNeedsAttention(sessionId);
      }

      if (channels?.mobile === true) {
        // fire-and-forget;离线 / 老 relay / 正被远程观看 / 短窗重复时静默跳过。
        // 整段放进独立 async 块不 await:persist 队列是全会话共享且无超时的,
        // 在这里同步等它会让别的会话的慢写入拖延本次飞书分支;半死 socket 的
        // ws.send 同步 throw 也一并落到 catch,不 reject 整个 invoke。
        // 代次在 await 之前捕获:等待期间发生登出/换号,发送侧按代次不一致丢弃,
        // 旧账号的会话标题不会经新账号的链路推出去。
        const generation = getMobileNotifyGeneration();
        void (async () => {
          // 体验优先(2026-07 产品决策):正文带该会话最近一条 assistant 内容,
          // 用户不打开 App 也能看到结果/提问。error 终态没有可靠的错误正文来源,
          // 回退终态短文案。先 drain 持久化队列:turn-done 时本轮 assistant 块
          // 可能仍在 writeChain 里,立刻读库会拿到上一轮文本(与摘要生成同口径)。
          const detail =
            kind === 'error'
              ? undefined
              : await drainPersistQueue()
                  .then(() => latestMessageText(sessionId, 'assistant'))
                  .catch(() => '');
          sendMobileSessionNotify({
            sessionId,
            title: safeTitle,
            kind,
            generation,
            ...(detail ? { detail } : {}),
          });
        })().catch((err) => {
          log.warn('[notification] mobile push failed (non-fatal)', err);
        });
      }

      if (wantFeishu) {
        await sendFeishuMessage(feishuIm, safeTitle, kind);
      }
    },
  );
}

const SESSION_EVENT_KINDS: ReadonlySet<string> = new Set(['done', 'error', 'needs-reply']);
const SESSION_ID_MAX_LENGTH = 256;
const SESSION_TITLE_MAX_LENGTH = 1024;
const PROJECT_NAME_MAX_LENGTH = 512;

/** show-session-event 的运行时校验:非法直接抛(invoke reject),不进任何通知通道。 */
function assertValidSessionEventPayload(
  payload: unknown,
): asserts payload is ShowSessionEventPayload {
  const p = payload as Partial<ShowSessionEventPayload> | null;
  if (
    !p ||
    typeof p !== 'object' ||
    typeof p.sessionId !== 'string' ||
    p.sessionId.length === 0 ||
    p.sessionId.length > SESSION_ID_MAX_LENGTH ||
    (p.eventId !== undefined && (typeof p.eventId !== 'string' || p.eventId.length === 0 || p.eventId.length > 512)) ||
    typeof p.title !== 'string' ||
    p.title.length > SESSION_TITLE_MAX_LENGTH ||
    typeof p.kind !== 'string' ||
    !SESSION_EVENT_KINDS.has(p.kind) ||
    !(p.project === null || (typeof p.project === 'string' && p.project.length <= PROJECT_NAME_MAX_LENGTH)) ||
    (p.channels !== undefined && (typeof p.channels !== 'object' || p.channels === null))
  ) {
    throw new TypeError('invalid session event payload');
  }
}

/**
 * 飞书私聊分支 — 给当前 bot owner 发一条 markdown 文本。
 *
 * ownerOpenId 由 ownerGuard 在用户首次私聊 bot 时 TOFU 记录;未绑定就跳过 + warn
 * (设置里开了开关但还没绑 bot 的边界状态)。整体不能 throw — 通知失败不能影响
 * 桌面通道的展示和上层调用方。
 */
async function sendFeishuMessage(
  feishuIm: FeishuIM,
  safeTitle: string,
  kind: SessionEventKind,
): Promise<void> {
  const ownerOpenId = feishuIm.getOwnerOpenId();
  if (!ownerOpenId) {
    log.warn('[notification] feishu skipped: no bot owner bound (user must DM the bot once)');
    return;
  }
  try {
    await feishuIm.sendMarkdownText(
      ownerOpenId,
      getSessionExternalNotificationText(safeTitle, kind),
    );
  } catch (err) {
    // 飞书 SDK 包了一层 axios; 400 等业务错误的真正 message 在 response.data 里,
    // 显式拆出来 log。与 scheduler-host/notifier.ts 的 catch 写法对齐。
    const r = (err as { response?: { data?: unknown; status?: number } }).response;
    log.warn(
      `[notification] feishu sendMarkdownText failed status=${r?.status ?? 'n/a'} body=${JSON.stringify(r?.data ?? null)} target=...${ownerOpenId.slice(-8)}`,
    );
  }
}
