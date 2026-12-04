/**
 * NDJSON RPC protocol between local desktop client and remote cc-manager daemon.
 *
 * Wire: each frame is one UTF-8 JSON object on its own line, terminated by '\n'.
 * Three message kinds:
 *   - request       : client → manager, expects matching response by id
 *   - response      : manager → client, carries result OR error for a request id
 *   - notification  : either direction, no id, no response expected
 *
 * Designed to be a thin wrapper over the Claude Agent SDK Query surface,
 * NOT an attempt to re-abstract cc protocol — most params and event payloads
 * are passed through verbatim (SDK already gives us typed JSON-safe shapes).
 *
 * Versioning: every connection must start with a protocol/hello handshake.
 * If client.protocolVersion !== server.protocolVersion the server replies with
 * INVALID_PROTOCOL_VERSION and the client should toast "upgrade required".
 */
// Modified by the Kwork project.

/**
 * Bump on any breaking change. Minor additive changes don't bump.
 *
 * v2: query/start 增加 host toolGuards，并要求 daemon 在权限规则之前重建
 * PreToolUse 闸门。旧 daemon 会无声忽略未知字段，导致 capability routing
 * fail-open，因此这项表面上的字段新增必须按不兼容协议升级处理。
 *
 * v3: toolGuards 增加 root-only，使用 SDK agent_id 阻止远端 subagent
 * 调用受保护工具。旧 daemon 无法证明调用来源，因此必须升级协议。
 *
 * v4: root-only toolGuards 接受原生 AskUserQuestion 工具名。旧 daemon 会把它
 * 当成无效的 root-only 工具直接拒掉,因此必须升级协议。
 *
 * v5: query/start 增加 captureFileChanges,daemon 在写文件工具执行前就地取
 * preimage 并作为合成事件回传。旧 daemon 会无声忽略该字段,桌面拿不到 preimage
 * 就永远画不出"已更改 N 个文件"卡片,因此按不兼容升级处理。
 *
 * v1 (redesign): 删除 dead-session drain/archive 握手,对齐 codex 模式。
 * reattach 只接新 events (live-only subscription),不 replay 旧 ring buffer。
 * ring buffer 降级为纯内存 fast-path(同一 daemon 进程生命周期内的 mid-turn 续流)。
 * 断开期间跑完的输出暂不自动补回 chat(follow-up: jsonl recovery 统一 cc + codex)。
 *
 * 0.0.19: 提 issue 的 server 定名 kwork_issue,桌面能力代理定名
 * kwork_computer。daemon 按 CALLBACK_MCP_SERVERS 注入回连 env,早于本版的
 * bundle 对不上这两个名字。加法变更,不 bump PROTOCOL_VERSION。
 *
 * 0.0.20: 增加 query/rewindFiles,并把 enableFileCheckpointing / resumeSessionAt /
 * forkSession 透传给远端 SDK。加法变更,不 bump PROTOCOL_VERSION。
 *
 * 0.0.21: 浏览器 server 定名 kwork_browser。daemon 按 CALLBACK_MCP_SERVERS
 * 注入回连 env,早于本版的 bundle 对不上这个名字。加法变更,不 bump PROTOCOL_VERSION。
 *
 * 0.0.22: root-only toolGuards 放行 AskUserQuestion(见 v4)。
 *
 * 0.0.23: 记忆 server 定名 kwork_memory,并把它加进 CALLBACK_MCP_SERVERS ——
 * AWB 会话的记忆读写透传回桌面执行。早于本版的 daemon 不给 kwork_memory
 * 注入回连坐标,会把它整个摘掉。加法变更,不 bump PROTOCOL_VERSION。
 *
 * 0.0.24: CALLBACK_MCP_SERVERS 增加 kwork_scheduler / kwork_helper /
 * kwork_docs —— AWB 会话接通自动化任务、会话查询与文档工坊,三者都透传回桌面
 * 执行。三者同时定名到 kwork_ 前缀(kwork_helper 是会话查询,提 issue 已由
 * 独立的 kwork_issue 承担)。
 * 早于本版的 daemon 不认这三个名字、不给它们注入回连坐标,节点上起的是只会失败的空壳,
 * 所以必须 bump 让桌面触发远端升级。加法变更,不 bump PROTOCOL_VERSION。
 *
 * 0.0.25: captureFileChanges(见 v5)。
 *
 * 0.0.26: 增加 callback/attach —— 只登记回连路由、不建 SDK 会话。codex 会话
 * 的 agent 跑在另一个 daemon(官方 app-server)上,本 daemon 名下没有它的
 * session,但节点上的回连型 bundle 仍然连本 socket。旧 daemon 不认这个方法,
 * codex 会话拿不到回连坐标,那八个 bundle 起来就 exit(1)。加法变更,不 bump
 * PROTOCOL_VERSION。
 *
 * 0.0.27: 回连型 bundle 的名字校验从"精确匹配 CALLBACK_MCP_SERVERS 这 8 个
 * 写死的名字"改成"符合自定义 MCP id 的格式即可"(parseServerArg 用
 * isProxyableMcpServerName);daemon 的 withHelperCallbackEnv 判定一条
 * mcpServers 条目要不要注入回连坐标,也从"名字在名单里"改成"command/args[0]
 * 是不是我们自己那两个 bundle 路径之一"(isProxyBundleInvocation)。目的是让
 * 用户自定义的本机 MCP 以后能复用这条回连通道,不用每加一个新名字就再发一次
 * Server。旧 daemon 仍按老的精确匹配走,不认新名字,新名字的 bundle 会因为
 * 拿不到回连坐标而 exit(1)——同 0.0.24 的降级方式,所以照旧必须 bump 让桌面
 * 触发远端升级。加法变更,不 bump PROTOCOL_VERSION。
 *
 * 0.0.28: CALLBACK_MCP_SERVERS 增加 kwork_mcp —— agent 能直接增删改用户的
 * 自定义 MCP 配置(设置页 McpServerDialog 之外的第二个入口),透传回桌面执行:
 * 底层数据(custom_mcp_servers 表)只存在桌面本地 SQLite,执行节点摸不到。
 * 早于本版的 daemon 不认这个名字、不给它注入回连坐标,节点上起的是只会失败的
 * 空壳,所以必须 bump 让桌面触发远端升级。加法变更,不 bump PROTOCOL_VERSION。
 *
 * 0.0.29: 桌面能力 callTool 的回连超时从 180s / 195s 提到 570s / 585s,让
 * host_exec / host_upload 等 540s 以内的调用不再被转发层中途切断。超时在
 * daemon 与节点空壳里生效,旧 daemon 仍是 180s,所以 bump 让桌面触发远端升级。
 * 不改线上格式,不 bump PROTOCOL_VERSION。
 *
 * 0.0.31: CALLBACK_MCP_SERVERS 增加协同的 kwork_orca / orca_worker_bridge ——
 * AWB 会话开协同、派 Worker、Worker 回报 Lead 都透传回桌面执行。节点空壳只对
 * 名单里的名字做语义转发,名单外的一律当用户自定义本机 MCP 走字节隧道(桌面按
 * 自定义 MCP 找命令,找不到),所以旧空壳上协同工具面是空的,必须 bump。加法变更,
 * 不 bump PROTOCOL_VERSION。
 *
 * 0.0.34: 协同控制面 server 改名 kwork_orca。旧空壳的 CALLBACK_MCP_SERVERS
 * 不认新名字,会把它当自定义本机 MCP 走字节隧道,所以必须 bump。
 *
 * v6: 增加 subagent/model-access 反向请求(daemon 在 Agent/Task PreToolUse 时
 * 查询 desktop 当前账号与路由下的模型准入)。**这条本身是纯加法**:daemon 只有
 * `onSubagentModelAccessRequest` 时才发起,旧桌面不认这个方法会以 UNKNOWN_METHOD
 * 拒绝,daemon 的 SessionRegistry 早已把这类失败捕获降级成 `{ status: 'unknown' }`
 * (不拦截 —— 与 v0.0.29 之前 OAUTH_REFRESH 的降级同款,见该方法注释),因此
 * bump 到这里**不是因为不兼容**,只是给这批新增的 desktop 与 daemon 一个共同的
 * "我已经知道 subagent/model-access 这件事"的版本坐标,方便后续排障按版本号
 * 反查能力矩阵。
 *
 * 协商规则见 {@link MIN_COMPATIBLE_PROTOCOL_VERSION}:v5 桌面连 v6 节点、v6
 * 桌面连 v5 节点都必须继续工作 —— 执行节点镜像随 Server 发布重建,与桌面应用的
 * 灰度升级节奏不同步,任何一侧短暂落后都不能让会话直接起不来(手册「已知的坑」
 * 17c9604c2:照抄协议版本号会让 AWB 会话起不来)。只有真正破坏线上帧格式的改动
 * (v1〜v5 历史上的 toolGuards / captureFileChanges 那一类)才提升
 * MIN_COMPATIBLE_PROTOCOL_VERSION 强制拒绝旧对端;本条不属于这一类。
 */
export const PROTOCOL_VERSION = 6 as const;

/**
 * 握手能接受的最低对端协议版本(闭区间下限,上限恒为 {@link PROTOCOL_VERSION})。
 *
 * v1〜v5 的每一次 bump 都对应一次**执行边界**变化(toolGuards 权限收紧 /
 * captureFileChanges 等),旧对端会静默按旧语义运行、造成安全或功能倒退,因此
 * 历史上这里一直是与 PROTOCOL_VERSION 相等的严格匹配。v6 的 subagent/model-access
 * 是可降级的加法(见上),不需要这条硬门槛,所以从 v6 起下限维持在 5、只随未来
 * 真正不兼容的改动才继续上调 —— 而不是每次 PROTOCOL_VERSION += 1 就跟着 += 1。
 */
export const MIN_COMPATIBLE_PROTOCOL_VERSION = 5 as const;

/**
 * cc-mgr bundle 版本号 — 手动 bump。
 *
 * 只在 cc-mgr 功能/协议有实质变化时递增。不随 SDK patch / esbuild 版本 /
 * 无关依赖变化而变。desktop 用这个（而非 bundle sha256）判断远端 daemon
 * 是否需要 upgrade,避免无关的 pnpm install 触发全量远端重装。
 */
export const CC_MGR_BUNDLE_VERSION = '0.0.34' as const;

/**
 * 桌面能力 MCP 回连超时。listTools 是每轮开始必做的握手,桌面一抖不能把
 * 已经生成完的回复当人质;callTool 才是真的开网页 / 跑本机命令。
 *
 * 三层必须 listTools 短、callTool 长,且 bundle 略长于 daemon:
 *   desktop connect/listTools 5s;工具自身上限(host_exec / host_upload 等)540s
 *     < desktop 内存 MCP 客户端 callTool 570s(SDK 默认 60s,必须显式给)
 *     ≤ daemon → desktop reverse-RPC(listTools 5s / callTool 570s)
 *       < bundle → daemon(listTools 8s / callTool 585s)
 *         < Claude / Codex 单次 MCP 工具调用上限 10min
 */
export const MCP_PROXY_LIST_TOOLS_TIMEOUT_MS = 5_000;
export const MCP_PROXY_CALL_TOOL_TIMEOUT_MS = 570_000;
export const MCP_PROXY_LIST_TOOLS_FORWARD_TIMEOUT_MS = 8_000;
export const MCP_PROXY_CALL_TOOL_FORWARD_TIMEOUT_MS = 585_000;

/**
 * daemon → 桌面的合成事件类型(走 query/event,混在 SDK 消息流里)。
 *
 * FILE_PREIMAGE: 写文件工具执行前 daemon 就地读到的原文,桌面据此算 diff。
 * OPAQUE_WRITE: Bash / MCP 工具跑过了,文件系统影响不可预知,卡片标"可能有遗漏"。
 *
 * 桌面 forward loop 消费后直接丢弃,不进翻译层、不进 chat。
 */
export const FILE_PREIMAGE_EVENT = 'x-kwork-file-preimage' as const;
export const OPAQUE_WRITE_EVENT = 'x-kwork-opaque-write' as const;

export interface FilePreimageEventData {
  /** 工具入参里的原始路径(可能是绝对路径或 cwd 相对路径)。 */
  path: string;
  exists?: boolean;
  text?: string;
  /** 超过单文件上限,没读。 */
  tooLarge?: boolean;
  /** 读失败的 errno / 描述。 */
  error?: string;
}

export type RpcId = number;

export interface RpcError {
  code: RpcErrorCode;
  message: string;
  /** Optional structured details — e.g. install log tail. */
  data?: unknown;
}

/**
 * `RpcErrorCode` 里额度那一档的字面量。AWB Server(Python)按同一个字符串发帧,
 * 桌面按它识别「这条是额度拒发」——两侧都不要再各写一份字面量。
 */
export const QUOTA_EXCEEDED_ERROR_CODE = 'QUOTA_EXCEEDED';

export type RpcErrorCode =
  | 'INVALID_PROTOCOL_VERSION'
  | 'UNKNOWN_METHOD'
  | 'INVALID_PARAMS'
  | 'NOT_INITIALIZED'
  | 'SESSION_NOT_FOUND'
  | 'SESSION_ALREADY_EXISTS'
  /** forceful kill 终止窗口 (inputQueue 已 end, consume loop 未退出) — 可重试。 */
  | 'SESSION_KILL_PENDING'
  /** kill + close 升级后 consume loop 仍未退出 (daemon 病态) — 需重启 daemon。 */
  | 'SESSION_KILL_TIMEOUT'
  | 'SDK_ERROR'
  /**
   * 账号在当前 5 小时档的 token 额度已用尽,AWB Server 在 cc-mgr 桥上拦下了
   * query/start / query/send —— daemon 不会收到这条请求。message 是给用户看的
   * 中文说明(含已用量、上限和重置时间),桌面直接原样展示。
   */
  | 'QUOTA_EXCEEDED'
  | 'INTERNAL';

export interface RpcRequest<P = unknown> {
  type: 'request';
  id: RpcId;
  method: string;
  params: P;
}

export interface RpcResponse<R = unknown> {
  type: 'response';
  id: RpcId;
  result?: R;
  error?: RpcError;
}

export interface RpcNotification<P = unknown> {
  type: 'notification';
  method: string;
  params: P;
}

export type RpcMessage = RpcRequest | RpcResponse | RpcNotification;

/* ============================== Method names ============================== */

/**
 * client → manager methods. Names are namespaced so we can group later.
 * Keep alphabetical inside each namespace.
 */
export const METHODS = {
  // Lifecycle / handshake
  PROTOCOL_HELLO: 'protocol/hello',

  // Query (1:1 with SDK Query object lifecycle)
  QUERY_START: 'query/start',
  QUERY_SEND: 'query/send',
  QUERY_SET_MODEL: 'query/setModel',
  QUERY_SET_PERMISSION_MODE: 'query/setPermissionMode',
  QUERY_APPLY_FLAG_SETTINGS: 'query/applyFlagSettings',
  QUERY_GET_CONTEXT_USAGE: 'query/getContextUsage',
  QUERY_INTERRUPT: 'query/interrupt',
  QUERY_STOP_TASK: 'query/stopTask',
  QUERY_REWIND_FILES: 'query/rewindFiles',
  QUERY_CLOSE: 'query/close',

  // Session (manager-level — list / attach / kill independent of Query lifecycle)
  SESSION_ATTACH: 'session/attach',
  SESSION_LIST: 'session/list',
  SESSION_KILL: 'session/kill',
  /** AWB 节点专用:账号额度用完时停掉这个会话正在跑的轮次和后台任务(见 SessionQuotaStopParams)。 */
  SESSION_QUOTA_STOP: 'session/quotaStop',

  /**
   * kwork_issue 的 submit_feedback 转发入口。调用方不是 desktop, 而是节点上
   * 的 helper bundle (SDK 以 stdio 拉起的 MCP 子进程) —— 它连同一个 unix socket,
   * 把工具入参交给 daemon, daemon 按 sessionId 找到 attached desktop 再
   * reverse-RPC 出去 (SERVER_METHODS.ISSUE_SUBMIT)。
   *
   * 为什么要绕这一圈: /issue 的确认卡、脱敏、客户端版本/OS/界面语言全部只存在于
   * 桌面, 节点上执行不了。bundle 只是让模型「看得见这个工具」的壳。
   */
  ISSUE_SUBMIT: 'issue/submit',

  /**
   * 桌面能力 MCP 的透传入口(当前:kwork_browser)。调用方同样是节点上的 bundle,
   * 但它比 helper 更彻底 —— 连工具面都不知道:listTools / callTool 原样转给
   * daemon, daemon 找到 attached desktop 再 reverse-RPC, 由桌面的进程内 MCP
   * server 真正执行(操作用户本机的 Chrome)。
   *
   * 为什么要绕这一圈: 浏览器、登录态、屏幕都在用户的电脑上, 节点上没有。
   * 透传而不是重新声明 schema, 是为了让工具面只有桌面一个事实源。
   */
  MCP_PROXY: 'mcpProxy/call',

  /**
   * 用户自定义本机 MCP 的原样字节隧道入口(见 {@link McpStreamParams})。调用方
   * 同样是节点上的纯壳,但这条通道只搬运一行行原始 MCP JSON-RPC 消息,不解释
   * 语义 —— 因为壳这次代理的不是 Kwork 自己写的固定几个能力,是用户随便配
   * 的任意本机命令,协议里用了什么消息类型壳无从预判,只能整条搬。
   */
  MCP_STREAM: 'mcpStream/call',

  /**
   * 只登记回连路由的 attach —— 给「agent 不跑在本 daemon 上」的会话用。
   *
   * `session/attach` 要求 registry 里有一个由 query/start 建出来的 SDK 会话;
   * codex 会话的 agent 跑在官方 app-server 里,本 daemon 名下没有它。但节点上
   * 那些回连型 bundle 仍然是连本 socket 的(它们只认 CC_MGR_SOCK),所以 daemon
   * 还是要能按 sessionId 找到桌面。这个方法就补这一件事:把调用方这条连接登记
   * 成该 sessionId 的 attached desktop,不碰 registry、不建会话、不发 query 事件。
   *
   * 返回值带上 bundle 需要的整份 env —— 回连坐标只有 daemon 同时知道(socket
   * 路径是它自己 listen 的那个),Claude 那边由 daemon 直接注入子进程 env,codex
   * 那边没有 daemon 在链路里,只能由桌面写进 ThreadStartParams.config,所以这里
   * 把同一份 env 交出去。两条路径共用 buildCallbackEnv,不会各写一份。
   *
   * 断开即失效:socket 关闭时 onClientDisconnected 会清掉这条连接名下的所有
   * 路由,不需要显式 detach。
   */
  CALLBACK_ATTACH: 'callback/attach',
} as const;

export type MethodName = (typeof METHODS)[keyof typeof METHODS];

/** `callback/attach` 入参。 */
export interface CallbackAttachParams {
  sessionId: string;
}

/** `callback/attach` 结果:节点上回连型 bundle 需要的完整子进程 env。 */
export interface CallbackAttachResult {
  env: Record<string, string>;
}

/**
 * manager → client notification names.
 */
export const NOTIFICATIONS = {
  /** SDK message event for a session. Carries seq for replay ordering. */
  QUERY_EVENT: 'query/event',
  /** Authoritative SDK context usage observed after a completed turn. */
  QUERY_CONTEXT_USAGE: 'query/contextUsage',
  /** A session has been closed (terminal). */
  SESSION_CLOSED: 'session/closed',
  /** Current attach has been replaced by another client (single-attach policy). */
  CLIENT_REPLACED: 'client/replaced',
} as const;

/**
 * manager → client request methods (reverse-request: server asks, client responds).
 *
 * Used for bi-directional interactions that need a response from the desktop:
 * permission approval, ask-user-question, plan review, etc.
 */
export const SERVER_METHODS = {
  /** SDK's canUseTool fired — daemon needs desktop to approve/deny a tool use. */
  APPROVAL_REQUEST: 'approval/request',
  /**
   * SDK's getOAuthToken fired — remote cc hit a 401 on its subscription OAuth
   * token and the daemon needs desktop to mint a fresh one
   * (auth.getFreshSubscriptionToken). Additive (protocol version unchanged):
   * old desktops answer UNKNOWN_METHOD → daemon returns null to the SDK,
   * degrading to the pre-refresh behavior (session surfaces the auth error).
   */
  OAUTH_REFRESH: 'oauth/refresh',
  /**
   * Agent/Task 的 PreToolUse 向 desktop 查询当前账号与路由下的实时模型准入状态。
   * Additive:旧桌面不认这个方法 → UNKNOWN_METHOD → registry 的 catch 落成
   * `{ status: 'unknown' }`(不拦截),与 OAUTH_REFRESH 同款降级,不需要硬性协议门槛。
   */
  SUBAGENT_MODEL_ACCESS: 'subagent/model-access',
  /**
   * 节点上的 helper bundle 调了 submit_feedback —— daemon 把整形后的入参转给
   * desktop, desktop 走它自己的 IssueConfirmBridge 弹确认卡, 用户确认后由
   * desktop 提交并回传结果。daemon 全程不碰内容。
   */
  ISSUE_SUBMIT: 'issue/submit',
  /**
   * 节点上的能力 bundle(kwork_browser)收到 listTools / callTool —— daemon 原样
   * 转给 desktop, desktop 用进程内的同名 MCP server 实际执行并回传结果。
   * daemon 全程不解释 payload。
   */
  MCP_PROXY: 'mcpProxy/call',
  /**
   * 用户自定义本机 MCP 的原样字节隧道 —— daemon 原样转给 desktop, desktop
   * 真正 spawn 用户配置的本机命令, push 写子进程 stdin、pull 读子进程 stdout
   * 的下一行。daemon 全程不解释内容。
   */
  MCP_STREAM: 'mcpStream/call',
} as const;

export type ServerMethodName = (typeof SERVER_METHODS)[keyof typeof SERVER_METHODS];

export type NotificationName = (typeof NOTIFICATIONS)[keyof typeof NOTIFICATIONS];

/* ============================== Param shapes ============================== */

export interface HelloParams {
  protocolVersion: number;
  /** Optional client identifier (logs / debugging). */
  clientId?: string;
}

export interface HelloResult {
  protocolVersion: number;
  /** Manager build / git SHA, surfaced for diagnostics. */
  managerVersion?: string;
}

/**
 * Subset of SDK options we forward. canUseTool is handled via bi-directional
 * RPC (SERVER_METHODS.APPROVAL_REQUEST). Hooks are not forwarded (Phase N).
 */
export interface QueryStartParams {
  sessionId: string;
  /** 执行节点验证后的产品会话归属。 */
  awbSessionId?: string;
  /**
   * Resume an existing SDK session by its UUID (the SDK's internal session_id,
   * NOT our manager sessionId). Optional.
   */
  resumeSdkSessionId?: string;
  cwd: string;
  model: string;
  env: Record<string, string>;
  /**
   * MCP servers — only stdio/sse/http transport configs are accepted.
   * In-process MCP (`McpSdkServerConfigWithInstance`) is rejected because
   * `instance` is a non-serializable McpServer object.
   */
  mcpServers?: Record<string, McpServerStdioConfig | McpServerSseConfig | McpServerHttpConfig>;
  /** Permission mode forwarded to SDK. Desktop passes through user's selection. */
  permissionMode?: 'default' | 'acceptEdits' | 'plan' | 'auto' | 'bypassPermissions';
  /**
   * ChatInput 权限档,含 SDK 没有的 `ask`。Ask 与 Auto 在 MCP 会话里都会把
   * permissionMode 映射成 default,daemon 必须靠这个字段区分 Ask 弹窗和静默放行。
   */
  hostPermissionMode?: 'ask' | 'default' | 'acceptEdits' | 'plan' | 'auto' | 'bypassPermissions';
  /** Server-owned conversations wait for question and plan replies until cancelled or disconnected. */
  interactive?: boolean;
  /** SDK options.systemPrompt — string or { type: 'preset', preset: 'claude_code', append? }. */
  systemPrompt?: unknown;
  /** SDK options.additionalDirectories. */
  additionalDirectories?: string[];
  /** SDK options.allowedTools / disallowedTools. */
  allowedTools?: string[];
  disallowedTools?: string[];
  /**
   * daemon canUseTool 在 reverse-RPC 之前直接 allow 的工具名。
   * 桌面策略已是整站可信(浏览器 / 电脑自动化 / helper 提交),不要再为它们付 120s 审批回连。
   * 不要把 kwork_ssh 的 call_tool 放进来。
   */
  mcpSkipApprovalTools?: string[];
  /**
   * 仅 Ask / Plan 才回连审批的工具名(本机 host_exec)。其它档位与 skip 名单同款短路。
   * 未传 hostPermissionMode 的旧桌面 fail-closed:这些工具仍走 reverse-RPC。
   */
  mcpAskModeTools?: string[];
  /** SDK options.tools (preset). */
  tools?: unknown;
  /**
   * Host-owned, daemon-enforced tool routing guards.
   *
   * These are materialized as in-process PreToolUse hooks on the remote
   * machine. Keeping them outside `extraOptions` prevents remote user/project
   * permission allow rules (or bypassPermissions) from silently skipping the
   * host's capability-source choice.
   */
  toolGuards?: QueryToolGuard[];
  /**
   * 让 daemon 在写文件工具执行前就地读一份 preimage,随合成事件回传桌面。
   *
   * 桌面侧的"已更改 N 个文件"卡片需要改前内容。本地会话由 PreToolUse hook 同步
   * 取,远端会话拿不到 hook(回调不可序列化),隔着网络事后追读会输给节点上的写盘,
   * 于是整张卡片消失。改由 daemon 在同一台机器上按 hook 顺序取,不存在竞态。
   */
  captureFileChanges?: boolean;
  /** Any extra SDK options we want to pass through verbatim. */
  extraOptions?: Record<string, unknown>;
  /**
   * Claude SDK file checkpointing. Without this, rewindFiles() reports
   * "no checkpoint". Passed through extraOptions into the daemon SDK.
   */
  enableFileCheckpointing?: boolean;
  /**
   * Rewind rebuild: resume the SDK transcript at this assistant uuid.
   * Combined with forkSession on the next query/start after query/close.
   */
  resumeSessionAt?: string;
  /** Rewind rebuild: fork a new SDK session from resumeSessionAt. */
  forkSession?: boolean;
}

export interface QueryToolGuard {
  /** Exact SDK tool name for root-only guards, or a tool-name prefix otherwise. */
  toolNamePrefix: string;
  /** Exact harness-owned MCP server id before Claude normalizes punctuation. */
  sourceServerId?: string;
  invocation: 'auto' | 'explicit-only' | 'disabled' | 'root-only';
  /** Explicit command tokens that select this source for the active turn. */
  explicitSelectors?: string[];
  /** Optional user-facing denial reason returned by the PreToolUse hook. */
  denialMessage?: string;
}

export interface QueryStartResult {
  sessionId: string;
  /** Confirmed SDK mode; null until observed, never inferred from requested options. */
  executionPlanMode: boolean | null;
  /** SDK-assigned session UUID once the first message arrives. May be empty initially. */
  sdkSessionId?: string;
}

/** `subagent/model-access` 入参(daemon → desktop reverse-request)。 */
export interface SubagentModelAccessParams {
  sessionId: string;
  /** 已按 CLAUDE_CODE_SUBAGENT_MODEL 优先级及 [1m] 后缀归一化。 */
  model: string;
}

export interface SubagentModelAccessResult {
  status: 'allowed' | 'denied' | 'unknown';
  reason?: string;
}

/** Identity of an SDK user message, shared by the send client and manager receipt. */
export function readClaudeInputUuid(message: unknown): string | null {
  if (typeof message !== 'object' || message === null || Array.isArray(message)) return null;
  const { type, uuid } = message as { type?: unknown; uuid?: unknown };
  return type === 'user' && typeof uuid === 'string' && uuid.length > 0 && uuid.length <= 128 ? uuid : null;
}

export interface QuerySendParams {
  sessionId: string;
  /**
   * The SDKUserMessage envelope verbatim. Manager pushes this into the
   * SDK's inputQueue → streamInput consumer.
   */
  message: unknown;
}

export interface QuerySetModelParams {
  sessionId: string;
  model: string;
}

export interface QuerySetPermissionModeParams {
  sessionId: string;
  mode: 'default' | 'acceptEdits' | 'plan' | 'auto' | 'bypassPermissions';
  /** 与 QueryStartParams.hostPermissionMode 相同,切档时同步。 */
  hostPermissionMode?: 'ask' | 'default' | 'acceptEdits' | 'plan' | 'auto' | 'bypassPermissions';
}

export interface QueryApplyFlagSettingsParams {
  sessionId: string;
  settings: Record<string, unknown>;
}

export interface QueryGetContextUsageParams {
  sessionId: string;
}

export interface QueryInterruptParams {
  sessionId: string;
}

/** query/stopTask — 停止会话内单个后台任务(SDK Query.stopTask 透传)。 */
export interface QueryStopTaskParams {
  sessionId: string;
  /** SDK task_notification 事件里的 task id。 */
  taskId: string;
}

/** query/rewindFiles — SDK Query.rewindFiles 透传(dryRun 预览或真回滚工作区文件)。 */
export interface QueryRewindFilesParams {
  sessionId: string;
  /** User message uuid the SDK used as the file-checkpoint snapshot id. */
  userUuid: string;
  /** true = 只问会动哪些文件; false / 缺省 = 立刻回滚。 */
  dryRun?: boolean;
}

export interface QueryRewindFilesResult {
  canRewind: boolean;
  error?: string;
  filesChanged?: string[];
  insertions?: number;
  deletions?: number;
}

export interface QueryCloseParams {
  sessionId: string;
}

export interface SessionAttachParams {
  sessionId: string;
  awbSessionId?: string;
  /** If set, manager replays events with seq > sinceSeq before switching to live. */
  sinceSeq?: number;
}

export interface SessionAttachResult {
  sessionId: string;
  /** Current confirmed SDK mode, independent of historical event replay. */
  executionPlanMode: boolean | null;
  /** Highest seq currently buffered. Client should update its sinceSeq to this. */
  currentSeq: number;
  /** Whether the underlying Query is still alive (false = session has exited). */
  alive: boolean;
  /** True when the retained ring buffer could not cover the requested sinceSeq. */
  replayLossy: boolean;
  /** UUID of the most recent SDK input accepted by this live session. */
  lastAcceptedInputUuid: string | null;
  /** Latest authoritative SDK context usage, independent of event replay. */
  contextUsage?: ContextUsageSnapshot;
}

export interface SessionListParams {
  /** Empty for now. */
}

export interface SessionListEntry {
  sessionId: string;
  sdkSessionId?: string;
  cwd: string;
  model: string;
  /** seq of latest buffered event. */
  lastSeq: number;
  /** Whether the underlying Query is still alive. */
  alive: boolean;
  /** ISO timestamp when manager created this session. */
  startedAt: string;
  /** ISO timestamp of last event. */
  lastEventAt: string | null;
  /**
   * Epoch ms of last send / SDK event。节点侧跨引擎会话回收用它做 LRU 排序 ——
   * ISO 的 ``lastEventAt`` 既可能为 null 又要再解析一次, 不如直接给毫秒。
   */
  lastActivityAtMs: number;
  /**
   * 是否正处在一轮里(accepted input 到 SDK result 之间)。**节点据此避免误杀**:
   * ``session/kill`` 是强杀(会 interrupt),对正在跑的一轮调用等于打断用户,所以
   * 跨引擎回收必须跳过 ``turnActive`` 的会话。
   */
  turnActive: boolean;
  /** kill 窗口内(已标 killing、consume loop 尚未退出)也为 true。 */
  killing: boolean;
  /**
   * 还在跑的后台任务数(后台命令、后台子 agent、workflow、Monitor)。这一轮已经收尾,
   * 但任务结束时 CLI 会自己把 agent 叫起来接着干 —— 节点回收据此不把它当空闲会话杀掉。
   */
  backgroundTasks: number;
}

export interface SessionListResult {
  sessions: SessionListEntry[];
}

export interface SessionKillParams {
  sessionId: string;
}

/**
 * 额度叫停。正在跑的这一轮被打断,并以一条额度错误收尾:结果前插一条合成的
 * assistant 错误信封(`error: 'awb_quota_exceeded'`,带 {@link AWB_QUOTA_STOP_FIELD}),
 * 结果本身标成 is_error。后台任务逐个 stopTask。会话保留,额度恢复后照常续聊。
 */
export interface SessionQuotaStopParams {
  sessionId: string;
  /** 给用户看的中文说明(已用量、上限、重置时间)。 */
  message: string;
  /** 这一档的重置时刻(unix ms);Server 拿不到重置点时为 null。 */
  resetAt: number | null;
}

export interface SessionQuotaStopResult {
  /** false = 会话空闲、没有后台任务,什么都没停。 */
  stopped: boolean;
}

/**
 * 合成错误信封上的字段名:`{ code: 'QUOTA_EXCEEDED', resetAt: number | null }`。
 * maker-core 的 claude-code translator 按同一个字面量识别「这是 Kwork 额度叫停」。
 */
export const AWB_QUOTA_STOP_FIELD = 'awb_quota';

/* ============================== Server → Client request shapes ============================== */

/**
 * Approval request — daemon's SDK canUseTool callback fired, needs desktop to
 * approve/deny. Maps to the same InteractionRequest kinds in maker-core:
 * 'permission' | 'ask_user_question' | 'plan_review'.
 */
export interface ApprovalRequestParams {
  sessionId: string;
  /** Unique request ID (SDK's toolUseID). Used to correlate response. */
  requestId: string;
  /** Interaction kind — matches maker-core InteractionRequest.kind. */
  kind: 'permission' | 'ask_user_question' | 'plan_review';
  /** Tool name (for 'permission' kind). */
  toolName?: string;
  /** Tool input (for 'permission' kind). */
  input?: Record<string, unknown>;
  /** Display title (for 'permission' kind). */
  title?: string;
  /** Display name override (for 'permission' kind). */
  displayName?: string;
  /** Description (for 'permission' kind). */
  description?: string;
  /** Permission suggestions (for 'permission' kind). */
  suggestions?: unknown[];
  /** Metadata (for 'permission' kind). */
  metadata?: Record<string, unknown>;
  /** Questions (for 'ask_user_question' kind). */
  questions?: unknown[];
  /** Plan text (for 'plan_review' kind). */
  plan?: string;
  /** Plan file path (for 'plan_review' kind). */
  planFilePath?: string;
}

/**
 * OAuth refresh request — daemon's SDK getOAuthToken callback fired (remote cc
 * got a 401 on the spawn-time subscription token). Desktop should return a
 * fresh access token, or null when refresh is impossible (logged out, refresh
 * token revoked) — the SDK then surfaces the auth error to the session.
 */
export interface OAuthRefreshParams {
  /**
   * Session asking for the refresh. Desktop's credential store is the source
   * of truth for SSH/remote; AWB-hosted daemons pass staleToken so the Node
   * loopback refresher can skip a rotation when the store already moved on.
   */
  sessionId: string;
  /** Access token that just hit 401. Additive; old desktops ignore it. */
  staleToken?: string;
}

export interface OAuthRefreshResult {
  /** Fresh subscription access token, or null when refresh failed. */
  token: string | null;
}

/**
 * helper bundle → daemon → desktop 的 submit_feedback 入参。agent 只填这三个
 * 字段;客户端版本 / OS / 界面语言 / 提交身份都由 desktop 在确认卡侧补齐,
 * 中间这两跳不得改写内容。
 */
/**
 * helper bundle 的 MCP server 名。desktop 按这个名字注入 stdio 配置, daemon 按
 * 这个名字给它注入回连坐标 —— 两边必须同名, 所以只留这一个常量。
 */
export const KWORK_ISSUE_MCP_SERVER = 'kwork_issue';
/** bundle 从 env 读回连坐标: daemon 的 unix socket 与本会话 id。 */
export const KWORK_HELPER_SOCK_ENV = 'CC_MGR_SOCK';
export const KWORK_HELPER_SESSION_ENV = 'CC_MGR_SESSION_ID';

/**
 * 浏览器自动化 bundle 的 MCP server 名。必须与本机会话逐字同名 —— 工具全名
 * (`mcp__kwork_browser__call_tool`)进权限规则和提示词, 换名字等于换了一套工具。
 */
export const KWORK_BROWSER_MCP_SERVER = 'kwork_browser';

/**
 * 直接操作电脑(CUA)的 MCP server 名。同样必须与本机会话逐字同名 —— 而且这项
 * 能力本身就只可能在桌面执行:节点上没有屏幕、没有鼠标、也没有辅助功能授权。
 */
export const KWORK_COMPUTER_MCP_SERVER = 'kwork_computer';

/**
 * 在用户本机执行命令的 MCP server 名。与上面两个不同,它在本机会话里没有同名
 * 对应物(本机会话的 Claude 本来就跑在用户机器上,用 Bash 即可),所以取
 * kwork_ 前缀,与 kwork_ssh / kwork_issue 一致。
 */
export const KWORK_HOST_MCP_SERVER = 'kwork_host';

/**
 * Kwork 记忆的 MCP server 名。与本机会话逐字同名。AWB 会话的记忆存在 Server 上
 * (operator 的 state/maker-memory), 由节点上的 kwork-memory bundle 直接读写;
 * 只有 session_search 搜的是桌面本机的聊天记录, 经回连交给桌面执行。
 */
export const KWORK_MEMORY_MCP_SERVER = 'kwork_memory';

/** 节点记忆 bundle 的部署路径(`deploy/docker/Dockerfile*` COPY 到这里)。 */
export const KWORK_MEMORY_BUNDLE_PATH = '/opt/awb/cc-mgr/kwork-memory.cjs';

/**
 * 自动化任务的 MCP server 名。任务数据与触发时钟都在桌面 SQLite, 节点上没有
 * 调度器, 只能透传回桌面执行。
 */
export const KWORK_SCHEDULER_MCP_SERVER = 'kwork_scheduler';

/**
 * 会话自省 / 历史查询的 MCP server 名。会话与消息全在桌面 SQLite, 与 agent
 * 跑在哪台机器无关。
 */
export const KWORK_HELPER_MCP_SERVER = 'kwork_helper';

/**
 * 文档生成的 MCP server 名。渲染在桌面完成(节点镜像没有字体与 PDF 栈),
 * 产物再经 fsBridge 传回 AWB 工作区。
 */
export const KWORK_DOCS_MCP_SERVER = 'kwork_docs';

/**
 * 自定义 MCP 管理的 MCP server 名。让 agent 能直接增删改用户的自定义 MCP 配置
 * (设置页 McpServerDialog 之外的第二个入口)。底层数据(custom_mcp_servers 表)
 * 只在桌面本地 SQLite,节点上没有,只能透传回桌面执行。
 */
export const KWORK_MCP_MANAGEMENT_MCP_SERVER = 'kwork_mcp';

/** 协同(Orca)的两个 server 名:Lead 控制面与 Worker 回报通道。 */
export const ORCA_CONTROL_MCP_SERVER = 'kwork_orca';
export const ORCA_WORKER_BRIDGE_MCP_SERVER = 'orca_worker_bridge';

/**
 * 回连型 bundle 的 MCP server 名集合。daemon 按这个名单注入回连坐标 env
 * (socket + sessionId), desktop 按同一名单注入 stdio 配置。加新能力只改这里。
 */
export const CALLBACK_MCP_SERVERS: readonly string[] = [
  KWORK_ISSUE_MCP_SERVER,
  KWORK_BROWSER_MCP_SERVER,
  KWORK_COMPUTER_MCP_SERVER,
  KWORK_HOST_MCP_SERVER,
  KWORK_SCHEDULER_MCP_SERVER,
  KWORK_HELPER_MCP_SERVER,
  KWORK_DOCS_MCP_SERVER,
  KWORK_MCP_MANAGEMENT_MCP_SERVER,
  ORCA_CONTROL_MCP_SERVER,
  ORCA_WORKER_BRIDGE_MCP_SERVER,
];

/**
 * 回连型代理 bundle 在执行节点镜像里的部署路径(`deploy/docker/Dockerfile*`
 * COPY 到这里)。桌面按 `[BUNDLE_PATH, '--server', name]` 拼 stdio 配置;daemon
 * 用这个路径识别"这是一次回连型调用"(见 {@link isProxyBundleInvocation}),
 * 不依赖 server 名字本身在不在某个写死的名单里 —— 这样用户自定义的本机 MCP
 * 也能复用这条通道,不用每加一个新名字就再发一次 Server。
 */
export const KWORK_PROXY_BUNDLE_PATH = '/opt/awb/cc-mgr/kwork-mcp-proxy.cjs';

/**
 * kwork_issue 专用 bundle 的部署路径。它不走能力型代理(不认 `--server`,
 * 节点侧 bundle 自己转发确认卡),但同样需要回连坐标去连 daemon socket,所以
 * {@link isProxyBundleInvocation} 把这条路径也认作"需要注入回连坐标"。
 */
export const KWORK_HELPER_BUNDLE_PATH = '/opt/awb/cc-mgr/kwork-helper.cjs';

/**
 * 自定义 MCP id 的合法格式。与桌面 custom-mcp-store 的 `CUSTOM_MCP_ID_RE`
 * 必须是同一份规则 —— 那边校验用户输入能不能存进去,这里校验节点侧收到的
 * `--server` 值像不像一个合法 id,两处一旦漂了,用户存得进去的 id 节点这边
 * 可能反而拒收。
 */
export const PROXYABLE_MCP_SERVER_NAME_RE = /^[a-z0-9_-]{1,40}$/;

/**
 * 名字是否可能是一次合法的回连型 MCP 调用(内置 8 个能力 + 用户自定义本机 MCP
 * 共用同一条校验)。这里只做形状校验、不做身份校验 —— 是否真的存在这个
 * server,由桌面侧现查真实注册表决定;节点侧的调用方(纯壳 bundle 自身)没有
 * 数据库,也不需要预先知道用户配了哪些自定义 MCP,早失败好过起一个连不上
 * daemon 的死壳。
 */
export function isProxyableMcpServerName(name: string): boolean {
  return PROXYABLE_MCP_SERVER_NAME_RE.test(name);
}

/**
 * 一条 mcpServers 条目是否是"调用我们自己那两个回连型 bundle 之一"的 stdio
 * 配置 —— 按 `command`/`args[0]` 这个**调用形状**判定,不看 server 名字本身
 * 在不在某个写死的名单里。daemon 的 withHelperCallbackEnv 用它决定要不要给
 * 这条条目注入回连坐标(socket + sessionId)。
 *
 * 只认这两条固定路径,不认 kwork_ssh(`kwork-ssh.cjs`)—— 它管自己的
 * SSH 凭证,不连 daemon socket,不该被塞进 CC_MGR_SOCK/CC_MGR_SESSION_ID。
 * 判定与 server 名字解耦之后,新增能力(含用户自定义本机 MCP,一律走
 * KWORK_PROXY_BUNDLE_PATH)不需要节点侧的 daemon 跟着改代码、重新发版。
 */
export function isProxyBundleInvocation(cfg: unknown): boolean {
  if (!cfg || typeof cfg !== 'object') return false;
  const c = cfg as { command?: unknown; args?: unknown };
  if (c.command !== 'node') return false;
  if (!Array.isArray(c.args)) return false;
  const bundlePath = c.args[0];
  return bundlePath === KWORK_PROXY_BUNDLE_PATH || bundlePath === KWORK_HELPER_BUNDLE_PATH;
}

/**
 * 是不是一次节点记忆 bundle 调用。它自己读写 Server 上的记忆, 回连坐标只给
 * session_search 用 —— 拿不到坐标时照常保留, 只是少了 session_search, 所以不并进
 * {@link isProxyBundleInvocation}(那边拿不到坐标会整条摘掉)。
 */
export function isMemoryBundleInvocation(cfg: unknown): boolean {
  if (!cfg || typeof cfg !== 'object') return false;
  const c = cfg as { command?: unknown; args?: unknown };
  return c.command === 'node' && Array.isArray(c.args) && c.args.includes(KWORK_MEMORY_BUNDLE_PATH);
}

/** MCP 透传支持的两种操作 —— 就是 MCP 自身的 tools/list 与 tools/call。 */
export type McpProxyOp = 'listTools' | 'callTool';

/** daemon → desktop reverse-RPC 超时。listTools 必须短,否则闲聊会被桌面抖动卡死。 */
export function mcpProxyDesktopTimeoutMs(op: McpProxyOp): number {
  return op === 'listTools' ? MCP_PROXY_LIST_TOOLS_TIMEOUT_MS : MCP_PROXY_CALL_TOOL_TIMEOUT_MS;
}

/** 节点空壳 → daemon 超时,略长于 {@link mcpProxyDesktopTimeoutMs},让 daemon 的结构化错误先回来。 */
export function mcpProxyForwardTimeoutMs(op: McpProxyOp): number {
  return op === 'listTools'
    ? MCP_PROXY_LIST_TOOLS_FORWARD_TIMEOUT_MS
    : MCP_PROXY_CALL_TOOL_FORWARD_TIMEOUT_MS;
}

export interface McpProxyParams {
  sessionId: string;
  /** 目标 MCP server 名(桌面按名字找进程内实例),当前只有 kwork_browser。 */
  server: string;
  op: McpProxyOp;
  /** MCP 请求 params 原样透传;listTools 通常为空。 */
  params?: unknown;
}

/**
 * 透传结果。payload 是 MCP 的 ListToolsResult / CallToolResult 原样内容 ——
 * daemon 与 bundle 都不解释它, 只有桌面和模型两端认识。
 *
 * 失败一律结构化返回, 不抛:bundle 要把 errorCode 转成模型看得懂的文本,
 * 挂起或通用超时对模型毫无信息量。
 */
export type McpProxyResult =
  | { ok: true; payload: unknown }
  | {
      ok: false;
      errorCode:
        /** 桌面没连上 / 没注册处理器 / daemon socket 不可用。 */
        | 'HOST_NOT_READY'
        /** 桌面在, 但这个能力当前是关的(设置里的开关)。 */
        | 'CAPABILITY_DISABLED'
        /** 桌面执行时抛了。 */
        | 'CALL_FAILED';
      message: string;
    };

/**
 * 原样字节隧道(用户自定义本机 MCP 专用)。与 {@link McpProxyOp} 的
 * listTools/callTool 语义转发不同 —— 这里 daemon 和纯壳都不解释内容,只搬运
 * MCP 协议原始的一行 JSON-RPC 消息,换来完整协议保真度(resources、
 * notifications、sampling 等 tools/list、tools/call 之外的消息都能passthrough),
 * 代价是节点侧多一跳"长轮询"而不是真正的推送 —— 这条通道复用已经验证过的
 * mcpProxy/call 请求-响应转发机制(forwardToDesktop),不新增连接方向。
 *
 * push:纯壳把从 stdin 读到的一整行转给桌面,写进真实子进程的 stdin。
 * pull:纯壳长轮询式地问"子进程的 stdout 有新的一行吗",没有就等到超时——
 * 超时不算错误, 纯壳立刻重新 pull, 对上层看起来就是持续在线的推送。
 */
export type McpStreamOp = 'push' | 'pull';

export interface McpStreamParams {
  sessionId: string;
  /** 用户自定义本机 MCP 的 id。 */
  server: string;
  op: McpStreamOp;
  /** push 专属:一整行 MCP JSON-RPC 消息(不含末尾换行符)。 */
  line?: string;
}

export type McpStreamResult =
  | { ok: true; op: 'push' }
  /** line === null 表示长轮询超时、没有新数据 —— 不是错误,调用方应立即重新 pull。 */
  | { ok: true; op: 'pull'; line: string | null }
  | {
      ok: false;
      errorCode:
        /** 桌面没连上 / 没注册处理器 / daemon socket 不可用。 */
        | 'HOST_NOT_READY'
        /** 桌面在, 但这个能力当前是关的。 */
        | 'CAPABILITY_DISABLED'
        /** 真实子进程已经退出(崩溃或正常退出)—— 会话结束, 纯壳应据此退出。 */
        | 'STREAM_CLOSED'
        /** 桌面执行时抛了(比如 spawn 失败)。 */
        | 'CALL_FAILED';
      message: string;
    };

/** push 应该很快(只是写一次子进程 stdin)。 */
export const MCP_STREAM_PUSH_TIMEOUT_MS = 10_000;
/**
 * pull 是长轮询,真实子进程可能正在处理一次耗时的 tool call —— 超时不代表
 * 出错,只代表"这一轮没等到,你再来一次",所以给一个适中的值:太短会让重试
 * 过于频繁,太长会让"子进程已经没了"这种情况迟迟发现不了。
 */
export const MCP_STREAM_PULL_TIMEOUT_MS = 60_000;
export const MCP_STREAM_PUSH_FORWARD_TIMEOUT_MS = 15_000;
export const MCP_STREAM_PULL_FORWARD_TIMEOUT_MS = 65_000;

export function mcpStreamDesktopTimeoutMs(op: McpStreamOp): number {
  return op === 'push' ? MCP_STREAM_PUSH_TIMEOUT_MS : MCP_STREAM_PULL_TIMEOUT_MS;
}

export function mcpStreamForwardTimeoutMs(op: McpStreamOp): number {
  return op === 'push' ? MCP_STREAM_PUSH_FORWARD_TIMEOUT_MS : MCP_STREAM_PULL_FORWARD_TIMEOUT_MS;
}

export interface IssueSubmitParams {
  sessionId: string;
  title: string;
  body: string;
  type: 'bug' | 'feature';
  /**
   * 用户已明确同意附带脱敏后的客户端相关日志。可选:老 bundle / 老 daemon 不带这个字段,
   * 桌面按未同意处理,新旧两端共存。
   */
  includeRelatedLogs?: boolean;
}

/**
 * desktop 的确认+提交结果。结构与 desktop 侧 GithubIssueSubmitResult 一致 ——
 * 它会被 bundle 原样回给 SDK, errorCode 的语义由 submit_feedback 的工具描述
 * 对模型解释 (USER_CANCELLED 不重试, CONFIRM_TIMEOUT 可重新发起, 等等)。
 */
export type IssueSubmitResult =
  | {
      ok: true;
      issueNumber: number;
      issueUrl: string;
      finalTitle: string;
      editedByUser: boolean;
      privacyRedacted?: boolean;
    }
  | {
      ok: false;
      errorCode:
        | 'USER_CANCELLED'
        | 'CONFIRM_TIMEOUT'
        | 'HOST_NOT_READY'
        | 'AUTH_NOT_READY'
        | 'NETWORK_ERROR'
        | 'SERVER_ERROR';
      message: string;
    };

/**
 * Response from desktop for an approval request.
 */
export interface ApprovalRequestResult {
  /** Decision kind — must match the request's kind. */
  kind: 'permission' | 'ask_user_question' | 'plan_review';
  /** For 'permission': 'allow' | 'deny'. */
  behavior?: 'allow' | 'deny';
  /** For 'permission': updated input if user modified. */
  updatedInput?: Record<string, unknown>;
  /** For 'permission': permission rule updates. */
  permissionUpdates?: unknown[];
  /** For 'permission'/'plan_review': denial reason. */
  reason?: string;
  /** For 'ask_user_question': user answers. */
  answers?: Record<string, string>;
  /** For 'plan_review': edited plan text. */
  editedPlan?: string;
  /** System dismissal rather than user-authored plan feedback. */
  dismissed?: boolean;
}

/* ============================== Notification shapes ============================== */

export interface QueryEventNotification {
  sessionId: string;
  /** Confirmed SDK mode at this seq; replay preserves the original snapshot. */
  executionPlanMode: boolean | null;
  /** Manager-assigned monotonic seq within the session. Used for replay. */
  seq: number;
  /** ISO timestamp when manager observed this event. */
  ts: string;
  /** SDKMessage verbatim (JSON-serializable per SDK design). */
  message: unknown;
}

export interface ContextUsageSnapshot {
  /** Monotonic per-session revision assigned after a successful SDK query. */
  revision: number;
  /** Event seq of the init or turn result that triggered this observation. */
  observedAfterSeq: number;
  /** ISO timestamp when the manager received the SDK response. */
  updatedAt: string;
  /** SDK getContextUsage result, preserved verbatim. */
  usage: unknown;
}

export interface QueryContextUsageNotification {
  sessionId: string;
  contextUsage: ContextUsageSnapshot;
}

export interface SessionClosedNotification {
  sessionId: string;
  /** Why the session ended — exit normally, killed, crashed, etc. */
  reason: 'completed' | 'closed' | 'killed' | 'error';
  /** Optional human-readable detail. */
  detail?: string;
}

export interface ClientReplacedNotification {
  sessionId: string;
  /** Always 'another-client-attached' for now — kept open for future reasons. */
  reason: 'another-client-attached';
}

/* ============================== MCP server config (cross-process safe) ============================== */

export interface McpServerStdioConfig {
  type?: 'stdio';
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface McpServerSseConfig {
  type: 'sse';
  url: string;
  headers?: Record<string, string>;
}

export interface McpServerHttpConfig {
  type: 'http';
  url: string;
  headers?: Record<string, string>;
}

/* ============================== Type guards ============================== */

export function isRpcMessage(value: unknown): value is RpcMessage {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  if (v.type === 'request') {
    return typeof v.id === 'number' && typeof v.method === 'string';
  }
  if (v.type === 'response') {
    return typeof v.id === 'number';
  }
  if (v.type === 'notification') {
    return typeof v.method === 'string';
  }
  return false;
}

export function isRpcRequest(value: RpcMessage): value is RpcRequest {
  return value.type === 'request';
}

export function isRpcResponse(value: RpcMessage): value is RpcResponse {
  return value.type === 'response';
}

export function isRpcNotification(value: RpcMessage): value is RpcNotification {
  return value.type === 'notification';
}

/* ============================== Helpers ============================== */

/** Construct a typed error result. Caller passes this as RpcResponse.error. */
export function makeRpcError(code: RpcErrorCode, message: string, data?: unknown): RpcError {
  return { code, message, ...(data !== undefined ? { data } : {}) };
}
