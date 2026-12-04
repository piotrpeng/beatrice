/**
 * 主进程卡顿诊断。主进程被占住时取图、IPC、数据库结果全部排队，但日志里只看得到
 * 「谁被耽误了」，看不到「谁在占着」。这里补三样：
 *
 * - 事件循环停摆超过 STALL_MS：记 `main event loop stalled`，带上停摆期间被调用过的
 *   IPC 通道（多数卡顿发生在某个 handler 的同步段或它 await 之后的续体里）；
 * - IPC handler 同步段超过 SLOW_IPC_MS：记 `ipc handler blocked main` 和通道名；
 * - 启动时设了 `KWORK_MAIN_PROFILE_SECONDS=<秒>`：进程内录这么久的 CPU profile，写到
 *   日志目录。打包版关了 --inspect，从外面附着不了，只能在进程里录。
 *
 * 只记通道名和耗时，不记参数和返回值。
 */
import { ipcMain } from 'electron';
import fs from 'node:fs';
import inspector from 'node:inspector';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { createLogger, getLogDir } from './logger';

const log = createLogger('main-stall');

const TICK_MS = 100;
const STALL_MS = 300;
const SLOW_IPC_MS = 100;
const RECENT_IPC_LIMIT = 32;
const MAX_PROFILE_SECONDS = 1800;

const recentIpc: Array<{ channel: string; at: number }> = [];

function noteIpc(channel: string, at: number): void {
  recentIpc.push({ channel, at });
  if (recentIpc.length > RECENT_IPC_LIMIT) recentIpc.shift();
}

/** 停摆窗口里调用过的通道,去重保序。 */
export function ipcChannelsSince(since: number): string[] {
  return [...new Set(recentIpc.filter((entry) => entry.at >= since).map((entry) => entry.channel))];
}

type Handler = (event: Electron.IpcMainInvokeEvent, ...args: unknown[]) => unknown;

/** 给 handler 套一层计时;只量同步段,await 之后的续体由停摆检测兜住。 */
export function timeIpcHandler(channel: string, handler: Handler, now = () => performance.now()): Handler {
  return (event, ...args) => {
    const start = now();
    noteIpc(channel, start);
    try {
      return handler(event, ...args);
    } finally {
      const syncMs = Math.round(now() - start);
      if (syncMs > SLOW_IPC_MS) log.info('ipc handler blocked main', { channel, syncMs });
    }
  };
}

let ipcTimingInstalled = false;

/** 必须在任何 ipcMain.handle 注册之前调用。 */
export function installIpcTiming(): void {
  if (ipcTimingInstalled) return;
  ipcTimingInstalled = true;
  const original = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = ((channel: string, handler: Handler) =>
    original(channel, timeIpcHandler(channel, handler))) as typeof ipcMain.handle;
}

/** 一次心跳:间隔比预期多出 STALL_MS 以上就记一行。返回本次心跳时刻。 */
export function checkStall(last: number, current: number): number {
  const stalledMs = Math.round(current - last - TICK_MS);
  if (stalledMs > STALL_MS) {
    log.info('main event loop stalled', { stalledMs, ipcDuringStall: ipcChannelsSince(last) });
  }
  return current;
}

let stallTimer: NodeJS.Timeout | null = null;

export function startStallMonitor(now = () => performance.now()): void {
  if (stallTimer) return;
  let last = now();
  stallTimer = setInterval(() => {
    last = checkStall(last, now());
  }, TICK_MS);
  stallTimer.unref();
}

/** `KWORK_MAIN_PROFILE_SECONDS` 合法时返回秒数(封顶 30 分钟),否则 null。 */
export function profileSecondsFromEnv(env: NodeJS.ProcessEnv): number | null {
  const seconds = Number(env.KWORK_MAIN_PROFILE_SECONDS);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return Math.min(Math.round(seconds), MAX_PROFILE_SECONDS);
}

export function startEnvRequestedProfile(env: NodeJS.ProcessEnv = process.env): void {
  const seconds = profileSecondsFromEnv(env);
  if (seconds === null) return;
  const session = new inspector.Session();
  const fail = (error: unknown) => {
    log.warn('main cpu profile failed', { error: String(error) });
    session.disconnect();
  };
  try {
    session.connect();
  } catch (error) {
    fail(error);
    return;
  }
  session.post('Profiler.enable', (enableError) => {
    if (enableError) return fail(enableError);
    session.post('Profiler.start', (startError) => {
      if (startError) return fail(startError);
      log.info('main cpu profile started', { seconds });
      setTimeout(() => {
        session.post('Profiler.stop', (stopError, result) => {
          if (stopError) return fail(stopError);
          const file = path.join(getLogDir(), `main-${new Date().toISOString().replace(/[:.]/g, '-')}.cpuprofile`);
          try {
            fs.writeFileSync(file, JSON.stringify(result.profile));
            log.info('main cpu profile saved', { file });
          } catch (error) {
            log.warn('main cpu profile save failed', { error: String(error) });
          }
          session.disconnect();
        });
      }, seconds * 1000).unref();
    });
  });
}
