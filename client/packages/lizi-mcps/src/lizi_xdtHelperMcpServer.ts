/**
 * lizi_xdtHelperMcpServer.ts
 * ---------------------------------------------------------------------------
 * In-process MCP server exposing xdt-maker 的基础设施自省 + session handoff 能力。
 *
 * 设计:
 *  - server name = `kwork_helper`,essential(常开,不可被用户关闭)
 *  - 通用工具走 `list_tools` / `call_tool` 两个入口,渐进式发现,分四类;
 *    异步提问 ask_user_question_async 单独直接注册,以便 harness 按工具全名限定只许根代理调用:
 *    - 'kwork': 只读自省 (get_capabilities / get_current_session_id)
 *    - 'history' : 只读查询本地数据库聊天历史与输入队列 (list_workdirs /
 *                  list_sessions / list_session_queue / get_chat_history /
 *                  search_chat_history)
 *    - 'control' : 会话状态控制 (set_current_session_title / rename_sessions /
 *                  archive_sessions / unarchive_sessions)
 *    - 'handoff' : session 间 handoff 原语 (send_to_session),供 skill 跨会话路由
 *  - send_to_session 曾经直接顶层注册;现归入 handoff 类目走 call_tool,与改名工具
 *    隔离(不同 category),避免 LLM 在"改 session 名"意图下误选它(见 issue #287)。
 *  - 协同 team 工具(start_team / create_worker / …)已拆到独立的 `kwork_orca` server
 *    (对应"协同模式"可关插件),本 server 不再承载。
 *  - `/issue` 的 submit_feedback 拆到独立的 `kwork_issue` server:它在 AWB 会话
 *    里是节点侧 stdio bundle、在本机会话里是 in-process server,两边同名同形。
 *    本 server 不再承载,免得同一个工具在两种会话里挂在不同 server 名下。
 *
 * 为什么只读类工具走 list_tools/call_tool 入口而不直接注册:
 *  - 直接注册时 tool name + description + inputSchema 全量进系统提示,前置成本固定
 *  - 走 list_tools/call_tool 入口后,真正的 get_capabilities 描述只在用户问到时
 *    才被拉取,前置成本低(只两条入口工具进系统提示)
 */
// Modified by the Kwork project.

import { BRAND_NAME } from '@cindy/maker-shared/branding';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { jsonObjectArg } from './json-object-arg.js';
import {
  ASYNC_QUESTION_TOOL_NAME,
  registerAsyncQuestionTool,
  registerManageUserQuestionsTool,
  type ManageUserQuestionsCallback,
  supportsAsyncQuestionTool,
  type AskUserQuestionAsyncCallback,
} from './xdt-helper/ask_user_question_async.js';

import { XdtHelperToolRegistry } from './lizi_xdtHelperToolRegistry.js';
import {
  registerGetCapabilitiesTool,
  registerGetCurrentSessionIdTool,
  registerSetCurrentSessionTitleTool,
  registerRenameSessionsTool,
  registerArchiveSessionsTool,
  registerUnarchiveSessionsTool,
  registerSendToSessionTool,
  registerListWorkdirsTool,
  registerListSessionsTool,
  registerListSessionQueueTool,
  registerUpdateSessionQueuedMessageTool,
  registerSteerSessionQueuedMessageTool,
  registerMoveSessionQueuedMessageTool,
  registerCancelSessionQueuedMessageTool,
  registerSteerSessionTool,
  registerStopSessionTurnTool,
  registerGetSessionRuntimeTool,
  registerSetSessionRuntimeTool,
  registerGetChatHistoryTool,
  registerSearchChatHistoryTool,
} from './xdt-helper/index.js';
import type { SetCurrentSessionTitleDeps } from './xdt-helper/set_current_session_title.js';
import type { RenameSessionsDeps } from './xdt-helper/rename_sessions.js';
import type { ArchiveSessionsDeps } from './xdt-helper/archive_sessions.js';
import type { SendToSessionCallback } from './xdt-helper/send_to_session.js';
import type { XdtHelperHistoryDeps } from './xdt-helper/_history_types.js';
import type { SessionQueueDeps } from './xdt-helper/list_session_queue.js';
import type { SessionControlDeps } from './xdt-helper/session_control.js';
import { registerSessionTagTools, type SessionTagsCallback } from './xdt-helper/session_tags.js';
import type { LiziMcpLogger } from './types.js';
import { resolveLiziMcpSessionContext } from './session-context.js';
import { logToolResultErrorCode } from './tool-error-telemetry.js';

// ── Re-exports (backward compat for consumers that imported from here) ────

export type {
  ControlOkResult,
  ControlErrResult,
  ControlResult,
  ControlWorkerAgent,
} from './types.js';

// ── Entry-tool descriptions ─────────────────────────────────────────────────

const D_LIST_TOOLS =
  '探索 kwork_helper 可用工具(渐进式发现入口)。不传 category → 返回所有类目+每个类目工具数量。' +
  `传 category=kwork → ${BRAND_NAME} 自省类只读工具(get_capabilities / get_current_session_id / get_usage_history / get_usage_task_ranking);` +
  '问「某功能在哪个界面 / 怎么操作」时用 get_capabilities({scope:"help"}) 先取帮助文档目录,再按 key 读整篇;' +
  '问「帮助手册 / 网页版图文使用文档」时用 get_capabilities({key:"user-docs"});' +
  '传 category=control → 会话控制工具(标题/归档、本人排队消息编辑撤回、same-turn 插话、优雅停止、运行探针);' +
  '传 category=history → 只读查询本地数据库聊天历史' +
  '(list_workdirs / list_sessions / list_session_queue / get_chat_history 按元数据捞, search_chat_history 按内容语义找),' +
  '任务元数据附带可直接引用的 sessionUrl(用 [任务标题](sessionUrl) 链接给用户);' +
  '用于让用户基于自己的对话历史组织 memory / 知识库;' +
  '传 category=handoff → 把消息投递到一个【已知 session】, 或为外部业务对象(issue / jira / pr)新建专属 session' +
  '(send_to_session, 供 skill 绑定业务对象路由用)。' +
  '⚠️ 开协同 / 多 agent / 派 worker 干活 / 拉 agent review, 请用 kwork_orca 的 start_team / create_worker, 不要用 handoff(它不组队、不进协同分组)。' +
  'get_usage_history 查本人跨节点日用量，get_usage_task_ranking 查指定日期的任务排行；返回 errors 时结果不完整，不能报成完整历史。当前个人额度可在桌面侧栏「额度」、会话底栏或 Windows 托盘浮窗查看；会话底栏的「本任务」读取同一账本，显示最近 30 天已入账的 Token。' +
  '获取工具名后用 call_tool({name, args}) 执行。' +
  '(协同 team 工具 start_team / create_worker 等在 kwork_orca server 直接顶层注册, 不在本入口下。)';

const D_CALL_TOOL =
  '调用 kwork_helper 中的某个具体工具(如 get_capabilities / get_current_session_id / ' +
  'set_current_session_title / rename_sessions / send_to_session / list_session_queue / ' +
  'update_session_queued_message / cancel_session_queued_message / steer_session / ' +
  'stop_session_turn / get_session_runtime / list_workdirs / list_sessions / get_chat_history / search_chat_history)。' +
  '先用 list_tools 拿工具名 + 简介。' +
  '错误码:`UNKNOWN_TOOL` = 工具名不存在;`INVALID_ARGS` = 参数 schema 校验失败(返回 schema 自纠);' +
  'tool 自身的业务错(如 NO_SESSION_CONTEXT / INVALID_FILTER / HOST_NOT_READY / INTERNAL)' +
  '在返回 payload 的 errorCode 字段, 附 data.hint 引导自纠。' +
  'history 类工具返回 hasMore=true 时用响应里的 nextCursor 再次调用本工具拿下一页, 不会丢信息。';

// list_tools 入口类目: kwork(自省) / control(会话控制面) / history(聊天历史) / handoff(session 间 handoff)。
// 协同 team 工具已拆到独立 kwork_orca server(插件开关 gate)。
const CATEGORY_ENUM = ['kwork', 'control', 'history', 'handoff'] as const;

// ── Entry tool registration ──────────────────────────────────────────────────

function registerListToolsEntry(
  server: McpServer,
  registry: XdtHelperToolRegistry,
): void {
  server.tool(
    'list_tools',
    D_LIST_TOOLS,
    {
      category: z
        .enum(CATEGORY_ENUM)
        .optional()
        .describe('工具类目。不传时返回所有类目概览。'),
    },
    async ({ category }) => {
      if (category) {
        const tools = registry.list(category);
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify({
                ok: true,
                category,
                tools: tools.map((t) => ({
                  name: t.name,
                  description: t.description,
                })),
                hint: '调用具体工具用 call_tool({name, args})。',
              }),
            },
          ],
        };
      }
      const counts: Record<string, number> = {};
      for (const t of registry.list()) {
        counts[t.category] = (counts[t.category] ?? 0) + 1;
      }
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({
              ok: true,
              categories: registry.listCategories().map((c) => ({
                name: c,
                tool_count: counts[c] ?? 0,
              })),
              hint: '用 list_tools({category}) 查看某类目下的工具列表',
            }),
          },
        ],
      };
    },
  );
}

function registerCallToolEntry(
  server: McpServer,
  registry: XdtHelperToolRegistry,
  telemetry: {
    logger?: LiziMcpLogger;
    getSessionId: () => string | undefined;
  },
): void {
  server.tool(
    'call_tool',
    D_CALL_TOOL,
    {
      name: z
        .string()
        .describe('工具名,从 list_tools 获取(如 get_capabilities)'),
      args: jsonObjectArg('工具参数(JSON 对象)。不确定 schema 时可先传 {} 触发错误反馈。'),
    },
    async ({ name, args }) => {
      const result = await registry.call(name, args);
      // errorCode 遥测:UNKNOWN_TOOL / INVALID_ARGS / 业务 errorCode 返回给模型自纠
      // 之前在这里落一条日志,否则 agent 犯错→自纠 的事件在日志里完全不存在。
      logToolResultErrorCode({
        logger: telemetry.logger,
        server: 'kwork_helper',
        tool: name,
        result,
        sessionId: telemetry.getSessionId(),
      });
      return result;
    },
  );
}

// ── Shared control dispatch types ─────────────────────────────────────────────

export type ControlDispatchOutcome =
  | {
      kind: 'session-dispatch';
      source: string;
      dispatched: true;
      wakeKind?: 'queued';
    }
  | {
      kind: 'session-dispatch';
      source: string;
      dispatched: false;
      reason: string;
      message: string;
      context: string;
    }
  | {
      kind: 'host-send';
      source: string;
      context: string;
      accepted: false;
      code: string;
      message: string;
    };

// ── Factory ────────────────────────────────────────────────────────────────

export interface XdtHelperMcpDeps {
  usageHistory?: (days: number) => Promise<unknown>;
  usageTaskRanking?: (startDate: string, endDate: string) => Promise<unknown>;
  logger?: LiziMcpLogger;
  /** 产品帮助文档(设置页帮助助手同一份),供 get_capabilities scope=help 读取;不注入则该 scope 返回 HELP_UNAVAILABLE。 */
  productHelpDocs?: readonly import('./xdt-helper/get_capabilities.js').ProductHelpDoc[];
  /**
   * 历史聊天数据查询的回调集合(读本地 SQLite 的 sessions / messages 表)。host
   * 注入后, history 类工具(list_workdirs / list_sessions / get_chat_history /
   * search_chat_history) 会被注册; 不注入则这四个工具不出现在 list_tools 里。
   */
  history?: XdtHelperHistoryDeps;
  /**
   * 本机 session 输入队列的只读查询回调。host 注入后注册 list_session_queue，
   * 并让 list_sessions 为每条 session 附带 queuedCount。
   */
  sessionQueue?: SessionQueueDeps;
  /** 本机 session 的统一控制面；host 注入后注册队列编辑/撤回、插话、停止与运行探针。 */
  sessionControl?: Omit<SessionControlDeps, 'getSessionContext'>;
  /**
   * 任务标签目录的读写回调。host 注入后注册 list/get/find/create/update/reorder/
   * delete_task_tag 与 add/remove_task_tags；标签只存本机，不因会话跑在 Server 上
   * (AWB / SSH)而收紧成只读，与 sessionControl / sendToSession 同一放行口径。
   */
  sessionTags?: SessionTagsCallback;
  /**
   * Session handoff 回调。host 注入后, send_to_session 工具注册到 handoff 类目(走
   * call_tool);不注入则工具不出现。此工具是 skill(如 maker-github-issue)做跨会话
   * 路由的原语, 放在 essential 的 kwork_helper 下常开保证 skill 永不断。
   */
  sendToSession?: SendToSessionCallback;
  /**
   * 当前 session 标题更新回调。host 注入后, control 类工具
   * set_current_session_title 会被注册; 不注入则不出现在 list_tools 里。
   */
  setCurrentSessionTitle?: SetCurrentSessionTitleDeps['setCurrentSessionTitle'];
  /**
   * 异步提问回调。host 注入后, Claude Code 会话会看到直接注册的
   * ask_user_question_async(不走 call_tool, 以便按工具全名做根代理限定)。
   */
  askUserQuestionAsync?: AskUserQuestionAsyncCallback;
  manageUserQuestions?: ManageUserQuestionsCallback;
  /**
   * 批量 session 标题更新回调。host 注入后, control 类工具 rename_sessions 会被注册。
   * 工具层负责 dry-run token 护栏; host 负责读取当前标题、校验前置条件和写库。
   */
  renameSessions?: RenameSessionsDeps['renameSessions'];
  /**
   * 批量归档 / 取消归档 session 回调。host 注入后, control 类工具 archive_sessions /
   * unarchive_sessions 会被注册。host 负责存在性校验(全有才写)、写库并广播 sessions:patched。
   */
  setSessionsStatus?: ArchiveSessionsDeps['setSessionsStatus'];
}

/**
 * Per-session ctx 绑定参数。MCP server 实例在 toClaudeSdkConfig(ctx) 时按 ctx
 * 字段惰性创建, 工具 handler 闭包捕获这些值。
 */
export interface XdtHelperMcpSessionCtx {
  agentKind: 'claude-code' | 'codex' | 'pi';
  workingDir: string;
  getSessionContext?: () => import('./types.js').LiziMcpSessionContext | undefined;
  sessionId?: string;
  vendorOptions?: Record<string, unknown>;
}

export function createXdtHelperMcpServer(
  deps: XdtHelperMcpDeps,
  sessionCtx: XdtHelperMcpSessionCtx,
): McpServer {
  const server = new McpServer({
    name: 'kwork_helper',
    version: '1.0.0',
  });

  const registry = new XdtHelperToolRegistry();

  // 'kwork' 类: 自省 (无 host 依赖, 始终注册)。
  registerGetCapabilitiesTool(registry, deps.productHelpDocs);
  registerGetCurrentSessionIdTool(registry, {
    getSessionContext: () => resolveLiziMcpSessionContext(sessionCtx),
  });

  const usageResult = async (request: () => Promise<unknown>) => {
    try {
      const data = await request();
      return { content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, data }) }] };
    } catch (error) {
      return { isError: true, content: [{ type: 'text' as const,
        text: JSON.stringify({ ok: false, errorCode: 'USAGE_UNAVAILABLE',
          message: error instanceof Error ? error.message : String(error) }) }] };
    }
  };
  if (deps.usageHistory) {
    registry.register({
      name: 'get_usage_history', category: 'kwork',
      description: '查询当前登录用户的跨节点日用量，按引擎和模型统计。days 为 1–280 天，默认 280。包括 Claude、Codex 和迁移前的记录。Windows 托盘浮窗显示今日和近 30 天用量。当前个人额度可在桌面侧栏「额度」、会话底栏或托盘浮窗查看。返回 errors 非空表示部分历史暂不可用，须明确告知用户。任务排行用 get_usage_task_ranking。',
      inputShape: { days: z.number().int().min(1).max(280).default(280) },
      handler: ({ days }) => usageResult(() => deps.usageHistory!(days)),
    });
  }
  if (deps.usageTaskRanking) {
    const day = z.string().regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/);
    registry.register({
      name: 'get_usage_task_ranking', category: 'kwork',
      description: '查询本人在所选日期内跨节点合计 token 最多的 8 个任务。起止日期都包含，范围最多 280 天，任务数据只覆盖最近约 30 天。Windows 托盘浮窗的「今日用量」显示当日排行。coverage_start 提示明细覆盖边界，errors 非空表示结果不完整。会话底栏「本任务」和侧栏任务信息的「Token」使用同一账本，统计最近 30 天已入账的 Token。',
      inputShape: { start_date: day, end_date: day },
      handler: ({ start_date, end_date }) => usageResult(() => deps.usageTaskRanking!(start_date, end_date)),
    });
  }

  if (deps.setCurrentSessionTitle) {
    registerSetCurrentSessionTitleTool(registry, {
      getSessionContext: () => resolveLiziMcpSessionContext(sessionCtx),
      setCurrentSessionTitle: deps.setCurrentSessionTitle,
    });
  }
  if (deps.renameSessions) {
    registerRenameSessionsTool(registry, {
      getSessionContext: () => resolveLiziMcpSessionContext(sessionCtx),
      renameSessions: deps.renameSessions,
    });
  }
  if (deps.setSessionsStatus) {
    const archiveDeps = {
      getSessionContext: () => resolveLiziMcpSessionContext(sessionCtx),
      setSessionsStatus: deps.setSessionsStatus,
    };
    registerArchiveSessionsTool(registry, archiveDeps);
    registerUnarchiveSessionsTool(registry, archiveDeps);
  }

  // History 类工具: 仅 host 注入了 history 回调时注册。
  if (deps.history) {
    registerListWorkdirsTool(registry, { history: deps.history });
    registerListSessionsTool(registry, {
      history: deps.history,
      ...(deps.sessionQueue ? { sessionQueue: deps.sessionQueue } : {}),
    });
    registerGetChatHistoryTool(registry, { history: deps.history });
    registerSearchChatHistoryTool(registry, { history: deps.history });
  }
  if (deps.sessionQueue) {
    registerListSessionQueueTool(registry, deps.sessionQueue);
  }
  if (deps.sessionControl) {
    const controlDeps: SessionControlDeps = {
      getSessionContext: () => resolveLiziMcpSessionContext(sessionCtx),
      ...deps.sessionControl,
    };
    registerUpdateSessionQueuedMessageTool(registry, controlDeps);
    registerCancelSessionQueuedMessageTool(registry, controlDeps);
    registerSteerSessionQueuedMessageTool(registry, controlDeps);
    registerMoveSessionQueuedMessageTool(registry, controlDeps);
    registerSteerSessionTool(registry, controlDeps);
    registerStopSessionTurnTool(registry, controlDeps);
    registerGetSessionRuntimeTool(registry, controlDeps);
    registerSetSessionRuntimeTool(registry, controlDeps);
  }
  if (deps.sessionTags) {
    registerSessionTagTools(registry, {
      getSessionContext: () => resolveLiziMcpSessionContext(sessionCtx),
      execute: deps.sessionTags,
    });
  }

  // send_to_session: 仅 host 注入了 sendToSession 回调时注册到 handoff 类目(走 call_tool)。
  if (deps.sendToSession) {
    registerSendToSessionTool(registry, {
      getSessionContext: () => resolveLiziMcpSessionContext(sessionCtx),
      sendToSession: deps.sendToSession,
    });
  }

  registerListToolsEntry(server, registry);
  registerCallToolEntry(server, registry, {
    logger: deps.logger,
    // per-call 解析:codex HTTP bridge 的 server factory 阶段 ctx 是空的,
    // tool-call 阶段由 AsyncLocalStorage 恢复,所以 sessionId 必须调用时再取。
    getSessionId: () => resolveLiziMcpSessionContext(sessionCtx).sessionId,
  });

  // A dedicated tool identity lets Claude enforce root-only provenance before
  // MCP dispatch. Do not expose an alias through the generic call_tool. Only
  // Claude Code gets it; Codex questions are not wired to this card.
  if (deps.askUserQuestionAsync && supportsAsyncQuestionTool(sessionCtx)) {
    const questions = new XdtHelperToolRegistry();
    registerAsyncQuestionTool(questions, () => resolveLiziMcpSessionContext(sessionCtx), deps.askUserQuestionAsync);
    const definition = questions.get(ASYNC_QUESTION_TOOL_NAME)!;
    server.registerTool(
      definition.name,
      { description: definition.description, inputSchema: z.strictObject(definition.inputShape) },
      async (args) => questions.call(definition.name, args),
    );
  }
  if (deps.manageUserQuestions) {
    const questions = new XdtHelperToolRegistry();
    registerManageUserQuestionsTool(questions, () => resolveLiziMcpSessionContext(sessionCtx), deps.manageUserQuestions);
    const definition = questions.get('manage_user_questions')!;
    server.registerTool(definition.name, {
      description: definition.description,
      inputSchema: z.strictObject(definition.inputShape),
    }, async (args) => questions.call(definition.name, args));
  }
  return server;
}
