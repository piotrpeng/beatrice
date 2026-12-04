/**
 * Team 实时事件：main 进程对控制面开一条 SSE（`/team/v1/events`），转发给所有窗口。
 *
 * - 渲染进程收到 `team:event`：`{type,space_id,user_id,payload,...}`，另有两种控制帧：
 *   `{type:'reset'}`（整页重取）和 `{type:'connection', state:'open'|'closed'}`
 * - Server 只在内存里推送、不回放：断线期间的事件找不回，所以每次重连成功（收到 `ready`）后发一次 `reset`；
 *   401 先换票；退避 0.5s → 10s
 * - 首个窗口 `team:events:start` 时开流，登出 / 换账号时重连
 */
import http from 'node:http';
import https from 'node:https';

import { BrowserWindow } from 'electron';

import { refreshAwbSession } from '../awb/controlPlane.js';
import { onAwbSessionCredentialsChanged, readAwbSessionCredentials } from '../awb/store.js';
import { currentTeamEndpoint } from './teamHttp.js';
import { teamConversationReplay } from './teamConversationRuntime.js';

export const TEAM_EVENT_CHANNEL = 'team:event';

type Frame = Record<string, unknown>;
const frameListeners = new Set<(frame: Frame) => void>();

export function subscribeMainTeamEvents(listener: (frame: Frame) => void): () => void {
  frameListeners.add(listener);
  if (teamEventStream.connected) listener({ type: 'connection', state: 'open' });
  teamEventStream.start();
  return () => { frameListeners.delete(listener); };
}

/** raw SDK 事件只在 main 获取；SSE 对 Renderer 只广播聊天失效提示。 */
export function rendererTeamFrame(frame: Frame): Frame | null {
  if (frame.type !== 'chat:engine_event') return frame;
  const payload = frame.payload && typeof frame.payload === 'object' ? frame.payload as Frame : frame;
  if (typeof payload.chat_id !== 'string' || !/^[\w-]{1,128}$/.test(payload.chat_id)) return null;
  return { type: 'chat:engine_event', payload: {
    chat_id: payload.chat_id,
    ...(typeof payload.seq === 'number' ? { seq: payload.seq } : {}),
    ...(typeof payload.generation === 'string' ? { generation: payload.generation } : {}),
  } };
}

function broadcast(frame: Frame): void {
  const safe = rendererTeamFrame(frame);
  if (!safe) return;
  for (const listener of frameListeners) listener(safe);
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(TEAM_EVENT_CHANNEL, safe);
  }
}

/** The same main cache is populated before any window can request its notified cursor. */
export async function projectTeamEngineFrame(frame: Frame, isCurrent: () => boolean = () => true): Promise<void> {
  if (!isCurrent()) return;
  const payload = frame.payload && typeof frame.payload === 'object' ? frame.payload as Frame : frame;
  await teamConversationReplay.acceptLive(payload);
  if (isCurrent()) broadcast(frame);
}

/** 解析 SSE 文本流；纯函数，便于单测。返回剩余未完成的缓冲。 */
export function parseSseChunk(buffer: string, onFrame: (data: Frame) => void): string {
  let rest = buffer;
  for (;;) {
    const idx = rest.indexOf('\n\n');
    if (idx < 0) return rest;
    const block = rest.slice(0, idx);
    rest = rest.slice(idx + 2);
    const data: string[] = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
    }
    if (!data.length) continue;
    try {
      onFrame(JSON.parse(data.join('\n')) as Frame);
    } catch {
      // 坏帧丢弃
    }
  }
}

class TeamEventStream {
  private started = false;
  connected = false;
  private req: http.ClientRequest | null = null;
  /** 上一条连接断过（或被主动重连）：下一次 `ready` 到来时通知渲染进程整页重取 */
  private needsReset = false;
  private backoffMs = 500;
  private timer: NodeJS.Timeout | null = null;
  private generation = 0;

  start(): void {
    if (this.started) return;
    this.started = true;
    onAwbSessionCredentialsChanged(() => this.onCredentialsChanged());
    this.connect();
  }

  private onCredentialsChanged(): void {
    if (this.connected) broadcast({ type: 'connection', state: 'closed' });
    this.reconnect(0);
  }

  private reconnect(delayMs: number): void {
    this.connected = false;
    this.needsReset = true;
    teamConversationReplay.invalidateLive();
    this.generation += 1;
    this.req?.destroy();
    this.req = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.connect(), delayMs);
    this.timer.unref?.();
  }

  private connect(): void {
    const creds = readAwbSessionCredentials();
    if (!creds) return; // 登录后 onCredentialsChanged 会再连
    let endpoint;
    try {
      endpoint = currentTeamEndpoint();
    } catch {
      return;
    }
    const gen = ++this.generation;
    const url = new URL(`${endpoint.baseUrl}/team/v1/events`);
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.request(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${endpoint.token}`, Accept: 'text/event-stream' },
    });
    this.req = req;
    // Server sends an SSE keepalive every 15s. Reconnect if a half-open stream stops delivering bytes.
    req.setTimeout(45_000, () => this.scheduleRetry(gen));
    req.on('response', (res) => {
      if (gen !== this.generation) return res.destroy();
      if (res.statusCode === 401) {
        res.resume();
        void refreshAwbSession().then(
          () => { if (gen === this.generation) this.reconnect(0); },
          () => this.scheduleRetry(gen),
        );
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        this.scheduleRetry(gen);
        return;
      }
      let buffer = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        buffer = parseSseChunk(buffer + chunk, (frame) => {
          if (gen !== this.generation) return;
          if (frame.type === 'ready') {
            this.connected = true;
            this.backoffMs = 500;
            broadcast({ type: 'connection', state: 'open' });
            if (this.needsReset) broadcast({ type: 'reset' });
            this.needsReset = false;
            return;
          }
          if (frame.type === 'reset') teamConversationReplay.invalidateLive();
          if (frame.type === 'chat:engine_event') {
            void projectTeamEngineFrame(frame, () => gen === this.generation);
          } else broadcast(frame);
        });
      });
      res.on('end', () => this.scheduleRetry(gen));
      res.on('error', () => this.scheduleRetry(gen));
    });
    req.on('error', () => this.scheduleRetry(gen));
    req.on('close', () => this.scheduleRetry(gen));
    req.end();
  }

  private scheduleRetry(gen: number): void {
    if (gen !== this.generation) return;
    broadcast({ type: 'connection', state: 'closed' });
    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, 10_000);
    this.reconnect(delay);
  }
}

export const teamEventStream = new TeamEventStream();
