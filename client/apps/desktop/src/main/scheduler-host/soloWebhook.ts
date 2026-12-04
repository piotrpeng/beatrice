import { createHash, randomUUID } from 'node:crypto';
import { app } from 'electron';
import type { Logger, Schedule, Scheduler } from '@cindy/maker-scheduler';
import { captureAwbAccount, createAwbPersonalControlClient } from '../awb/controlPlane.js';
import { scopedEmployeeTicket } from '../awb/nodeScope.js';
import { AwbHttpError } from '../awb/httpClient.js';
import { readAwbSessionCredentials, resolveAwbControlPlaneUrl } from '../awb/store.js';
import { isAwbProductModeEnabled } from '../../shared/awbProductMode.js';
import type { SoloWebhookConnection, SoloWebhookStatus } from '../../shared/soloWebhook.js';

const POLL_INTERVAL_MS = 15_000;
const TIMEOUT_MS = 5000;

export function canConfigureSoloWebhook(): boolean {
  return isAwbProductModeEnabled() && !scopedEmployeeTicket() && readAwbSessionCredentials() !== null;
}

/** Poll, connect, and disconnect share the desktop's snapshot ordering. */
let connectionTail: Promise<unknown> = Promise.resolve();
function withConnectionOrder<T>(fn: () => Promise<T>): Promise<T> {
  const operation = connectionTail.then(fn, fn);
  connectionTail = operation.catch(() => {});
  return operation;
}

function captureConnection() {
  const readAccount = captureAwbAccount();
  const baseUrl = resolveAwbControlPlaneUrl(readAccount());
  const deviceId = import('../authManager.js').then(({ getDeviceId }) =>
    createHash('sha256').update(getDeviceId()).update('\0').update(app.getPath('userData')).digest('hex'));
  void deviceId.catch(() => {});
  const client = createAwbPersonalControlClient();
  const call = async <T>(path: string, method: string, body?: Record<string, unknown>): Promise<T> => {
    readAccount();
    const response = await client.requestJson<{ result: T }>(`/me/solo-webhooks/${await deviceId}${path}`, {
      method, body, authenticated: true, timeoutMs: TIMEOUT_MS,
    });
    readAccount();
    return response.result;
  };
  return { baseUrl, call, readAccount };
}

function descriptor(schedule: Schedule) {
  if (!schedule.webhookTrigger || !schedule.manual || schedule.source === 'project') return null;
  return {
    id: schedule.id,
    connection_id: schedule.webhookTrigger.connectionId,
    revision: schedule.webhookTrigger.revision,
    source: schedule.webhookTrigger.source,
    events: schedule.webhookTrigger.events,
    enabled: schedule.status === 'active' && (schedule.expireAt == null || schedule.expireAt > Date.now()),
  };
}

type StatusReply = Omit<SoloWebhookStatus, 'url'> & { path: string; connection_id: string };
const schedulePath = (id: string) => `/schedules/${encodeURIComponent(id)}`;

export async function readSoloWebhookStatus(schedule: Schedule): Promise<SoloWebhookStatus | null> {
  const config = descriptor(schedule);
  if (!config || !canConfigureSoloWebhook()) return null;
  const { baseUrl, call } = captureConnection();
  const status = await call<StatusReply | null>(schedulePath(schedule.id), 'GET');
  if (!status || status.connection_id !== config.connection_id) return null;
  const { path, connection_id: _connectionId, ...info } = status;
  return { ...info, url: `${baseUrl}${path}` };
}

export function connectSoloWebhook(scheduler: Scheduler, id: string, rotate: boolean): Promise<SoloWebhookConnection> {
  const { baseUrl, call, readAccount } = captureConnection();
  return withConnectionOrder(async () => {
    readAccount();
    const schedule = await scheduler.get(id);
    const config = schedule && descriptor(schedule);
    if (!config) throw new Error('invalid webhookTrigger: 请先保存 Webhook 自动化');
    const { path, connection_id: _connectionId, ...status } = await call<StatusReply & { secret: string }>('/connect', 'POST', {
      ...config, rotate,
    });
    return { ...status, url: `${baseUrl}${path}` };
  });
}

export function disconnectSoloWebhook(id: string): Promise<void> {
  const { call } = captureConnection();
  return withConnectionOrder(async () => {
    await call(schedulePath(id), 'DELETE');
  });
}

interface OfferedRun {
  schedule_id: string;
  connection_id: string;
  revision: number;
}
interface ClaimedRun extends OfferedRun {
  run_id: string;
}

export function startSoloWebhookWorker(scheduler: Scheduler, logger: Logger): () => void {
  if (!canConfigureSoloWebhook()) return () => {};
  const { call, readAccount } = captureConnection();
  const dispatching = new Set<string>();
  const pendingFinish = new Map<string, { run: ClaimedRun; state: string }>();
  let stopped = false;
  let polling = false;
  let shouldSyncEmpty = true;
  let reportedError = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function report(error: unknown): void {
    if (!stopped && !reportedError) {
      reportedError = true;
      logger.warn?.('[solo-webhook] 通信失败，将重试', error instanceof Error ? error.message : String(error));
    }
  }

  async function finish(run: ClaimedRun, state: string): Promise<void> {
    if (stopped) return;
    pendingFinish.set(run.run_id, { run, state });
    try {
      await call(`${schedulePath(run.schedule_id)}/finish`, 'POST', {
        run_id: run.run_id, connection_id: run.connection_id, revision: run.revision, state,
      });
      pendingFinish.delete(run.run_id);
    } catch (error) {
      report(error);
    }
  }

  async function dispatch(offer: OfferedRun): Promise<void> {
    const run = { ...offer, run_id: randomUUID() };
    dispatching.add(run.run_id);
    let claimRequested = false;
    let granted = false;
    try {
      const result = await scheduler.runWebhook(run.schedule_id, run.run_id, {
        connectionId: run.connection_id, revision: run.revision,
      }, async () => {
        if (stopped) return false;
        claimRequested = true;
        const sendClaim = () => call<{ claimed: boolean }>(`${schedulePath(run.schedule_id)}/claim`, 'POST', {
          run_id: run.run_id, connection_id: run.connection_id, revision: run.revision,
        });
        const claim = await sendClaim().catch(error => {
          if (stopped || (error instanceof AwbHttpError && error.status != null && error.status < 500)) throw error;
          return sendClaim();
        });
        granted = claim.claimed;
        return !stopped && granted;
      });
      if (result && result !== 'running') await finish(run, result);
    } catch (error) {
      report(error);
      if (claimRequested && !granted) await finish(run, 'deferred');
    } finally {
      dispatching.delete(run.run_id);
    }
  }

  async function poll(): Promise<void> {
    if (polling || stopped) return;
    polling = true;
    try {
      const response = await withConnectionOrder(async () => {
        if (stopped) return null;
        readAccount();
        const schedules = (await scheduler.list()).map(descriptor).filter(s => s !== null);
        if (stopped || (schedules.length === 0 && !shouldSyncEmpty)) return null;
        const reply = await call<{ ready: OfferedRun[]; running: ClaimedRun[] }>('/poll', 'POST', { schedules });
        shouldSyncEmpty = schedules.length > 0;
        return reply;
      });
      if (!response || stopped) return;
      reportedError = false;
      const retried = new Set(pendingFinish.keys());
      for (const { run, state } of pendingFinish.values()) await finish(run, state);
      for (const run of response.running) {
        if (dispatching.has(run.run_id) || retried.has(run.run_id)) continue;
        readAccount();
        const entry = (await scheduler.listRuns(run.schedule_id, 100)).find(item => item.id === run.run_id);
        const state = entry?.status;
        if (state !== 'running') await finish(run, state ?? 'interrupted');
      }
      for (const offer of response.ready) {
        if (stopped) break;
        readAccount();
        void dispatch(offer);
      }
    } catch (error) {
      report(error);
    } finally {
      polling = false;
      if (!stopped) timer = setTimeout(() => void poll(), POLL_INTERVAL_MS);
    }
  }

  const handleChanged = () => {
    if (polling || stopped) return;
    clearTimeout(timer);
    timer = setTimeout(() => void poll(), 500);
  };
  scheduler.on('changed', handleChanged);
  void poll();
  return () => {
    stopped = true;
    clearTimeout(timer);
    scheduler.off('changed', handleChanged);
  };
}
