/**
 * 客户端日志上报的 **electron 接线层** —— 本目录里唯一 import electron 的文件。
 *
 * 职责：
 *  - 把注入依赖（文件系统、时钟、fetch、授权读取、随机数）接到纯逻辑管道上；
 *  - 注册 `log-upload:*` IPC；
 *  - 接线四条路径：**例行自动**（每天一次，本文件新增）、崩溃即时
 *    （`lifecycle.onFatalShutdown`）、启动补传、原生崩溃兜底
 *    （`startup-diagnostics.getPreviousRunReports`）。
 *
 * 例行自动是主路径：登录着 Server 就每天传一次，不看任何开关（自建内网部署，日志回管理员
 * 自己的服务器）。另外三条是它为之外补的时机。
 *
 * 时序约束（需求 §4.5）：
 *  - **不阻塞启动**：`scheduleStartupBackfill()` 由 bootstrap 在主窗口 `ready-to-show`
 *    之后延迟调用；例行上报也一样延迟（`scheduleDailyUpload()`），采集本身是 async
 *    流式读 + 定期让出事件循环。
 *  - **不拖慢退出**：崩溃即时路径只同步写一个 <400B 的标记文件，随后 fire-and-forget 发起
 *    上传；它注册在 `onFatalShutdown`（不是 `onQuit`），因此不占 disposer 超时预算。
 */
// Modified by the Kwork project.

import { app, BrowserWindow, ipcMain } from 'electron';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { CURRENT_CINDY_REGION } from '../../shared/brandRegion';
import {
  LOG_UPLOAD_SETTINGS_CHANGE_CHANNEL,
  type LogUploadReason,
  type LogUploadResult,
  type LogUploadSettingsPayload,
} from '../../shared/logUpload';
import * as authManager from '../authManager';
import { createAwbNodeClient } from '../awb/controlPlane';
import { onAwbSessionCredentialsChanged } from '../awb/store';
import { isFatalShutdownReason, onFatalShutdown, onQuit } from '../lifecycle';
import { createLogger, getLogDir } from '../logger';
import { getPreviousRunReports } from '../startup-diagnostics';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { dateKeyLocal } from './collect';
import { collectLogsFromDisk } from './collectRuntime';
import {
  crashAtFromMarker,
  selectBackfillGrouping,
  shouldBackfillForReportKind,
} from './crashTriggers';
import type { ConsentGateDeps } from './consentGate';
import { evaluateGate } from './consentGate';
import { sendLogs } from './logSink';
import { resolveLogUploadTarget } from './logUploadTarget';
import {
  AUTO_LOOKBACK_DAYS,
  AUTO_MAX_BYTES_TOTAL,
  DAILY_UPLOAD_CHECK_INTERVAL_MS,
} from './limits';
import { PendingMarkerStore, type MarkerFs } from './pendingMarkers';
import type { LogUploadMeta, LogUploadTarget } from './types';
import { AutoUploadCursor, type CursorFs } from './uploadCursor';
import { deriveDailyUploadCode, dailyUploadSeed, generateUploadCode } from './uploadCode';
import { runUpload, type UploadOutcome } from './uploadRunner';
import { replaceFileSync } from '../utils/replaceFile.js';

const log = createLogger('log-upload');

/** 启动补传的延迟：让主窗口先出来、首帧的 IO 争用先过去。 */
const STARTUP_BACKFILL_DELAY_MS = 15_000;

let ipcRegistered = false;
let markerStore: PendingMarkerStore | null = null;
let cursorStore: AutoUploadCursor | null = null;
/** 手动上传的并发闸：同一时刻只允许一次（采集会读几 MB，重入没有意义）。 */
let manualUploadInFlight = false;
/** 例行上报的并发闸：与手动分开，两者互不阻塞，但各自的定时器不该重入。 */
let dailyUploadInFlight = false;
let startupBackfillTimer: ReturnType<typeof setTimeout> | null = null;
let dailyUploadTimer: ReturnType<typeof setInterval> | null = null;
let unsubscribeSession: (() => void) | null = null;

// ── 依赖装配 ────────────────────────────────────────────────────────────────

function markerDir(): string {
  return path.join(app.getPath('userData'), 'diagnostics', 'log-upload');
}

const markerFs: MarkerFs = {
  mkdirSync: (dir) => fs.mkdirSync(dir, { recursive: true }),
  readdirSync: (dir) => fs.readdirSync(dir),
  readFileSync: (file) => fs.readFileSync(file, 'utf-8'),
  writeFileSync: (file, data) => fs.writeFileSync(file, data),
  renameSync: (from, to) => fs.renameSync(from, to),
  unlinkSync: (file) => fs.unlinkSync(file),
  statMtimeMs: (file) => fs.statSync(file).mtimeMs,
};

const cursorFs: CursorFs = {
  readFile: (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : null),
  // 原子写：先落临时文件再改名。半截 JSON 最多让下次多传一段（内容重复），不会丢东西。
  writeFileAtomic: (file, data) => {
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, data);
    replaceFileSync(tmp, file);
  },
};

function ensureMarkerStore(): PendingMarkerStore {
  if (!markerStore) {
    markerStore = new PendingMarkerStore({
      dir: markerDir(),
      fs: markerFs,
      now: () => Date.now(),
      pid: process.pid,
      appVersion: app.getVersion(),
      randomToken: () => crypto.randomBytes(6).toString('hex'),
      joinPath: (...parts) => path.join(...parts),
      warn: (message, err) => log.warn(message, err),
    });
  }
  return markerStore;
}

function ensureCursor(): AutoUploadCursor {
  if (!cursorStore) {
    cursorStore = new AutoUploadCursor({
      filePath: path.join(app.getPath('userData'), 'log-upload-cursor.json'),
      fs: cursorFs,
      warn: (message, err) => log.warn(message, err),
    });
  }
  return cursorStore;
}

/**
 * 当前上报目标 = 此刻登录的那台 Server（见 `logUploadTarget.ts`）。未登录返回 null。
 */
function currentTarget(): LogUploadTarget | null {
  return resolveLogUploadTarget();
}

/** 闸的依赖。唯一的条件就是「登录着一台 Server」。 */
const gateDeps: ConsentGateDeps = {
  isTargetConfigured: () => currentTarget() !== null,
};

function buildMeta(args: {
  uploadCode: string;
  reason: LogUploadReason;
  crashToken?: string;
  crashAtMs?: number;
}): LogUploadMeta {
  const authState = authManager.getAuthState();
  return {
    uploadCode: args.uploadCode,
    userId: authState.user?.id ?? '',
    deviceId: authManager.getDeviceId(),
    appVersion: app.getVersion(),
    region: CURRENT_CINDY_REGION,
    platform: process.platform,
    arch: process.arch,
    osVersion: os.release(),
    uiLanguage: app.getLocale(),
    reason: args.reason,
    crashToken: args.crashToken,
    crashAtMs: args.crashAtMs,
  };
}

function runnerDeps(withAutoCursor: boolean) {
  return {
    gate: gateDeps,
    resolveTarget: currentTarget,
    collect: (request: {
      reason: LogUploadReason;
      anchors: number[];
      startOffsets?: Record<string, number>;
      lookbackDays?: number;
      recordCap?: number;
      maxBytesTotal?: number;
    }) => collectLogsFromDisk(request),
    send: (target: LogUploadTarget, meta: LogUploadMeta, records: Parameters<typeof sendLogs>[3]) =>
      sendLogs(
        {
          // 每批新建一次 client:它内部读当前 session credentials 并在 401 时自己刷 token,
          // 长上报跨过 token 过期时间点也不会整次失败。
          sendBatch: async (batch) => {
            await createAwbNodeClient().rpc('client_log_upload', {
              meta: batch.meta,
              logs: batch.logs,
            });
          },
        },
        target,
        meta,
        records,
      ),
    buildMeta,
    generateUploadCode: () => generateUploadCode((size) => crypto.randomBytes(size)),
    markers: ensureMarkerStore(),
    now: () => Date.now(),
    log: {
      info: (message: string, ...rest: unknown[]) => log.info(message, ...rest),
      warn: (message: string, ...rest: unknown[]) => log.warn(message, ...rest),
    },
    ...(withAutoCursor
      ? {
          autoCursor: ensureCursor(),
          autoLimits: {
            lookbackDays: AUTO_LOOKBACK_DAYS,
            // 不吃条数裁剪，体量交给字节预算：裁剪掉的那段会被游标跨过去、再也读不回来。
            recordCap: Number.POSITIVE_INFINITY,
            // 每天最多传这么多新日志（别占用户太多流量，见 limits 注释）。
            maxBytesTotal: AUTO_MAX_BYTES_TOTAL,
          },
          todayKey: () => dateKeyLocal(Date.now()),
        }
      : {}),
  };
}

// ── 设置 payload 与广播 ─────────────────────────────────────────────────────

export function logUploadSettingsPayload(): LogUploadSettingsPayload {
  const targetConfigured = currentTarget() !== null;
  return {
    targetConfigured,
    manualUploadAvailable: targetConfigured,
  };
}

function broadcastSettingsChange(): void {
  const payload = logUploadSettingsPayload();
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      win.webContents.send(LOG_UPLOAD_SETTINGS_CHANGE_CHANNEL, payload);
    } catch (err) {
      log.warn(`broadcast '${LOG_UPLOAD_SETTINGS_CHANGE_CHANNEL}' failed (non-fatal)`, err);
    }
  }
}

// ── 四条路径 ────────────────────────────────────────────────────────────────

/**
 * 崩溃即时：`lifecycle` 判定为致命 shutdown 的那一刻。
 *
 * 先**同步**写标记（进程可能马上就没了），再 fire-and-forget 发起一次尽最大努力的上传。
 * 即时上传拿不到崩溃后的收尾日志，所以**成功也不清标记**——完整现场靠下次启动补传
 * （需求 §4.1）。这里刻意不认领任何标记，`claimed` 传空数组即表达了这一点。
 */
function handleFatalShutdown(reason: string): void {
  try {
    if (evaluateGate(gateDeps).kind !== 'allowed') return; // 未登录:不写标记、不发字节
    const crashAtMs = Date.now();
    const marker = ensureMarkerStore().write('crash', crashAtMs);
    log.warn(`fatal shutdown (${reason}) — attempting immediate log upload (best effort)`);
    // 不 await:退出链不等它,进程没了就没了。
    void runUpload(runnerDeps(false), {
      reason: 'crash-immediate',
      anchors: [crashAtMs],
      claimed: [],
      crashToken: marker?.token,
      crashAtMs,
    }).catch(() => undefined);
  } catch (err) {
    // 崩溃处理链上绝不能抛第二个异常。
    log.warn('fatal-shutdown log upload hook failed (non-fatal)', err);
  }
}

/**
 * 原生崩溃兜底：启动尸检判定上次运行「异常退出且无任何退出记录」时补写标记。
 *
 * segfault / 被系统 kill / 主线程 hang 这类崩溃 JS 层根本没机会反应，只有 run marker 的
 * 尸检能发现。补写的标记会被同一次启动的补传路径捡走。
 */
function backfillMarkersFromPostmortem(): void {
  const store = ensureMarkerStore();
  for (const report of getPreviousRunReports()) {
    if (!shouldBackfillForReportKind(report.kind)) continue;
    const crashAtMs = crashAtFromMarker(report.marker) ?? Date.now();
    const written = store.write('native-crash', crashAtMs);
    log.warn(
      `postmortem kind=${report.kind} → pending log-upload marker ` +
        `${written ? `token=${written.token}` : '(write failed)'} crashAt=${new Date(crashAtMs).toISOString()}`,
    );
  }
}

/**
 * 启动补传 —— **崩溃场景的主力**。崩溃当时的收尾日志此刻已完整落盘。
 *
 * 一次处理所有已认领的标记：窗口按最早一次未传崩溃放宽，裁剪以「离任一崩溃时刻最近」为准，
 * 所以多次未传崩溃能在同一次上报里都被覆盖（需求 §4.5）。
 */
async function runStartupBackfill(): Promise<void> {
  const store = ensureMarkerStore();
  const claimed = store.claimAll();
  if (claimed.length === 0) return;
  const anchors = claimed.map((c) => c.marker.crashAtMs);
  log.info(`startup log-upload backfill: ${claimed.length} pending crash marker(s)`);
  // 归组令牌与崩溃时刻都取**最早那次崩溃**的同一个标记(claimAll 按 readdir 顺序返回,
  // claimed[0] 不一定是最早那次——token 与 crashAtMs 取自不同标记会归错组,见 selectBackfillGrouping)。
  const grouping = selectBackfillGrouping(claimed);
  const outcome = await runUpload(runnerDeps(false), {
    reason: 'crash-backfill',
    anchors,
    claimed,
    crashToken: grouping.crashToken,
    crashAtMs: grouping.crashAtMs,
  });
  log.info(`startup log-upload backfill outcome=${outcome.kind}`);
}

/**
 * 例行自动上报：**只要登录着 Server 就每天传一次**，不看任何开关。
 *
 * 判据是游标里记的成功**日期**而不是「隔了多久」，所以跨零点后的第一跳就会传，一天最多
 * 一次。编号由 (设备, 日期) 确定性推出，同一天重试多次都落进服务端同一份文件，不会摊成
 * 一堆碎片。
 *
 * 流量：单次最多 `AUTO_MAX_BYTES_TOTAL`（8MB）新日志，配合一天一次即每天上限 8MB；只传
 * 游标之后的新内容，不重传。机器关机 / 没登录都不会丢数据：游标不推进，下次从原地继续。
 */
async function runDailyUpload(): Promise<void> {
  if (dailyUploadInFlight) return;
  dailyUploadInFlight = true;
  try {
    const dateKey = dateKeyLocal(Date.now());
    const code = deriveDailyUploadCode(
      dailyUploadSeed(authManager.getDeviceId(), dateKey),
      (input) => crypto.createHash('sha256').update(input).digest(),
    );
    const outcome = await runUpload(runnerDeps(true), {
      reason: 'auto-daily',
      anchors: [],
      claimed: [],
      uploadCode: code,
    });
    log.info(`daily log upload outcome=${outcome.kind} code=${code}`);
  } catch (err) {
    log.warn('daily log upload failed (non-fatal)', err);
  } finally {
    dailyUploadInFlight = false;
  }
}

/**
 * 启动后的两条定时：崩溃补传（主力）与当天的例行上报。由 bootstrap 在主窗口
 * `ready-to-show` 之后调用。幂等。
 *
 * 例行那一跳**必须**在启动时试一次：定时器第一次触发要等满一个检查间隔，而用户很可能
 * 开一次应用不到一小时就关掉——只靠定时器的话这种短会话永远不会上报。两条串行跑，
 * 避免同时读同一批日志把启动 IO 翻倍。
 */
export function scheduleStartupBackfill(): void {
  if (startupBackfillTimer) return;
  startupBackfillTimer = setTimeout(() => {
    startupBackfillTimer = null;
    // 尸检补标记排在补传之前:同一次启动就能把原生崩溃的现场传上来。
    try {
      backfillMarkersFromPostmortem();
    } catch (err) {
      log.warn('postmortem marker backfill failed (non-fatal)', err);
    }
    void runStartupBackfill()
      .catch((err) => {
        log.warn('startup log-upload backfill failed (non-fatal)', err);
      })
      .finally(() => {
        // 「今天还没传过」才会真传；已传过就是一个空跳。
        void runDailyUpload();
      });
  }, STARTUP_BACKFILL_DELAY_MS);
  // 不阻止进程退出。
  startupBackfillTimer.unref?.();
}

/**
 * 例行上报的周期检查。同样由 bootstrap 在主窗口起来之后调，幂等。
 *
 * 这一跳是为了**应用跨零点还在开着**的情况（启动那一跳已经处理过短会话）。它本身不发字节，
 * 只在本地比对日期；真正上传一天最多一次，见 `runDailyUpload`。
 */
export function scheduleDailyUpload(): void {
  if (dailyUploadTimer) return;
  dailyUploadTimer = setInterval(() => {
    void runDailyUpload();
  }, DAILY_UPLOAD_CHECK_INTERVAL_MS);
  dailyUploadTimer.unref?.();
}

// ── IPC ─────────────────────────────────────────────────────────────────────

/** outcome → IPC 错误码。renderer 据此给出可区分的本地化文案。 */
function throwForOutcome(outcome: UploadOutcome): never {
  switch (outcome.kind) {
    case 'skipped-not-configured':
      return throwIpcError('LOG_UPLOAD_UNAVAILABLE', 'not signed in to a Kwork Server');
    case 'empty':
      return throwIpcError('LOG_UPLOAD_EMPTY', 'no uploadable log records were collected');
    case 'failed':
      return throwIpcError('LOG_UPLOAD_FAILED', `log upload failed with status ${outcome.status}`);
    default:
      return throwIpcError('LOG_UPLOAD_FAILED', `log upload failed (${outcome.kind})`);
  }
}

export function initLogUploadService(): void {
  if (ipcRegistered) {
    log.warn('initLogUploadService called twice, ignoring');
    return;
  }
  ipcRegistered = true;

  const target = currentTarget();
  log.info(
    `log upload ${target ? `ready (server=${target.serverUrl})` : 'idle (not signed in)'} ` +
      `region=${CURRENT_CINDY_REGION} packaged=${app.isPackaged === true}`,
  );

  // 崩溃即时路径。注册在 onFatalShutdown 而不是 onQuit:见 lifecycle.onFatalShutdown 注释。
  onFatalShutdown(handleFatalShutdown);

  // 上报目标跟着登录走 —— 登录 / 登出 / 换服务器都会改变 targetConfigured。
  // 不订阅的话,设置页只在打开那一刻取一次快照:用户登录后回到「关于」页,按钮还灰着。
  unsubscribeSession = onAwbSessionCredentialsChanged(() => broadcastSettingsChange());

  ipcMain.handle('log-upload:settings-get', (event) => {
    assertTrustedAppRendererEvent(event);
    return logUploadSettingsPayload();
  });

  ipcMain.handle('log-upload:upload-now', async (event): Promise<LogUploadResult> => {
    assertTrustedAppRendererEvent(event);
    if (manualUploadInFlight) {
      return throwIpcError('LOG_UPLOAD_BUSY', 'a log upload is already in progress');
    }
    manualUploadInFlight = true;
    try {
      const outcome = await runUpload(runnerDeps(false), {
        reason: 'manual',
        anchors: [],
        claimed: [],
      });
      if (outcome.kind !== 'uploaded') return throwForOutcome(outcome);
      return { uploadCode: outcome.uploadCode, recordCount: outcome.recordCount };
    } finally {
      manualUploadInFlight = false;
    }
  });

  onQuit('log-upload', () => {
    ipcRegistered = false;
    unsubscribeSession?.();
    unsubscribeSession = null;
    if (startupBackfillTimer) {
      clearTimeout(startupBackfillTimer);
      startupBackfillTimer = null;
    }
    if (dailyUploadTimer) {
      clearInterval(dailyUploadTimer);
      dailyUploadTimer = null;
    }
  });
}

export const __testing = {
  handleFatalShutdown,
  backfillMarkersFromPostmortem,
  runStartupBackfill,
  runDailyUpload,
  isFatalShutdownReason,
  setCursorForTests(cursor: AutoUploadCursor | null): void {
    cursorStore = cursor;
  },
  resetForTests(): void {
    ipcRegistered = false;
    markerStore = null;
    cursorStore = null;
    manualUploadInFlight = false;
    dailyUploadInFlight = false;
    unsubscribeSession?.();
    unsubscribeSession = null;
    if (startupBackfillTimer) {
      clearTimeout(startupBackfillTimer);
      startupBackfillTimer = null;
    }
    if (dailyUploadTimer) {
      clearInterval(dailyUploadTimer);
      dailyUploadTimer = null;
    }
  },
};
