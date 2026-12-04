// Modified by the Kwork project.
import type { OrcaWorkerCreateRequest } from './orcaWorkerDefaults.js';
import type { AgentKind } from '@cindy/maker-core';

import { createHostSendFailure } from '../maker-host/send-outcome.js';
import type { DispatchWorkerTaskResult, OrcaWorkerEffort } from './orcaTeamService.js';
import { normalizeOrcaWorkerLabel } from './orcaWorkerCreationService.js';
import type {
  OrcaTeamSnapshot,
  OrcaWorkerCreateInTeamParams,
  OrcaWorkerCreateParams,
  OrcaWorkerCreationResult,
} from './orcaWorkerCreationService.js';
import {
  resolveOrcaWorkerPermissionMode,
  type OrcaWorkerPermissionMode,
} from '../../shared/orca-worker-permission-mode.js';

export const ORCA_WORKER_READY_MESSAGE = '[系统] Orca Worker 已就绪，等待 Lead 分配任务。';

/** 开启协同时的一次性入参；负责把 UI/MCP 的 worker 偏好归一到 worker 创建内核。 */
export interface OrcaEnableTeamParams {
  leadSessionId: string;
  workerAgent: AgentKind;
  role?: string;
  label?: string;
  model?: string;
  effort?: OrcaWorkerEffort;
  fast?: boolean;
  /** 显式选定的模型来源;语义见 OrcaWorkerCreateParams.providerId。 */
  providerId?: string | null;
  delegateTask?: string;
  /** 本次首个 Worker 权限；缺省读取 Worker 创建偏好。显式值同时更新后续默认。 */
  workerPermissionMode?: OrcaWorkerPermissionMode;
}

/** MCP start_team 只建立 lead team，不创建 worker；worker 后续由 create_worker 添加。 */
export interface OrcaStartTeamParams {
  leadSessionId: string;
  /** Worker 创建默认权限；缺省沿用当前偏好，显式值会更新偏好。 */
  workerPermissionMode?: OrcaWorkerPermissionMode;
}

/** lifecycle 内部统一使用 INTERNAL 承载依赖异常，adapter 再决定 IPC/MCP 如何翻译。 */
type OrcaInternalFailure = {
  ok: false;
  errorCode: 'INTERNAL';
  message: string;
};

/** start_team 的领域结果；reused 表示复用已有 active team，并已刷新 lead 运行态。 */
export type OrcaStartTeamResult =
  | {
      ok: true;
      teamId: string;
      workerPermissionMode: OrcaWorkerPermissionMode;
      reused?: boolean;
    }
  | OrcaInternalFailure;

/** enable_collab_mode 的领域结果，保留初始任务派发 outcome 供 IPC/MCP 区分 created-but-not-dispatched。 */
export type OrcaEnableTeamResult =
  | {
      ok: true;
      teamId: string;
      workerSessionId: string;
      workerId: string;
      dispatched: boolean;
      workerPermissionMode: OrcaWorkerPermissionMode;
      dispatchOutcome?: DispatchWorkerTaskResult['dispatchOutcome'];
    }
  | Extract<OrcaWorkerCreationResult, { ok: false }>
  | {
      ok: false;
      errorCode: 'ALREADY_EXISTS' | 'INTERNAL' | 'INVALID_PARAMS';
      message: string;
    };

/** lifecycle service 的 I/O 边界；register.ts 只负责注入 DB、Maker session 与广播能力。 */
export interface OrcaLifecycleDeps {
  getActiveTeamByLead(leadSessionId: string): Promise<OrcaTeamSnapshot | null>;
  createActiveTeam(leadSessionId: string): Promise<OrcaTeamSnapshot>;
  getWorkerPermissionMode(): OrcaWorkerPermissionMode;
  setWorkerPermissionMode(workerPermissionMode: OrcaWorkerPermissionMode): void;
  createWorkerInTeam(params: Omit<OrcaWorkerCreateInTeamParams, 'agent'> & OrcaWorkerCreateRequest, assertCurrent?: () => Promise<void>): Promise<OrcaWorkerCreationResult>;
  dispatchWorkerTask(params: {
    targetSessionId: string;
    message: string;
    imagePaths?: string[];
    dispatchMeta: {
      source: string;
      context: string;
    };
  }, assertCurrent?: () => Promise<void>): Promise<DispatchWorkerTaskResult>;
  markTeamEnded(teamId: string, status: 'completed' | 'cancelled' | 'failed'): Promise<void>;
  promoteLeadSideChat?(sessionId: string): Promise<void>;
  setSessionOrcaRole(sessionId: string, role: 'lead' | null): Promise<void>;
  clearKnownNonOrcaSession(sessionId: string): void;
  setLeadVendorOptions(params: {
    leadSessionId: string;
    teamId: string;
    workerId?: string;
    workerSessionId?: string;
  }): Promise<void>;
  clearLeadVendorOptions(leadSessionId: string): Promise<void>;
  sendWorkerReadyPlaceholder(params: {
    workerSessionId: string;
    agentKind: AgentKind;
    entrypoint: 'create_worker' | 'enable_collab_mode';
    context: string;
  }, assertCurrent?: () => Promise<void>): Promise<void>;
  rollbackCreatedWorker(params: { workerId: string; workerSessionId: string }): Promise<void>;
  broadcastSessionCreated(sessionId: string): void;
  broadcastOrcaWorkerChanged(leadSessionId: string): void;
}

/** 协同生命周期入口，集中处理 start_team、enable_collab_mode 和 create_worker 的补偿顺序。 */
export interface OrcaLifecycleService {
  startTeam(params: OrcaStartTeamParams, assertCurrent?: () => Promise<void>): Promise<OrcaStartTeamResult>;
  createWorker(params: OrcaWorkerCreateRequest, assertCurrent?: () => Promise<void>): Promise<OrcaWorkerCreationResult>;
  enableTeam(params: OrcaEnableTeamParams, assertCurrent?: () => Promise<void>): Promise<OrcaEnableTeamResult>;
}

function internalFailure(err: unknown): OrcaInternalFailure {
  return {
    ok: false,
    errorCode: 'INTERNAL',
    message: err instanceof Error ? err.message : String(err),
  };
}

function normalizeEnableParams(params: OrcaEnableTeamParams): OrcaWorkerCreateParams {
  const delegateTask = params.delegateTask?.trim() || undefined;
  const role = params.role?.trim() || 'developer';
  const explicitLabel = params.label !== undefined ? params.label.trim() : undefined;
  return {
    leadSessionId: params.leadSessionId,
    role,
    label: explicitLabel ?? createDefaultWorkerLabel(role),
    agent: params.workerAgent,
    model: params.model?.trim() || undefined,
    effort: params.effort,
    fast: params.fast,
    providerId: params.providerId,
    initialTask: delegateTask,
  };
}

function createDefaultWorkerLabel(role: string): string {
  return role
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24) || 'worker';
}

function validateEnableParams(normalized: OrcaWorkerCreateParams): Extract<OrcaEnableTeamResult, { ok: false }> | null {
  if (normalized.role.length < 1 || normalized.role.length > 32) {
    return { ok: false, errorCode: 'INVALID_PARAMS', message: 'role must be 1-32 chars' };
  }
  const label = normalizeOrcaWorkerLabel(normalized.label);
  if (!label.ok) {
    return { ok: false, errorCode: 'INVALID_PARAMS', message: label.message };
  }
  return null;
}

function hasNonEmptyInitialTask(value: string | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function createOrcaLifecycleService(deps: OrcaLifecycleDeps): OrcaLifecycleService {
  const dispatchSource = 'maker-ipc/collab';

  function workerPermissionModeForCreate(
    explicitMode: OrcaWorkerPermissionMode | undefined,
  ): OrcaWorkerPermissionMode {
    if (explicitMode === undefined) return deps.getWorkerPermissionMode();
    const resolved = resolveOrcaWorkerPermissionMode(explicitMode);
    deps.setWorkerPermissionMode(resolved);
    return resolved;
  }

  async function dispatchInitialTask(params: {
    workerSessionId: string;
    message: string | undefined;
    imagePaths?: string[];
    context: string;
  }, assertCurrent?: () => Promise<void>): Promise<DispatchWorkerTaskResult | undefined> {
    if (!params.message) return undefined;
    await assertCurrent?.();
    try {
      const request = {
        targetSessionId: params.workerSessionId,
        message: params.message,
        ...(params.imagePaths ? { imagePaths: params.imagePaths } : {}),
        dispatchMeta: {
          source: dispatchSource,
          context: params.context,
        },
      };
      return await (assertCurrent ? deps.dispatchWorkerTask(request, assertCurrent) : deps.dispatchWorkerTask(request));
    } catch {
      await assertCurrent?.();
      return {
        dispatched: false,
        dispatchOutcome: {
          ...createHostSendFailure(
            'SEND_FAILED',
            `Collab delegate send failed before vendor dispatch: ${params.context}`,
          ),
          source: dispatchSource,
          context: params.context,
        },
      };
    }
  }

  async function createWorker(params: OrcaWorkerCreateRequest, assertCurrent?: () => Promise<void>): Promise<OrcaWorkerCreationResult> {
    let created: Extract<OrcaWorkerCreationResult, { ok: true }> | undefined;
    try {
      await assertCurrent?.();
      const team = await deps.getActiveTeamByLead(params.leadSessionId);
      await assertCurrent?.();
      if (!team) return { ok: false, errorCode: 'NOT_FOUND', message: 'no active team for this lead' };
      const initialTask = hasNonEmptyInitialTask(params.initialTask) ? params.initialTask : undefined;
      // 图片只能随首条任务发送;没有任务时显式报错,不静默丢图。
      if (params.initialTaskImages?.length && !initialTask) {
        return { ok: false, errorCode: 'INVALID_PARAMS', message: 'initial task images require a non-empty initial_task' };
      }
      const request = { ...params, teamId: team.id, workerPermissionMode: workerPermissionModeForCreate(params.workerPermissionMode) };
      const result = await (assertCurrent ? deps.createWorkerInTeam(request, assertCurrent) : deps.createWorkerInTeam(request));
      if (!result.ok) return result;
      created = result;
      await assertCurrent?.();
      const dispatchResult = initialTask
        ? await dispatchInitialTask({ workerSessionId: created.workerSessionId, message: initialTask,
            ...(params.initialTaskImages?.length ? { imagePaths: params.initialTaskImages } : {}),
            context: `create_worker/${created.workerSessionId}/initial_task` }, assertCurrent)
        : undefined;
      if (!initialTask) {
        const ready = { workerSessionId: created.workerSessionId, agentKind: created.resolved.agent,
          entrypoint: 'create_worker' as const, context: `create_worker/${created.workerSessionId}/worker-ready-placeholder` };
        await (assertCurrent ? deps.sendWorkerReadyPlaceholder(ready, assertCurrent) : deps.sendWorkerReadyPlaceholder(ready));
      }
      await assertCurrent?.();
      await deps.promoteLeadSideChat?.(params.leadSessionId);
      deps.broadcastSessionCreated(created.workerSessionId);
      deps.broadcastOrcaWorkerChanged(params.leadSessionId);
      return {
        ...created,
        ...(initialTask ? { dispatched: dispatchResult?.dispatched ?? false } : {}),
        ...(dispatchResult ? { dispatchOutcome: dispatchResult.dispatchOutcome } : {}),
        ...(dispatchResult?.queued === true ? { queuedMessageId: dispatchResult.queuedMessageId } : {}),
      };
    } catch (error) {
      if (created) await deps.rollbackCreatedWorker({ workerId: created.workerId, workerSessionId: created.workerSessionId }).catch(() => undefined);
      return internalFailure(error);
    }
  }

  async function failCreatedTeam(params: {
    teamId: string;
    leadSessionId: string;
    workerId?: string;
    workerSessionId?: string;
    clearLeadVendorOptions?: boolean;
    err?: unknown;
    failure?: Extract<OrcaEnableTeamResult, { ok: false }>;
  }): Promise<Extract<OrcaEnableTeamResult, { ok: false }>> {
    if (params.workerId && params.workerSessionId) {
      await deps.rollbackCreatedWorker({
        workerId: params.workerId,
        workerSessionId: params.workerSessionId,
      }).catch(() => undefined);
    }
    await deps.markTeamEnded(params.teamId, 'failed').catch(() => undefined);
    await deps.setSessionOrcaRole(params.leadSessionId, null).catch(() => undefined);
    if (params.clearLeadVendorOptions) {
      await deps.clearLeadVendorOptions(params.leadSessionId).catch(() => undefined);
    }
    return params.failure ?? internalFailure(params.err);
  }

  async function failCreatedTeamOnly(params: {
    teamId: string;
    leadSessionId: string;
    err: unknown;
  }): Promise<Extract<OrcaStartTeamResult, { ok: false }>> {
    await deps.markTeamEnded(params.teamId, 'failed').catch(() => undefined);
    await deps.setSessionOrcaRole(params.leadSessionId, null).catch(() => undefined);
    return internalFailure(params.err);
  }

  async function activateLeadTeam(params: {
    leadSessionId: string;
    teamId: string;
  }, assertCurrent?: () => Promise<void>): Promise<void> {
    await assertCurrent?.();
    await deps.setSessionOrcaRole(params.leadSessionId, 'lead');
    await assertCurrent?.();
    deps.clearKnownNonOrcaSession(params.leadSessionId);
    await deps.setLeadVendorOptions({
      leadSessionId: params.leadSessionId,
      teamId: params.teamId,
    });
    await assertCurrent?.();
  }

  async function startTeam(params: OrcaStartTeamParams, assertCurrent?: () => Promise<void>): Promise<OrcaStartTeamResult> {
    let createdTeam: OrcaTeamSnapshot | undefined;
    try {
      await assertCurrent?.();
      const existing = await deps.getActiveTeamByLead(params.leadSessionId);
      await assertCurrent?.();
      const workerPermissionMode = workerPermissionModeForCreate(params.workerPermissionMode);
      if (existing) {
        await activateLeadTeam({ leadSessionId: params.leadSessionId, teamId: existing.id }, assertCurrent);
        await deps.promoteLeadSideChat?.(params.leadSessionId);
        return { ok: true, teamId: existing.id, workerPermissionMode, reused: true };
      }
      createdTeam = await deps.createActiveTeam(params.leadSessionId);
      await activateLeadTeam({ leadSessionId: params.leadSessionId, teamId: createdTeam.id }, assertCurrent);
      await deps.promoteLeadSideChat?.(params.leadSessionId);
      return { ok: true, teamId: createdTeam.id, workerPermissionMode };
    } catch (err) {
      return createdTeam
        ? failCreatedTeamOnly({ teamId: createdTeam.id, leadSessionId: params.leadSessionId, err })
        : internalFailure(err);
    }
  }

  async function enableTeam(params: OrcaEnableTeamParams, assertCurrent?: () => Promise<void>): Promise<OrcaEnableTeamResult> {
    let team: OrcaTeamSnapshot | undefined;
    let created: Extract<OrcaWorkerCreationResult, { ok: true }> | undefined;
    let leadVendorOptionsSet = false;
    try {
      await assertCurrent?.();
      const normalized = normalizeEnableParams(params);
      const validationFailure = validateEnableParams(normalized);
      if (validationFailure) return validationFailure;
      const existing = await deps.getActiveTeamByLead(params.leadSessionId);
      await assertCurrent?.();
      if (existing) return { ok: false, errorCode: 'ALREADY_EXISTS', message: `lead session already has active orca team ${existing.id}` };
      const workerPermissionMode = workerPermissionModeForCreate(params.workerPermissionMode);
      team = await deps.createActiveTeam(params.leadSessionId);
      await assertCurrent?.();
      const request = { ...normalized, teamId: team.id, workerPermissionMode };
      const result = await (assertCurrent ? deps.createWorkerInTeam(request, assertCurrent) : deps.createWorkerInTeam(request));
      if (!result.ok) return failCreatedTeam({ teamId: team.id, leadSessionId: params.leadSessionId, failure: result });
      created = result;
      await assertCurrent?.();
      await deps.setSessionOrcaRole(params.leadSessionId, 'lead');
      await assertCurrent?.();
      deps.clearKnownNonOrcaSession(params.leadSessionId);
      await deps.setLeadVendorOptions({ leadSessionId: params.leadSessionId, teamId: team.id,
        workerId: created.workerId, workerSessionId: created.workerSessionId });
      leadVendorOptionsSet = true;
      await assertCurrent?.();
      const dispatchResult = normalized.initialTask
        ? await dispatchInitialTask({ workerSessionId: created.workerSessionId, message: normalized.initialTask,
            context: `enable_collab_mode/${created.workerSessionId}/delegate_task` }, assertCurrent)
        : undefined;
      if (!normalized.initialTask) {
        const ready = { workerSessionId: created.workerSessionId, agentKind: created.resolved.agent,
          entrypoint: 'enable_collab_mode' as const, context: `enable_collab_mode/${created.workerSessionId}/worker-ready-placeholder` };
        await (assertCurrent ? deps.sendWorkerReadyPlaceholder(ready, assertCurrent) : deps.sendWorkerReadyPlaceholder(ready));
      }
      await assertCurrent?.();
      await deps.promoteLeadSideChat?.(params.leadSessionId);
      deps.broadcastSessionCreated(created.workerSessionId);
      deps.broadcastOrcaWorkerChanged(params.leadSessionId);
      return {
        ok: true, teamId: team.id, workerSessionId: created.workerSessionId, workerId: created.workerId,
        dispatched: dispatchResult?.dispatched ?? false, workerPermissionMode,
        ...(dispatchResult ? { dispatchOutcome: dispatchResult.dispatchOutcome } : {}),
      };
    } catch (err) {
      return team ? failCreatedTeam({ teamId: team.id, leadSessionId: params.leadSessionId,
        workerId: created?.workerId, workerSessionId: created?.workerSessionId,
        clearLeadVendorOptions: leadVendorOptionsSet, err }) : internalFailure(err);
    }
  }

  return {
    startTeam,
    createWorker,
    enableTeam,
  };
}
