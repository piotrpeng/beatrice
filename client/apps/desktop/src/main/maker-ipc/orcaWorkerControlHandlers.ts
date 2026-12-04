// Modified by the Kwork project.
import { throwIpcError } from '../utils/ipcValidate.js';
import { MAKER_INVOKE } from './channels.js';
import type { IpcHandlerRegistry } from './ipcHandlerRegistry.js';
import { throwOrcaServiceFailure } from './orcaServiceFailure.js';
import type {
  ListWorkerQueuedMessagesResult,
  WorkerQueuedMessageControlResult,
  MoveWorkerQueuedMessageResult,
  SteerWorkerQueuedMessageResult,
} from './orcaTeamService.js';

type OrcaWorkerControlResult =
  | { ok: true; workerId?: string }
  | { ok: false; errorCode: string; message: string };
type IdleWorkerExpectedStatus = 'done';

export interface OrcaWorkerControlHandlerDeps {
  idleWorker(params: { callerLeadSessionId: string; workerId: string; expectedStatus?: IdleWorkerExpectedStatus }): Promise<OrcaWorkerControlResult>;
  archiveWorker(params: { callerLeadSessionId: string; workerId: string }): Promise<OrcaWorkerControlResult>;
  listWorkerQueuedMessages(params: { callerLeadSessionId: string; workerRef?: string }): Promise<ListWorkerQueuedMessagesResult>;
  updateWorkerQueuedMessage(params: { callerLeadSessionId: string; workerRef: string; queuedMessageId: string; message: string }): Promise<WorkerQueuedMessageControlResult>;
  cancelWorkerQueuedMessage(params: { callerLeadSessionId: string; workerRef: string; queuedMessageId: string }): Promise<WorkerQueuedMessageControlResult>;
  steerWorkerQueuedMessage(params: { callerLeadSessionId: string; workerRef?: string; queuedMessageId: string }): Promise<SteerWorkerQueuedMessageResult>;
  moveWorkerQueuedMessage(params: { callerLeadSessionId: string; workerRef?: string; queuedMessageId: string; position: number }): Promise<MoveWorkerQueuedMessageResult>;
  assertTrustedSender?(event: unknown): void;
  logInfo(message: string, fields?: Record<string, unknown>): void;
}

/** WORKER_IDLE / WORKER_ARCHIVE 只做 IPC 参数校验和错误码翻译，业务归属检查留在 OrcaTeamService。 */
export function registerOrcaWorkerControlHandlers(
  rawRegistry: IpcHandlerRegistry,
  deps: OrcaWorkerControlHandlerDeps,
): void {
  const registry = {
    handle(channel: string, handler: Parameters<IpcHandlerRegistry['handle']>[1]) {
      rawRegistry.handle(channel, (event, ...args) => {
        deps.assertTrustedSender?.(event);
        return handler(event, ...args);
      });
    },
  };
  const handleIdle = async (body: unknown, forcedExpectedStatus?: IdleWorkerExpectedStatus) => {
    const b = readWorkerControlPayload(body);

    let result: Awaited<ReturnType<OrcaWorkerControlHandlerDeps['idleWorker']>>;
    try {
      result = await deps.idleWorker({
        callerLeadSessionId: b.leadSessionId,
        workerId: b.workerId,
        ...(forcedExpectedStatus ? { expectedStatus: forcedExpectedStatus } : b.expectedStatus ? { expectedStatus: b.expectedStatus } : {}),
      });
    } catch (err) {
      throwIpcError('INTERNAL', err instanceof Error ? err.message : String(err));
    }
    if (!result.ok) throwOrcaServiceFailure(result);
    deps.logInfo('idleWorker done', { workerId: b.workerId });
    return result;
  };

  registry.handle(MAKER_INVOKE.WORKER_IDLE, async (_e, body: unknown) => handleIdle(body));
  // This separate channel is the compatibility gate for automatic done acks:
  // pre-feature remote peers reject it instead of silently taking the old idle path.
  registry.handle(MAKER_INVOKE.WORKER_ACKNOWLEDGE_DONE, async (_e, body: unknown) =>
    handleIdle(body, 'done'));

  const readQueuePayload = (body: unknown) => {
    const b = body as Record<string, unknown> | null | undefined;
    if (!b || typeof b.leadSessionId !== 'string') throwIpcError('INVALID_PARAMS', 'leadSessionId required');
    if (b.workerRef !== undefined && typeof b.workerRef !== 'string') throwIpcError('INVALID_PARAMS', 'workerRef must be string');
    if (typeof b.queuedMessageId !== 'string' && b.queuedMessageId !== undefined) throwIpcError('INVALID_PARAMS', 'queuedMessageId required');
    return b as { leadSessionId: string; workerRef?: string; queuedMessageId?: string; message?: string; position?: number };
  };
  registry.handle(MAKER_INVOKE.WORKER_QUEUE_LIST, async (_e, body: unknown) => {
    const b = readQueuePayload(body);
    return deps.listWorkerQueuedMessages({ callerLeadSessionId: b.leadSessionId, ...(b.workerRef ? { workerRef: b.workerRef } : {}) });
  });
  registry.handle(MAKER_INVOKE.WORKER_QUEUE_UPDATE, async (_e, body: unknown) => {
    const b = readQueuePayload(body);
    if (!b.workerRef || !b.queuedMessageId || typeof b.message !== 'string') throwIpcError('INVALID_PARAMS', 'workerRef, queuedMessageId and message required');
    return deps.updateWorkerQueuedMessage({ callerLeadSessionId: b.leadSessionId, workerRef: b.workerRef, queuedMessageId: b.queuedMessageId, message: b.message });
  });
  registry.handle(MAKER_INVOKE.WORKER_QUEUE_CANCEL, async (_e, body: unknown) => {
    const b = readQueuePayload(body);
    if (!b.workerRef || !b.queuedMessageId) throwIpcError('INVALID_PARAMS', 'workerRef and queuedMessageId required');
    return deps.cancelWorkerQueuedMessage({ callerLeadSessionId: b.leadSessionId, workerRef: b.workerRef, queuedMessageId: b.queuedMessageId });
  });
  registry.handle(MAKER_INVOKE.WORKER_QUEUE_STEER, async (_e, body: unknown) => {
    const b = readQueuePayload(body);
    if (!b.queuedMessageId) throwIpcError('INVALID_PARAMS', 'queuedMessageId required');
    return deps.steerWorkerQueuedMessage({ callerLeadSessionId: b.leadSessionId, ...(b.workerRef ? { workerRef: b.workerRef } : {}), queuedMessageId: b.queuedMessageId });
  });
  registry.handle(MAKER_INVOKE.WORKER_QUEUE_MOVE, async (_e, body: unknown) => {
    const b = readQueuePayload(body);
    if (!b.queuedMessageId || typeof b.position !== 'number' || !Number.isInteger(b.position)) throwIpcError('INVALID_PARAMS', 'queuedMessageId and integer position required');
    return deps.moveWorkerQueuedMessage({ callerLeadSessionId: b.leadSessionId, ...(b.workerRef ? { workerRef: b.workerRef } : {}), queuedMessageId: b.queuedMessageId, position: b.position });
  });

  registry.handle(MAKER_INVOKE.WORKER_ARCHIVE, async (_e, body: unknown) => {
    const b = readWorkerControlPayload(body);

    let result: Awaited<ReturnType<OrcaWorkerControlHandlerDeps['archiveWorker']>>;
    try {
      result = await deps.archiveWorker({
        callerLeadSessionId: b.leadSessionId,
        workerId: b.workerId,
      });
    } catch (err) {
      throwIpcError('INTERNAL', err instanceof Error ? err.message : String(err));
    }
    if (!result.ok) throwOrcaServiceFailure(result);
    deps.logInfo('archiveWorker done', { workerId: b.workerId });
    return result;
  });
}

function readWorkerControlPayload(body: unknown): {
  leadSessionId: string;
  workerId: string;
  expectedStatus?: IdleWorkerExpectedStatus;
} {
  const b = body as Record<string, unknown> | null | undefined;
  if (!b || typeof b.workerId !== 'string') throwIpcError('INVALID_PARAMS', 'workerId required');
  if (typeof b.leadSessionId !== 'string') throwIpcError('INVALID_PARAMS', 'leadSessionId required');
  if (b.expectedStatus !== undefined && b.expectedStatus !== 'done') {
    throwIpcError('INVALID_PARAMS', 'expectedStatus must be done');
  }
  return {
    leadSessionId: b.leadSessionId,
    workerId: b.workerId,
    ...(b.expectedStatus === 'done' ? { expectedStatus: 'done' } : {}),
  };
}
