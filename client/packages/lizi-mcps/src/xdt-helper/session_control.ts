// Modified by the Kwork project.
import type { AgentKind, Effort } from '@cindy/maker-core';
import { BRAND_NAME } from '@cindy/maker-shared/branding';
import type { SessionActivitySnapshot } from '@cindy/maker-shared/session-activity';
import { z } from 'zod';

import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import type { ControlResult, LiziMcpSessionContext } from '../types.js';
import { errorPayload, okPayload } from './_payload.js';

export type SessionQueueControlErrorCode =
  | 'NOT_FOUND'
  | 'QUEUED_MESSAGE_NOT_FOUND'
  | 'MESSAGE_CONSUMING'
  | 'NOT_AUTHORIZED'
  | 'INVALID_ARGS';

/** 排队消息转插话未成功、消息仍留在队列时的原因。 */
export type SessionQueueSteerReason =
  | 'NO_ACTIVE_TURN'
  | 'STEER_UNSUPPORTED'
  | 'INPUT_BOUNDARY_BUSY'
  | 'STEER_UNCERTAIN';

export type SessionSteerErrorCode =
  | 'NOT_FOUND'
  | 'NO_ACTIVE_TURN'
  | 'UNSUPPORTED_CAPABILITY'
  | 'INPUT_LOCKED'
  | 'DELIVERY_FAILED';

export type SessionStopErrorCode = 'NOT_FOUND' | 'UNSUPPORTED_CAPABILITY';

export type SessionRuntimeSnapshot = SessionActivitySnapshot;

export interface SessionRuntimeConfigurationProfile {
  agentKind: AgentKind;
  model: string;
  providerId: string | null;
  effort: Effort | null;
  fastMode: boolean;
}
export interface SessionRuntimeConfigurationResult {
  runtimeGeneration: number;
  configuration: SessionRuntimeConfigurationProfile;
  pendingMutation: { profile: SessionRuntimeConfigurationProfile } | null;
  recoveryRequired: boolean;
}
export interface SessionRuntimeConfigurationPatch {
  harness?: AgentKind;
  model?: string;
  providerId?: string | null;
  effort?: Effort | null;
  fastMode?: boolean;
}
export type SessionRuntimeConfigurationErrorCode = 'NOT_FOUND' | 'INVALID_ARGS' | 'CONFLICT' |
  'ROUTE_UNAVAILABLE' | 'SESSION_BUSY' | 'APPLY_FAILED' | 'RECOVERY_REQUIRED';

export interface SessionControlDeps {
  getSessionContext: () => LiziMcpSessionContext;
  updateQueuedMessage(params: {
    callerSessionId: string;
    targetSessionId: string;
    queuedMessageId: string;
    message: string;
  }): Promise<ControlResult<{ queuedMessageId: string }, SessionQueueControlErrorCode>>;
  cancelQueuedMessage(params: {
    callerSessionId: string;
    targetSessionId: string;
    queuedMessageId: string;
  }): Promise<ControlResult<{ queuedMessageId: string }, SessionQueueControlErrorCode>>;
  /** 把一条排队消息转为插话;没插成时消息留在队列,返回 delivery=queued + reason。 */
  steerQueuedMessage(params: {
    callerSessionId: string;
    targetSessionId: string;
    queuedMessageId: string;
  }): Promise<
    ControlResult<
      {
        queuedMessageId: string;
        delivery: 'steered' | 'queued';
        reason?: SessionQueueSteerReason;
      },
      SessionQueueControlErrorCode
    >
  >;
  /** 调整一条排队消息的位置(position 越界放队尾),返回实际最终位置。 */
  moveQueuedMessage(params: {
    callerSessionId: string;
    targetSessionId: string;
    queuedMessageId: string;
    position: number;
  }): Promise<
    ControlResult<{ queuedMessageId: string; position: number }, SessionQueueControlErrorCode>
  >;
  steerSession(params: {
    callerSessionId: string;
    targetSessionId: string;
    message: string;
  }): Promise<ControlResult<{ queuedMessageId: string }, SessionSteerErrorCode>>;
  stopSessionTurn(params: {
    targetSessionId: string;
  }): Promise<
    ControlResult<
      {
        status: 'no-active-turn' | 'waiting-for-safe-point' | 'requested' | 'unconfirmed';
        turnGeneration?: number;
        reason?: string;
      },
      SessionStopErrorCode
    >
  >;
  getSessionRuntime(params: {
    targetSessionId: string;
  }): Promise<ControlResult<{ runtime: SessionRuntimeSnapshot }, 'NOT_FOUND'>>;
  getSessionRuntimeConfiguration(params: { targetSessionId: string }): Promise<
    ControlResult<SessionRuntimeConfigurationResult, SessionRuntimeConfigurationErrorCode>
  >;
  setSessionRuntime(params: {
    targetSessionId: string;
    expectedGeneration: number;
    patch: SessionRuntimeConfigurationPatch;
  }): Promise<ControlResult<SessionRuntimeConfigurationResult & {
    generation: number;
    status: 'applied' | 'deferred';
    effectiveBoundary: 'next_send' | 'immediate';
  }, SessionRuntimeConfigurationErrorCode>>;
}

function requireCallerSession(deps: SessionControlDeps): string | null {
  return deps.getSessionContext().sessionId ?? null;
}

function mapControlFailure(result: { ok: false; errorCode: string; message: string }) {
  if (result.errorCode === 'HOST_NOT_READY') {
    return errorPayload('HOST_NOT_READY', `${BRAND_NAME} 主进程会话服务尚未就绪，请稍后重试。`);
  }
  return errorPayload(result.errorCode, result.message);
}

export function registerUpdateSessionQueuedMessageTool(
  registry: XdtHelperToolRegistry,
  deps: SessionControlDeps,
): void {
  registry.register({
    name: 'update_session_queued_message',
    category: 'control',
    description:
      '修改你通过 send_to_session 投递、且目标 session 尚未消费的一条排队消息。' +
      '只能修改当前调用 session 自己投递的消息；正在投递或其它来源的消息会被拒绝。',
    inputShape: {
      session_id: z.string().min(1).describe('目标 session id。'),
      queued_message_id: z.string().min(1).describe('来自 send_to_session 或 list_session_queue 的消息 id。'),
      message: z.string().min(1).describe('替换后的完整消息正文。'),
    },
    handler: async ({ session_id, queued_message_id, message }) => {
      const callerSessionId = requireCallerSession(deps);
      if (!callerSessionId) {
        return errorPayload('NO_SESSION_CONTEXT', '当前 MCP 调用没有绑定 session，无法校验消息所有权。');
      }
      const result = await deps.updateQueuedMessage({
        callerSessionId,
        targetSessionId: session_id,
        queuedMessageId: queued_message_id,
        message,
      });
      if (!result.ok) return mapControlFailure(result);
      return okPayload({
        session_id,
        queued_message_id: result.queuedMessageId,
        updated: true,
      });
    },
  });
}

export function registerCancelSessionQueuedMessageTool(
  registry: XdtHelperToolRegistry,
  deps: SessionControlDeps,
): void {
  registry.register({
    name: 'cancel_session_queued_message',
    category: 'control',
    description:
      '撤回你通过 send_to_session 投递、且目标 session 尚未消费的一条排队消息。' +
      '只能撤回当前调用 session 自己投递的消息；正在投递或其它来源的消息会被拒绝。',
    inputShape: {
      session_id: z.string().min(1).describe('目标 session id。'),
      queued_message_id: z.string().min(1).describe('来自 send_to_session 或 list_session_queue 的消息 id。'),
    },
    handler: async ({ session_id, queued_message_id }) => {
      const callerSessionId = requireCallerSession(deps);
      if (!callerSessionId) {
        return errorPayload('NO_SESSION_CONTEXT', '当前 MCP 调用没有绑定 session，无法校验消息所有权。');
      }
      const result = await deps.cancelQueuedMessage({
        callerSessionId,
        targetSessionId: session_id,
        queuedMessageId: queued_message_id,
      });
      if (!result.ok) return mapControlFailure(result);
      return okPayload({
        session_id,
        queued_message_id: result.queuedMessageId,
        cancelled: true,
      });
    },
  });
}

// 转插话 / 重排的可操作范围(host 校验,不满足返回 NOT_AUTHORIZED):调用方通过
// send_to_session 投递到目标的消息,或调用方自己任务队列里由其它任务 / 协同成员发来的
// 机器消息;用户手打、伙伴委派、插件、定时任务消息不可操作。
const SESSION_QUEUE_MANAGEABLE_SCOPE =
  '可操作的是你通过 send_to_session 投递的消息,或你自己任务队列里由其它任务 / 协同成员发来的机器消息;' +
  '用户手打、伙伴委派、插件、定时任务消息不可操作。';

export function registerSteerSessionQueuedMessageTool(
  registry: XdtHelperToolRegistry,
  deps: SessionControlDeps,
): void {
  registry.register({
    name: 'steer_session_queued_message',
    category: 'control',
    description:
      '把一条排队中的消息转为插话,插进目标 session 当前 turn。' +
      SESSION_QUEUE_MANAGEABLE_SCOPE +
      'delivery=steered 表示已插进当前 turn;delivery=queued 表示没插成、消息仍留在队列,reason: ' +
      'NO_ACTIVE_TURN(目标没在运行,会按顺序发出) / STEER_UNSUPPORTED / INPUT_BOUNDARY_BUSY(输入边界暂被占用) / ' +
      'STEER_UNCERTAIN(无法确认是否送达,已暂停队列待用户处置)。',
    inputShape: {
      session_id: z.string().min(1).describe('目标 session id(操作自己任务的队列时传当前 session id)。'),
      queued_message_id: z.string().min(1).describe('来自 send_to_session 或 list_session_queue 的消息 id。'),
    },
    handler: async ({ session_id, queued_message_id }) => {
      const callerSessionId = requireCallerSession(deps);
      if (!callerSessionId) {
        return errorPayload('NO_SESSION_CONTEXT', '当前 MCP 调用没有绑定 session，无法校验消息所有权。');
      }
      const result = await deps.steerQueuedMessage({
        callerSessionId,
        targetSessionId: session_id,
        queuedMessageId: queued_message_id,
      });
      if (!result.ok) return mapControlFailure(result);
      return okPayload({
        session_id,
        queued_message_id: result.queuedMessageId,
        delivery: result.delivery,
        ...(result.reason ? { reason: result.reason } : {}),
      });
    },
  });
}

export function registerMoveSessionQueuedMessageTool(
  registry: XdtHelperToolRegistry,
  deps: SessionControlDeps,
): void {
  registry.register({
    name: 'move_session_queued_message',
    category: 'control',
    description:
      '把目标 session 中一条尚未消费的排队消息移到指定位置(0 = 队首,超出队列长度放到队尾),返回实际最终位置。' +
      SESSION_QUEUE_MANAGEABLE_SCOPE,
    inputShape: {
      session_id: z.string().min(1).describe('目标 session id(操作自己任务的队列时传当前 session id)。'),
      queued_message_id: z.string().min(1).describe('来自 send_to_session 或 list_session_queue 的消息 id。'),
      position: z.number().int().min(0).describe('目标位置,0 = 队首;超出队列长度时放到队尾。'),
    },
    handler: async ({ session_id, queued_message_id, position }) => {
      const callerSessionId = requireCallerSession(deps);
      if (!callerSessionId) {
        return errorPayload('NO_SESSION_CONTEXT', '当前 MCP 调用没有绑定 session，无法校验消息所有权。');
      }
      const result = await deps.moveQueuedMessage({
        callerSessionId,
        targetSessionId: session_id,
        queuedMessageId: queued_message_id,
        position,
      });
      if (!result.ok) return mapControlFailure(result);
      return okPayload({
        session_id,
        queued_message_id: result.queuedMessageId,
        position: result.position,
      });
    },
  });
}

export function registerSteerSessionTool(
  registry: XdtHelperToolRegistry,
  deps: SessionControlDeps,
): void {
  registry.register({
    name: 'steer_session',
    category: 'control',
    description:
      '向正在运行的会话高优先级插话(本客户端侧栏里的任意一条,含 AWB / SSH 项目会话)；消息复用该 session 的原生 same-turn steer，' +
      '在 provider 的下一个输入安全间隙可见，不等待当前 turn 结束。目标不在运行或不支持时明确失败。',
    inputShape: {
      session_id: z.string().min(1).describe('目标 session id。'),
      message: z.string().min(1).describe('要注入当前 turn 的完整消息正文。'),
    },
    handler: async ({ session_id, message }) => {
      const callerSessionId = requireCallerSession(deps);
      if (!callerSessionId) {
        return errorPayload('NO_SESSION_CONTEXT', '当前 MCP 调用没有绑定 session，无法记录插话来源。');
      }
      const result = await deps.steerSession({
        callerSessionId,
        targetSessionId: session_id,
        message,
      });
      if (!result.ok) return mapControlFailure(result);
      return okPayload({
        session_id,
        queued_message_id: result.queuedMessageId,
        steered: true,
      });
    },
  });
}

export function registerStopSessionTurnTool(
  registry: XdtHelperToolRegistry,
  deps: SessionControlDeps,
): void {
  registry.register({
    name: 'stop_session_turn',
    category: 'control',
    description:
      '请求另一条会话的当前 turn 优雅停止(本客户端侧栏里的任意一条,含 AWB / SSH 项目会话)。若正在执行工具，会等全部当前工具结果返回后再发送 provider 软中断；' +
      '不会关闭 transport、重建 session 或硬杀进程。',
    inputShape: {
      session_id: z.string().min(1).describe('目标 session id。'),
    },
    handler: async ({ session_id }) => {
      const result = await deps.stopSessionTurn({ targetSessionId: session_id });
      if (!result.ok) return mapControlFailure(result);
      return okPayload({
        session_id,
        status: result.status,
        ...(result.turnGeneration !== undefined
          ? { turn_generation: result.turnGeneration }
          : {}),
        ...(result.reason ? { reason: result.reason } : {}),
      });
    },
  });
}

function runtimeProfilePayload(profile: SessionRuntimeConfigurationProfile) {
  return { harness: profile.agentKind, model: profile.model, provider: profile.providerId,
    effort: profile.effort, fast: profile.fastMode };
}

function runtimeConfigurationPayload(configuration: SessionRuntimeConfigurationResult) {
  return {
    runtime_generation: configuration.runtimeGeneration,
    ...runtimeProfilePayload(configuration.configuration),
    pending_mutation: configuration.pendingMutation
      ? runtimeProfilePayload(configuration.pendingMutation.profile) : null,
    recovery_required: configuration.recoveryRequired,
  };
}

export function registerSetSessionRuntimeTool(registry: XdtHelperToolRegistry, deps: SessionControlDeps): void {
  registry.register({
    name: 'set_session_runtime',
    category: 'control',
    description: '原子修改目标会话的 harness/model/provider/effort/Fast。先 get_session_runtime，再用 runtime_generation 作为 expected_generation；' +
      '配置被其他窗口或控制端改动时返回 CONFLICT，必须重新读取。patch 只填要修改的字段，切换 harness 必须提供 model，运行中跨引擎切换返回 SESSION_BUSY。' +
      'AWB / SSH 项目只使用 Server 模型目录，同引擎选择在下一次发送时生效；跨引擎沿用现有交接。' +
      '同引擎 patch 保留已有 pending_mutation；存在待生效意图时 status=deferred，请同时检查当前配置与 pending_mutation。',
    inputShape: {
      session_id: z.string().min(1),
      expected_generation: z.number().int().nonnegative(),
      patch: z.object({
        harness: z.enum(['claude-code', 'codex', 'pi']).optional(),
        model: z.string().min(1).optional(),
        provider: z.string().min(1).nullable().optional(),
        effort: z.enum(['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']).nullable().optional(),
        fast: z.boolean().optional(),
      }).strict().refine((patch) => Object.keys(patch).length > 0, 'patch 不能为空。')
        .refine((patch) => !patch.harness || !!patch.model, 'harness 必须连同 model 提供。'),
    },
    handler: async ({ session_id, expected_generation, patch }) => {
      const result = await deps.setSessionRuntime({
        targetSessionId: session_id, expectedGeneration: expected_generation,
        patch: {
          ...(patch.harness !== undefined ? { harness: patch.harness } : {}),
          ...(patch.model !== undefined ? { model: patch.model } : {}),
          ...(patch.provider !== undefined ? { providerId: patch.provider } : {}),
          ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
          ...(patch.fast !== undefined ? { fastMode: patch.fast } : {}),
        },
      });
      if (!result.ok) return mapControlFailure(result);
      return okPayload({ session_id, ...runtimeConfigurationPayload(result), generation: result.generation,
        status: result.status, effective_boundary: result.effectiveBoundary });
    },
  });
}

export function registerGetSessionRuntimeTool(
  registry: XdtHelperToolRegistry,
  deps: SessionControlDeps,
): void {
  registry.register({
    name: 'get_session_runtime',
    category: 'control',
    description:
      '只读查询任意一条会话的统一状态(本客户端侧栏里的,含 AWB / SSH 项目会话)：记录生命周期、运行/等待/正常结束/出错结束、标题工作流语义、' +
      '开始时间、最后活动时间、动作摘要和优雅停止状态；同时返回 harness/model/provider/effort/Fast、待生效意图和 runtime_generation，' +
      '修改配置前必须先读取 runtime_generation。' +
      '启动时的批量续跑由用户在桌面弹窗确认。' +
      '不返回提示词正文、工具参数或凭证。',
    inputShape: {
      session_id: z.string().min(1).describe('目标 session id。'),
    },
    handler: async ({ session_id }) => {
      const configuration = await deps.getSessionRuntimeConfiguration({ targetSessionId: session_id });
      if (!configuration.ok) return mapControlFailure(configuration);
      const result = await deps.getSessionRuntime({ targetSessionId: session_id });
      if (!result.ok) return mapControlFailure(result);
      const runtime = result.runtime;
      return okPayload({
        session_id,
        ...runtimeConfigurationPayload(configuration),
        phase: runtime.phase,
        active: runtime.phase === 'running' || runtime.phase === 'needs-interaction',
        record_status: runtime.recordStatus ?? null,
        source: runtime.source,
        attention: runtime.attention,
        workflow: runtime.workflow,
        turn_generation: runtime.turnGeneration,
        started_at: runtime.startedAtMs === null ? null : new Date(runtime.startedAtMs).toISOString(),
        last_activity_at:
          runtime.lastActivityAtMs === null ? null : new Date(runtime.lastActivityAtMs).toISOString(),
        current_action_summary: runtime.currentActionSummary,
        graceful_stop_state: runtime.gracefulStopState,
      });
    },
  });
}
