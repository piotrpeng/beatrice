import { afterEach, describe, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({
  request: vi.fn(),
  scoped: false,
  credentials: { nodeUrl: 'https://node.example', nodeAccessToken: 'old-token', controlPlaneUrl: 'https://cp.example' } as Record<string, string> | null,
  endpoint: null as (() => { baseUrl: string; accessToken: string }) | null,
}));
vi.mock('../store.js', () => ({
  readAwbSessionCredentials: () => state.credentials,
  awbDataOwnerId: (credentials: Record<string, string>) => credentials.controlPlaneUrl,
  readAwbState: () => ({}),
  resolveAwbControlPlaneUrl: (credentials: Record<string, string>) => credentials.controlPlaneUrl,
  saveAwbSessionCredentials: vi.fn(),
}));
vi.mock('../../appSessionState.js', () => ({ activeOwnerScopeKey: () => 'test-owner' }));
vi.mock('../nodeScope.js', () => ({ scopedEmployeeTicket: () => state.scoped ? {} : null }));
vi.mock('../httpClient.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../httpClient.js')>(),
  AwbHttpClient: class {
    constructor(endpoint: typeof state.endpoint) { state.endpoint = endpoint; }
    requestJson = state.request;
  },
}));
import { getPersonalUsageHistory, getPersonalUsageTaskRanking, getPersonalUsageTaskTotals, getNodeUsage } from '../controlPlane';
afterEach(() => { state.request.mockReset(); state.scoped = false; });

describe('personal usage control-plane client', () => {
  it('calls the personal endpoint with only a time range and reads the latest login token', async () => {
    state.request.mockResolvedValue({ result: { errors: [] } });
    expect(await getPersonalUsageHistory(280)).toEqual({ errors: [] });
    expect(state.request).toHaveBeenCalledWith('/me/usage-history', {
      method: 'POST', authenticated: true, body: { days: 280 }, timeoutMs: 120_000,
    });
    expect(state.endpoint!()).toEqual({ baseUrl: 'https://cp.example', accessToken: 'old-token' });
    state.credentials!.nodeAccessToken = 'fresh-token';
    expect(state.endpoint!().accessToken).toBe('fresh-token');
    state.credentials!.nodeAccessToken = 'old-token';
  });

  it('queries ranked tasks for an inclusive date range', async () => {
    state.request.mockResolvedValue({ result: { tasks: [], errors: [] } });
    expect(await getPersonalUsageTaskRanking('2026-11-01', '2026-11-17')).toEqual({ tasks: [], errors: [] });
    expect(state.request).toHaveBeenCalledWith('/me/usage-task-ranking', {
      method: 'POST', authenticated: true,
      body: { start_date: '2026-11-01', end_date: '2026-11-17' }, timeoutMs: 120_000,
    });
  });

  it('queries a single task on the control plane without requesting ranking metadata', async () => {
    state.request.mockResolvedValue({ result: { totals: { sess_shared: 953_700_000 }, errors: [] } });
    await expect(getPersonalUsageTaskTotals(['sess_shared'], '2026-11-01', '2026-11-17')).resolves.toEqual({
      totals: { sess_shared: 953_700_000 }, errors: [],
    });
    expect(state.request).toHaveBeenCalledWith('/me/usage-task-totals', {
      method: 'POST', authenticated: true,
      body: { session_ids: ['sess_shared'], start_date: '2026-11-01', end_date: '2026-11-17' },
      timeoutMs: 20_000,
    });
  });

  it('rejects employee scope instead of querying the desktop owner on its behalf', async () => {
    state.scoped = true;
    await expect(getPersonalUsageHistory(30)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(getPersonalUsageTaskTotals(['sess_shared'], '2026-11-01', '2026-11-17')).rejects.toMatchObject({ code: 'forbidden' });
    await expect(getPersonalUsageTaskRanking('2026-11-01', '2026-11-17')).rejects.toMatchObject({ code: 'forbidden' });
    expect(state.request).not.toHaveBeenCalled();
  });

  it.each([0, 281, NaN, 1.5])('rejects invalid days %s', async (days) => {
    await expect(getPersonalUsageHistory(days)).rejects.toMatchObject({ code: 'bad_params' });
    expect(state.request).not.toHaveBeenCalled();
  });
});


describe('node leader control-plane client', () => {
  it('discovers access on the control plane and sends dates without a node override', async () => {
    state.request.mockResolvedValue({ result: { allowed: true } });
    expect(await getNodeUsage({ view: 'access' })).toEqual({ allowed: true });
    expect(state.request).toHaveBeenCalledWith('/me/node-usage/access', expect.objectContaining({ method: 'GET', authenticated: true }));
    await getNodeUsage({ view: 'quota' });
    expect(state.request).toHaveBeenLastCalledWith('/me/node-usage', expect.objectContaining({ method: 'POST', body: { view: 'quota' } }));
  });
  it('never lends a leader login to an employee scope', async () => {
    state.scoped = true;
    await expect(getNodeUsage({ view: 'quota' })).rejects.toMatchObject({ code: 'forbidden' });
    expect(state.request).not.toHaveBeenCalled();
  });
});
