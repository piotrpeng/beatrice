/**
 * mcp:custom:* IPC handlers —— 用户自定义 MCP 服务器**配置** CRUD（配置入 localDb）。
 *
 *   - MCP_CUSTOM_LIST（只读：列出当前账号的自定义 MCP）。
 *   - MCP_CUSTOM_CREATE / UPDATE / DELETE（CRUD）。
 *
 * bearer token **不经这些 handler**：renderer 用通用 safe-storage IPC 写 `mcp_token_<id>`，
 * delete 时同样由 renderer 经通用 safe-storage-remove 清 token。
 *
 * 保存后的刷新、广播和延迟生效状态由共用的 applyChanges 流程负责，
 * handler body 可脱 Electron 用 IpcHarness + 内存 db 直接 invoke 单测（规则 14）。
 */
// Modified by the Kwork project.

import { throwIpcError } from '../utils/ipcValidate.js';
import {
  createCustomMcpServer,
  customMcpServerExists,
  deleteCustomMcpServer,
  listCustomMcpServers,
  updateCustomMcpServer,
  validateCustomMcpConfig,
  type CustomMcpConfig,
} from '../maker-host/custom-mcp-store.js';
import { MAKER_INVOKE } from './channels.js';
import type { IpcHandlerRegistry } from './ipcHandlerRegistry.js';

export interface McpHandlerDeps {
  applyChanges(): Promise<{ codexMcpRefreshed: boolean }>;
  getReservedMcpIds(): string[];
}

export function registerMcpHandlers(registry: IpcHandlerRegistry, deps: McpHandlerDeps): void {
  registry.handle(MAKER_INVOKE.MCP_CUSTOM_LIST, async () => {
    const servers = await listCustomMcpServers();
    return { servers };
  });

  registry.handle(MAKER_INVOKE.MCP_CUSTOM_CREATE, async (_event, input: unknown) => {
    const v = validateCustomMcpConfig(input, deps.getReservedMcpIds());
    if (!v.ok) throwIpcError(v.code, v.message);
    const config = input as CustomMcpConfig;
    if (await customMcpServerExists(config.id)) {
      throwIpcError('ALREADY_EXISTS', `custom mcp '${config.id}' already exists`);
    }
    await createCustomMcpServer(config);
    return { ok: true, ...await deps.applyChanges() };
  });

  registry.handle(MAKER_INVOKE.MCP_CUSTOM_UPDATE, async (_event, input: unknown) => {
    const v = validateCustomMcpConfig(input, deps.getReservedMcpIds());
    if (!v.ok) throwIpcError(v.code, v.message);
    const config = input as CustomMcpConfig;
    const updated = await updateCustomMcpServer(config.id, config);
    if (!updated) throwIpcError('NOT_FOUND', `custom mcp '${config.id}' not found`);
    return { ok: true, ...await deps.applyChanges() };
  });

  registry.handle(MAKER_INVOKE.MCP_CUSTOM_DELETE, async (_event, mcpId: unknown) => {
    if (typeof mcpId !== 'string' || mcpId.length === 0) {
      throwIpcError('INVALID_PARAMS', 'mcpId required');
    }
    await deleteCustomMcpServer(mcpId);
    return { ok: true, ...await deps.applyChanges() };
  });

  // token-only 后置刷新：renderer 在 safeStorage write/remove 完成后调用，消除竞态窗口。
  // 无 DB 改动；重新应用同一份保存后处理流程。
  registry.handle(MAKER_INVOKE.MCP_CUSTOM_REFRESH, async () => {
    return { ok: true, ...await deps.applyChanges() };
  });
}
