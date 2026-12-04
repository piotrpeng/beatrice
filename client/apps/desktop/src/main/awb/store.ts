import { app } from 'electron';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { AwbPublicSnapshot, AwbSignedOutReason } from '../../shared/awbProfile.js';
import { createLogger } from '../logger.js';
import { atomicWriteFileSync } from '../utils/atomicWriteFile.js';
import { isAwbOffline } from './reachability.js';
import {
  bakedInAwbControlPlaneUrl,
  tryNormalizeAwbControlPlaneUrl,
} from './controlPlaneUrl.js';

const log = createLogger('awb/store');

const FILE_NAME = 'awb-session.json';

export interface AwbSessionCredentials {
  user: string;
  operator: string;
  displayName: string;
  nodeId: string;
  nodeUrl: string;
  nodeAccessToken: string;
  nodeExpiresAt: number;
  controlPlaneUrl?: string;
}

export interface AwbConnectionState {
  profile: AwbSessionCredentials | null;
  lastControlPlaneUrl: string | null;
  /** The legacy store's known endpoint, captured before any new account updates the address. */
  legacyRecoveryControlPlaneUrl: string | null;
  lastOkAt: number | null;
  lastError: string | null;
  /** 登录态被 Server 作废时记下原因，下次登录成功清掉。 */
  signedOutReason: AwbSignedOutReason | null;
}

const EMPTY_STATE: AwbConnectionState = {
  profile: null,
  lastControlPlaneUrl: null,
  legacyRecoveryControlPlaneUrl: null,
  lastOkAt: null,
  lastError: null,
  signedOutReason: null,
};

const SIGNED_OUT_REASONS: ReadonlySet<string> = new Set<AwbSignedOutReason>([
  'account-unavailable',
  'session-revoked',
  'expired',
]);

function storedControlPlaneUrl(raw: Record<string, unknown>, key: string): string | null {
  return tryNormalizeAwbControlPlaneUrl(raw[key]);
}

export function resolveAwbControlPlaneUrl(
  credentials?: Pick<AwbSessionCredentials, 'controlPlaneUrl'> | null,
  lastControlPlaneUrl?: string | null,
): string {
  return (
    tryNormalizeAwbControlPlaneUrl(credentials?.controlPlaneUrl) ??
    tryNormalizeAwbControlPlaneUrl(lastControlPlaneUrl) ??
    bakedInAwbControlPlaneUrl()
  );
}

function filePath(): string {
  return path.join(app.getPath('userData'), FILE_NAME);
}

function requiredString(raw: Record<string, unknown>, key: keyof AwbSessionCredentials): string {
  const value = raw[key];
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${key} required`);
  return value.trim();
}

function requiredExpiry(
  raw: Record<string, unknown>,
  key: 'nodeExpiresAt',
): number {
  const value = raw[key];
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${key} required`);
  }
  return value;
}

export function parseStoredAwbSessionCredentials(raw: unknown): AwbSessionCredentials {
  if (!raw || typeof raw !== 'object') throw new Error('credentials required');
  const src = raw as Record<string, unknown>;
  const credentials: AwbSessionCredentials = {
    user: requiredString(src, 'user'),
    operator: requiredString(src, 'operator'),
    displayName: requiredString(src, 'displayName'),
    nodeId: requiredString(src, 'nodeId'),
    nodeUrl: requiredString(src, 'nodeUrl').replace(/\/+$/, ''),
    nodeAccessToken: requiredString(src, 'nodeAccessToken'),
    nodeExpiresAt: requiredExpiry(src, 'nodeExpiresAt'),
  };
  const controlPlaneUrl = storedControlPlaneUrl(src, 'controlPlaneUrl');
  if (controlPlaneUrl) credentials.controlPlaneUrl = controlPlaneUrl;
  const nodeUrl = new URL(credentials.nodeUrl);
  if (!['http:', 'https:'].includes(nodeUrl.protocol)) throw new Error('nodeUrl must be http(s)');
  return credentials;
}

/** 读盘时遇到的瞬时 I/O 错误(EBUSY/EPERM/EACCES/EMFILE 等)——文件本身可能没坏,
 *  不删文件、也不能把这次的空状态当结果缓存下来,下次调用要重读。 */
class AwbStateReadIoError extends Error {}

function readRaw(): AwbConnectionState {
  const p = filePath();
  if (!fs.existsSync(p)) return { ...EMPTY_STATE };

  let text: string;
  try {
    text = fs.readFileSync(p, 'utf8');
  } catch (err) {
    log.warn('awb-session.json read failed (transient I/O error); keeping file, will retry', {
      code: (err as NodeJS.ErrnoException)?.code ?? null,
    });
    throw new AwbStateReadIoError(err instanceof Error ? err.message : String(err));
  }

  if (text.length > 64 * 1024) {
    log.warn('awb-session.json exceeds 64KB; treating as empty for this read');
    return { ...EMPTY_STATE };
  }

  try {
    const raw = JSON.parse(text) as Partial<AwbConnectionState> & Record<string, unknown>;
    const profile = raw.profile ? parseStoredAwbSessionCredentials(raw.profile) : null;
    const lastControlPlaneUrl = storedControlPlaneUrl(raw, 'lastControlPlaneUrl')
      ?? tryNormalizeAwbControlPlaneUrl(profile?.controlPlaneUrl);
    return {
      profile,
      lastControlPlaneUrl,
      legacyRecoveryControlPlaneUrl: 'legacyRecoveryControlPlaneUrl' in raw
        ? storedControlPlaneUrl(raw, 'legacyRecoveryControlPlaneUrl')
        : lastControlPlaneUrl,
      lastOkAt: typeof raw.lastOkAt === 'number' ? raw.lastOkAt : null,
      lastError: typeof raw.lastError === 'string' ? raw.lastError : null,
      signedOutReason:
        typeof raw.signedOutReason === 'string' && SIGNED_OUT_REASONS.has(raw.signedOutReason)
          ? (raw.signedOutReason as AwbSignedOutReason)
          : null,
    };
  } catch (err) {
    // JSON 解析失败,或字段校验(requiredString / requiredExpiry / URL 协议)没过:
    // 文件内容本身不可用,删掉重置为空状态。
    log.warn('awb-session.json invalid; credentials reset', {
      reason: err instanceof Error ? err.message : String(err),
    });
    try {
      fs.rmSync(p, { force: true });
    } catch {
      // Best effort cleanup of incompatible state.
    }
    return { ...EMPTY_STATE };
  }
}

let cache: AwbConnectionState | null = null;
let credentialsGeneration = 0;
const credentialsChangeListeners = new Set<() => void>();

function notifyCredentialsChanged(): void {
  for (const listener of credentialsChangeListeners) {
    try {
      listener();
    } catch {
      // Observers cannot break persistence.
    }
  }
}

export function onAwbSessionCredentialsChanged(listener: () => void): () => void {
  credentialsChangeListeners.add(listener);
  return () => credentialsChangeListeners.delete(listener);
}

export function readAwbState(): AwbConnectionState {
  if (cache) return cache;
  try {
    cache = readRaw();
  } catch (err) {
    if (err instanceof AwbStateReadIoError) {
      // 瞬时 I/O 错误:这次调用看到空状态,但不缓存——下次调用会重新读盘。
      return { ...EMPTY_STATE };
    }
    throw err;
  }
  return cache;
}

export function readAwbSessionCredentials(): AwbSessionCredentials | null {
  return readAwbState().profile;
}

/** Account identity for desktop storage; stays stable across token refresh and node moves. */
export function awbDataOwnerId(credentials: Pick<AwbSessionCredentials, 'user' | 'controlPlaneUrl'>): string {
  const endpoint = tryNormalizeAwbControlPlaneUrl(credentials.controlPlaneUrl)
    ?? resolveAwbControlPlaneUrl(undefined, readAwbState().lastControlPlaneUrl);
  if (!endpoint) throw new Error('Kwork Server address required for desktop data ownership');
  return `awb-${createHash('sha256').update(JSON.stringify([endpoint, credentials.user])).digest('hex')}`;
}

export function readAwbPublic(): AwbPublicSnapshot {
  const state = readAwbState();
  const p = state.profile;
  return {
    configured: Boolean(p),
    user: p?.user ?? null,
    operator: p?.operator ?? null,
    displayName: p?.displayName ?? null,
    nodeId: p?.nodeId ?? null,
    controlPlaneUrl: resolveAwbControlPlaneUrl(p, state.lastControlPlaneUrl),
    nodeExpiresAt: p?.nodeExpiresAt ?? null,
    lastOkAt: state.lastOkAt,
    lastError: state.lastError,
    offline: isAwbOffline(),
    signedOutReason: state.signedOutReason,
  };
}

export function awbCacheEndpointId(credentials: AwbSessionCredentials): string {
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([awbDataOwnerId(credentials), credentials.nodeId, credentials.operator]))
    .digest('hex')
    .slice(0, 24);
  return `awb:${fingerprint}`;
}

export function readAwbCacheEndpointId(): string {
  const credentials = readAwbSessionCredentials();
  if (!credentials) throw new Error('AWB session not configured');
  return awbCacheEndpointId(credentials);
}

export interface AwbCredentialsContext {
  credentials: AwbSessionCredentials;
  endpointId: string;
  generation: number;
}

export function captureAwbCredentialsContext(): AwbCredentialsContext {
  const credentials = readAwbSessionCredentials();
  if (!credentials) throw new Error('AWB session not configured');
  return {
    credentials: { ...credentials },
    endpointId: awbCacheEndpointId(credentials),
    generation: credentialsGeneration,
  };
}

export function isAwbCredentialsContextCurrent(
  context: Pick<AwbCredentialsContext, 'generation'>,
): boolean {
  return context.generation === credentialsGeneration;
}

/**
 * 身份是否还是同一个(Server + 账号 + 节点),而不是"凭据有没有换过一次"。
 * node token TTL 只有 15 分钟,续期会 bump generation —— 跨越一次续期的长回合
 * 用 `isAwbCredentialsContextCurrent` 判会被当成换了账号。跨 turn 的长任务判
 * 身份用这个;单次 RPC 那种秒级操作继续用 generation 就够。
 */
export function isAwbCredentialsIdentityCurrent(
  context: Pick<AwbCredentialsContext, 'endpointId'>,
): boolean {
  const credentials = readAwbSessionCredentials();
  return credentials ? awbCacheEndpointId(credentials) === context.endpointId : false;
}

export function readAwbCredentialsGeneration(): number {
  return credentialsGeneration;
}

export function bumpAwbCredentialsGeneration(): number {
  credentialsGeneration += 1;
  return credentialsGeneration;
}

/**
 * 健康标记（lastOkAt / lastError）的合并写盘窗口。
 *
 * 每个 renderer RPC 的成功/失败标记都曾同步原子写盘（单次 1-5ms 且全程在主进程
 * event loop 上），量大时主进程抖动。health 不是凭证：丢一次中间标记只影响
 * 「连接指示器多久前更新过」，不值得每次都打断 event loop。1 秒窗口把任意密度
 * 的标记合并成每窗口一次写。
 */
export const HEALTH_WRITE_DEBOUNCE_MS = 1000;

/**
 * 单一有序异步 writer 的状态。
 *
 * 有序性与代次防回退的关键在 `writerGeneration`：健康写只写内存（cache 即时更新，
 * snapshot 返回值零延迟），随后把「安排时刻的凭证代次」随任务入队。writer 循环
 * 串行消费——执行写盘前先比对当前代次：
 *   - 一致 → 把 cache 当前值落盘（写到的永远是此刻的最新状态，不是安排时刻的旧值）；
 *   - 不一致 → 说明等待窗口里发生过凭证变更（save/clear 已同步落盘新 profile），
 *     这份 health 快照是旧世界的，直接丢弃，绝不覆盖新 profile。
 * health 标记本身在任何代次下都允许落盘——拦的只是「旧 health 覆盖新 profile」，
 * 所以代次前进后的新标记会以新代次重新入队，照常写出。
 */
interface HealthWriteTask {
  generation: number;
}

const healthWriteQueue: HealthWriteTask[] = [];
let healthWriteTimer: ReturnType<typeof setTimeout> | null = null;
let healthWriterRunning = false;

function scheduleHealthWrite(): void {
  const task: HealthWriteTask = { generation: credentialsGeneration };
  healthWriteQueue.length = 0;
  healthWriteQueue.push(task);
  if (healthWriteTimer !== null) return;
  healthWriteTimer = setTimeout(() => {
    healthWriteTimer = null;
    void runHealthWriter();
  }, HEALTH_WRITE_DEBOUNCE_MS);
}

async function runHealthWriter(): Promise<void> {
  if (healthWriterRunning) return;
  healthWriterRunning = true;
  try {
    while (healthWriteQueue.length > 0) {
      const task = healthWriteQueue.shift();
      if (!task) break;
      // 等待窗口内发生过凭证变更：这份 health 快照已过时，丢弃不写。
      if (task.generation !== credentialsGeneration) continue;
      writeStateToDiskNow(cache);
    }
  } finally {
    healthWriterRunning = false;
  }
}

function writeStateToDiskNow(state: AwbConnectionState | null): void {
  if (!state) return;
  atomicWriteFileSync(filePath(), `${JSON.stringify(state, null, 2)}\n`);
}

/** 退出路径：挂起的 health 写必须同步冲掉，最后一条连接状态不留内存。 */
export function flushAwbPendingHealthWriteSync(): void {
  if (healthWriteTimer !== null) {
    clearTimeout(healthWriteTimer);
    healthWriteTimer = null;
  }
  while (healthWriteQueue.length > 0) {
    const task = healthWriteQueue.shift();
    if (!task) break;
    if (task.generation !== credentialsGeneration) continue;
    writeStateToDiskNow(cache);
  }
}

function writeState(next: AwbConnectionState, bump = false): void {
  if (bump) credentialsGeneration += 1;
  cache = next;
  // 凭证、登录态、登出必须立即 durable：同步原子写，不进合并窗口。
  writeStateToDiskNow(next);
  if (bump) notifyCredentialsChanged();
}

export function saveAwbSessionCredentials(credentials: AwbSessionCredentials): AwbPublicSnapshot {
  const controlPlaneUrl = resolveAwbControlPlaneUrl(credentials);
  writeState(
    {
      profile: { ...credentials, controlPlaneUrl },
      lastControlPlaneUrl: controlPlaneUrl,
      legacyRecoveryControlPlaneUrl: readAwbState().legacyRecoveryControlPlaneUrl,
      lastOkAt: null,
      lastError: null,
      signedOutReason: null,
    },
    true,
  );
  return readAwbPublic();
}

/** @param signedOutReason 登录态是被 Server 作废的才传；用户自己登出不传。 */
export function clearAwbSessionCredentials(
  signedOutReason: AwbSignedOutReason | null = null,
): AwbPublicSnapshot {
  const state = readAwbState();
  writeState(
    {
      ...EMPTY_STATE,
      lastControlPlaneUrl: state.lastControlPlaneUrl,
      legacyRecoveryControlPlaneUrl: state.legacyRecoveryControlPlaneUrl,
      signedOutReason,
    },
    true,
  );
  return readAwbPublic();
}

export function markAwbOk(): AwbPublicSnapshot {
  cache = { ...readAwbState(), lastOkAt: Date.now(), lastError: null };
  scheduleHealthWrite();
  return readAwbPublic();
}

export function markAwbError(message: string): AwbPublicSnapshot {
  cache = { ...readAwbState(), lastError: message.slice(0, 500) };
  scheduleHealthWrite();
  return readAwbPublic();
}

// 退出编排：before-quit 时把挂起的 health 写同步冲掉。store 自带接线，不依赖
// bootstrap 的 disposer 顺序（这里只动一个很小的 JSON 文件，同步写是安全量级）。
// app 事件能力缺失（局部 electron mock / 非 Electron 环境）时静默跳过 —— 挂起的
// health 写本来就有 writer 循环兜底，这里只是退出路径的最后一道 flush。
try {
  app.on('before-quit', () => {
    try {
      flushAwbPendingHealthWriteSync();
    } catch {
      // 退出路径上写失败不能阻断 app.exit。
    }
  });
} catch {
  // 没有 app 事件总线时跳过注册（测试 stub / 非 Electron 环境）。
}

export const __testing = {
  filePath,
  resetCache: () => {
    cache = null;
  },
  resetHealthWriterForTest: () => {
    if (healthWriteTimer !== null) {
      clearTimeout(healthWriteTimer);
      healthWriteTimer = null;
    }
    healthWriteQueue.length = 0;
    healthWriterRunning = false;
  },
  flushPendingHealthWriteForTest: () => {
    flushAwbPendingHealthWriteSync();
  },
};
