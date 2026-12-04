/**
 * @cindy/maker-cc-manager
 *
 * NDJSON RPC daemon spawned on remote SSH machine. Wraps the Claude Agent SDK
 * Query, exposes session/control RPC to local desktop client.
 *
 * Two consumer entry points:
 *   - Local desktop client (RemoteSdkTransport): `import { RpcClient } from
 *     '@cindy/maker-cc-manager/client'`
 *   - Remote daemon binary (bundled via esbuild from src/bin/cc-mgr.ts):
 *     `import { ManagerServer } from '@cindy/maker-cc-manager'`
 *
 * Phase 1 ships protocol + server skeleton + client. Phase 2+ wires SDK
 * Query dispatch on top.
 */
// Modified by the Kwork project.

export {
  CC_MGR_BUNDLE_VERSION,
  MIN_COMPATIBLE_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  METHODS,
  NOTIFICATIONS,
  SERVER_METHODS,
  KWORK_ISSUE_MCP_SERVER,
  KWORK_HELPER_SOCK_ENV,
  KWORK_HELPER_SESSION_ENV,
  KWORK_BROWSER_MCP_SERVER,
  KWORK_COMPUTER_MCP_SERVER,
  KWORK_HOST_MCP_SERVER,
  KWORK_MEMORY_MCP_SERVER,
  KWORK_MEMORY_BUNDLE_PATH,
  KWORK_SCHEDULER_MCP_SERVER,
  KWORK_HELPER_MCP_SERVER,
  KWORK_DOCS_MCP_SERVER,
  KWORK_MCP_MANAGEMENT_MCP_SERVER,
  CALLBACK_MCP_SERVERS,
  ORCA_CONTROL_MCP_SERVER,
  ORCA_WORKER_BRIDGE_MCP_SERVER,
  KWORK_PROXY_BUNDLE_PATH,
  KWORK_HELPER_BUNDLE_PATH,
  PROXYABLE_MCP_SERVER_NAME_RE,
  isProxyableMcpServerName,
  isProxyBundleInvocation,
  isMemoryBundleInvocation,
  MCP_PROXY_LIST_TOOLS_TIMEOUT_MS,
  MCP_PROXY_CALL_TOOL_TIMEOUT_MS,
  MCP_PROXY_LIST_TOOLS_FORWARD_TIMEOUT_MS,
  MCP_PROXY_CALL_TOOL_FORWARD_TIMEOUT_MS,
  mcpProxyDesktopTimeoutMs,
  mcpProxyForwardTimeoutMs,
  MCP_STREAM_PUSH_TIMEOUT_MS,
  MCP_STREAM_PULL_TIMEOUT_MS,
  MCP_STREAM_PUSH_FORWARD_TIMEOUT_MS,
  MCP_STREAM_PULL_FORWARD_TIMEOUT_MS,
  mcpStreamDesktopTimeoutMs,
  mcpStreamForwardTimeoutMs,
  isRpcMessage,
  isRpcRequest,
  isRpcResponse,
  isRpcNotification,
  makeRpcError,
} from './protocol.js';

export type {
  RpcId,
  RpcError,
  RpcErrorCode,
  RpcRequest,
  RpcResponse,
  RpcNotification,
  RpcMessage,
  MethodName,
  NotificationName,
  ServerMethodName,
  HelloParams,
  HelloResult,
  QueryStartParams,
  QueryToolGuard,
  QueryStartResult,
  QuerySendParams,
  QuerySetModelParams,
  QuerySetPermissionModeParams,
  QueryApplyFlagSettingsParams,
  QueryGetContextUsageParams,
  QueryInterruptParams,
  QueryStopTaskParams,
  QueryRewindFilesParams,
  QueryRewindFilesResult,
  QueryCloseParams,
  SessionAttachParams,
  SessionAttachResult,
  CallbackAttachParams,
  CallbackAttachResult,
  SessionListParams,
  SessionListEntry,
  SessionListResult,
  SessionKillParams,
  SessionQuotaStopParams,
  SessionQuotaStopResult,
  ApprovalRequestParams,
  ApprovalRequestResult,
  OAuthRefreshParams,
  OAuthRefreshResult,
  SubagentModelAccessParams,
  SubagentModelAccessResult,
  IssueSubmitParams,
  IssueSubmitResult,
  McpProxyOp,
  McpProxyParams,
  McpProxyResult,
  McpStreamOp,
  McpStreamParams,
  McpStreamResult,
  QueryEventNotification,
  ContextUsageSnapshot,
  QueryContextUsageNotification,
  SessionClosedNotification,
  ClientReplacedNotification,
  McpServerStdioConfig,
  McpServerSseConfig,
  McpServerHttpConfig,
} from './protocol.js';

export { FILE_PREIMAGE_EVENT, OPAQUE_WRITE_EVENT, QUOTA_EXCEEDED_ERROR_CODE } from './protocol.js';
export type { FilePreimageEventData } from './protocol.js';

export { NDJSONDecoder, encodeMessage } from './codec.js';
export type { NDJSONDecoderOptions } from './codec.js';

export { RpcClient, RpcClientError } from './client.js';
export type { RpcClientOptions, RpcRequestOptions, NotificationSubscriber, ServerRequestHandler } from './client.js';

export { createRemoteQuery } from './remote-query.js';
export type {
  RemoteQuery,
  RemoteQueryOptions,
  CreateRemoteQueryOptions,
} from './remote-query.js';

export { ManagerServer } from './server.js';
export type { ManagerServerOptions, ManagerLogger, MethodHandler, ClientCtx } from './server.js';
