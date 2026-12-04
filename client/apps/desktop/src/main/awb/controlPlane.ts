import { activeOwnerScopeKey } from '../appSessionState.js';
import type { AwbSignedOutReason } from '../../shared/awbProfile.js';
import { AwbHttpClient, AwbHttpError } from './httpClient.js';
import { scopedEmployeeTicket } from './nodeScope.js';
import { bakedInAwbControlPlaneUrl, normalizeAwbControlPlaneUrl } from './controlPlaneUrl.js';
import {
  awbDataOwnerId,
  readAwbSessionCredentials,
  readAwbState,
  resolveAwbControlPlaneUrl,
  saveAwbSessionCredentials,
  type AwbSessionCredentials,
} from './store.js';

export function getAwbControlPlaneUrl(): string {
  try {
    const state = readAwbState();
    return resolveAwbControlPlaneUrl(state.profile, state.lastControlPlaneUrl);
  } catch {
    return bakedInAwbControlPlaneUrl();
  }
}

function stringField(raw: Record<string, unknown>, key: string): string {
  const value = raw[key];
  if (typeof value !== 'string' || !value.trim()) {
    throw new AwbHttpError(`invalid control plane response: ${key}`, 'bad_response');
  }
  return value.trim();
}

function expiryField(raw: Record<string, unknown>, key: string): number {
  const value = raw[key];
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim()
        ? Date.parse(value)
        : Number.NaN;
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new AwbHttpError(`invalid control plane response: ${key}`, 'bad_response');
  }
  return parsed;
}

function objectField(raw: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = raw[key];
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new AwbHttpError(`invalid control plane response: ${key}`, 'bad_response');
  }
  return value as Record<string, unknown>;
}

export function parseControlSession(raw: unknown): AwbSessionCredentials {
  if (!raw || typeof raw !== 'object') {
    throw new AwbHttpError('invalid control plane response', 'bad_response');
  }
  const src = raw as Record<string, unknown>;
  const user = objectField(src, 'user');
  const node = objectField(src, 'node');
  return {
    user: stringField(user, 'id'),
    operator: stringField(user, 'username'),
    displayName: stringField(user, 'display_name'),
    nodeId: stringField(node, 'id'),
    nodeUrl: stringField(node, 'url').replace(/\/+$/, ''),
    nodeAccessToken: stringField(src, 'node_token'),
    nodeExpiresAt: expiryField(src, 'node_token_expires_at'),
  };
}

export function parseControlResponse(raw: unknown): AwbSessionCredentials {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AwbHttpError('invalid control plane response envelope', 'bad_response');
  }
  return parseControlSession((raw as Record<string, unknown>).result);
}

async function controlRequest(
  path: string,
  token: string | null,
  body: Record<string, unknown>,
  controlPlaneUrl: string,
): Promise<AwbSessionCredentials> {
  const client = new AwbHttpClient(controlPlaneUrl, token ?? '');
  const raw = await client.requestJson(path, {
    method: 'POST',
    authenticated: Boolean(token),
    body,
  });
  const credentials = parseControlResponse(raw);
  return { ...credentials, controlPlaneUrl };
}

export async function loginAwb(
  operator: string,
  password: string,
  controlPlaneUrlRaw: string,
): Promise<AwbSessionCredentials> {
  const controlPlaneUrl = normalizeAwbControlPlaneUrl(controlPlaneUrlRaw);
  return controlRequest('/auth/login', null, { username: operator, password }, controlPlaneUrl);
}

let refreshFlight: { token: string; promise: Promise<AwbSessionCredentials> } | null = null;

/** 控制面换票 401 的码 → 给用户看的原因；`auth_invalid` 等其余码都是票过期。 */
export function signedOutReasonForCode(code: string | undefined): AwbSignedOutReason {
  if (code === 'auth_user_disabled') return 'account-unavailable';
  if (code === 'auth_session_revoked') return 'session-revoked';
  return 'expired';
}

export function captureAwbAccount(): () => AwbSessionCredentials {
  const credentials = readAwbSessionCredentials();
  if (!credentials) throw new AwbHttpError('AWB session not configured', 'not_configured');
  const owner = awbDataOwnerId(credentials);
  const scope = activeOwnerScopeKey();
  return () => {
    const current = readAwbSessionCredentials();
    if (!current || activeOwnerScopeKey() !== scope || awbDataOwnerId(current) !== owner) {
      throw new AwbHttpError('Kwork 账号已切换，请重试', 'account_changed');
    }
    return current;
  };
}

export async function refreshAwbSession(): Promise<AwbSessionCredentials> {
  const readCurrent = captureAwbAccount();
  const current = readCurrent();
  if (refreshFlight?.token === current.nodeAccessToken) return refreshFlight.promise;
  const controlPlaneUrl = resolveAwbControlPlaneUrl(current);
  const promise = (async () => {
    let refreshed: AwbSessionCredentials;
    try {
      refreshed = await controlRequest('/auth/node-token', current.nodeAccessToken, {}, controlPlaneUrl);
    } catch (error) {
      if (error instanceof AwbHttpError && error.status === 401) {
        readCurrent();
        const { expireAwbSession } = await import('./ipc.js');
        await expireAwbSession(signedOutReasonForCode(error.code), current.nodeAccessToken);
      }
      throw error;
    }
    if (readCurrent().nodeAccessToken !== current.nodeAccessToken || refreshed.user !== current.user) {
      throw new AwbHttpError('Kwork 账号已切换，请重试', 'account_changed');
    }
    saveAwbSessionCredentials(refreshed);
    return refreshed;
  })().finally(() => {
    if (refreshFlight?.promise === promise) refreshFlight = null;
  });
  refreshFlight = { token: current.nodeAccessToken, promise };
  return promise;
}

/** 通知控制面作废 `credentials` 这枚票；调用方可能已先清了本地凭证，所以票由调用方传入。 */
export async function logoutAwbSession(credentials: AwbSessionCredentials): Promise<void> {
  const client = new AwbHttpClient(
    resolveAwbControlPlaneUrl(credentials),
    credentials.nodeAccessToken,
  );
  await client.requestJson('/auth/logout', {
    method: 'POST',
    authenticated: true,
    body: {},
    timeoutMs: 5_000,
  });
}

/** 本人历史跨节点汇总；不使用员工工位票，也不接受查询其他账号的参数。 */
export async function getPersonalUsageHistory(days: number): Promise<unknown> {
  if (!Number.isInteger(days) || days < 1 || days > 280) {
    throw new AwbHttpError('days must be between 1 and 280', 'bad_params', 400);
  }
  return requestPersonalUsage('/me/usage-history', { days });
}

export async function getPersonalUsageTaskRanking(startDate: unknown, endDate: unknown): Promise<unknown> {
  return requestPersonalUsage('/me/usage-task-ranking', usageTaskRange(startDate, endDate));
}

export async function getPersonalUsageTaskTotals(sessionIds: string[], startDate: unknown, endDate: unknown) {
  return await requestPersonalUsage('/me/usage-task-totals', {
    ...usageTaskRange(startDate, endDate), session_ids: sessionIds,
  }, 20_000) as { totals: Record<string, number>; errors: unknown[] };
}

function usageTaskRange(startDate: unknown, endDate: unknown) {
  const day = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
  if (typeof startDate !== 'string' || !day.test(startDate) ||
      typeof endDate !== 'string' || !day.test(endDate)) {
    throw new AwbHttpError('start_date and end_date must be YYYY-MM-DD', 'bad_params', 400);
  }
  return { start_date: startDate, end_date: endDate };
}

async function requestPersonalUsage(path: string, body: Record<string, unknown>, timeoutMs = 120_000): Promise<unknown> {
  if (scopedEmployeeTicket()) throw new AwbHttpError('个人历史仅供登录用户本人查询', 'forbidden', 403);
  const client = createAccountClient((current) => resolveAwbControlPlaneUrl(current));
  const response = await client.requestJson<{ result: unknown }>(path, {
    method: 'POST', authenticated: true, body, timeoutMs,
  });
  if (!response.result) throw new AwbHttpError('empty usage history', 'empty_result');
  return response.result;
}

/** 组长报表只使用登录用户票，员工工位票不得借用组长身份。 */
export async function getNodeUsage(params: Record<string, unknown>): Promise<unknown> {
  if (scopedEmployeeTicket()) throw new AwbHttpError('节点用量仅供登录组长查询', 'forbidden', 403);
  const client = createAccountClient((current) => resolveAwbControlPlaneUrl(current));
  const access = params.view === 'access';
  const response = await client.requestJson<{ result: unknown }>(access ? '/me/node-usage/access' : '/me/node-usage', {
    method: access ? 'GET' : 'POST', authenticated: true,
    ...(access ? {} : { body: params }), timeoutMs: 120_000,
  });
  return response.result;
}

export function createAwbPersonalControlClient(): AwbHttpClient {
  if (scopedEmployeeTicket()) throw new AwbHttpError('个人自动化仅供登录用户本人使用', 'forbidden', 403);
  return createAccountClient((current) => resolveAwbControlPlaneUrl(current));
}

export function createAwbNodeClient(): AwbHttpClient {
  // 员工工位作用域里（ADR-0028）连员工归属节点、带那张工位票
  const scoped = scopedEmployeeTicket();
  if (scoped) return new AwbHttpClient(() => scoped.ticket().endpoint, () => scoped.ticket().refresh());
  return createAccountClient((current) => current.nodeUrl);
}

function createAccountClient(baseUrl: (current: AwbSessionCredentials) => string): AwbHttpClient {
  const readCurrent = captureAwbAccount();
  return new AwbHttpClient(() => {
    const current = readCurrent();
    return { baseUrl: baseUrl(current), accessToken: current.nodeAccessToken };
  }, () => {
    readCurrent();
    return refreshAwbSession();
  });
}

export const __testing = {
  resetRefreshFlight: () => {
    refreshFlight = null;
  },
};
