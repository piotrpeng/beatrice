/**
 * Team 的 MCP：数字员工自己的 MCP 配置怎么拆成一条条 server（照 Multica agents/components/tabs/mcp-config-model.ts），
 * 空间级 MCP 库、分配、工位自带 MCP 的接口（服务端 awb_cp/team/mcp.py）。
 *
 * 数字员工的 `mcp_config` 有两种写法都认：平铺 `{name: entry}`（早先的写法）和 Multica 的 `{mcpServers: {name: entry}}`，
 * 同名以 `mcpServers` 为准（和服务端派发时一致）。改一条时留在它原来的容器里；新加的放进 `mcpServers`（文档里已经有它时）
 * 或平铺。
 */
import { teamApi } from '../api';

/** 条目所在的容器：平铺在顶层，或 `mcpServers` 下 */
export type McpContainer = 'root' | 'mcpServers';

export interface OwnMcpServer {
  name: string;
  config: Record<string, unknown>;
  container: McpContainer;
  transport: string;
  enabled: boolean;
}

/** 空间库条目：只有名称和连接方式，配置只写不回读 */
export interface LibraryMcpServer {
  id: string;
  space_id: string;
  name: string;
  transport: string;
  /** 分配列表里才有：这名数字员工的开关 */
  enabled?: boolean;
  /** 库列表里才有：分配给几名（未归档的）数字员工 */
  employee_count?: number;
  created_at: string;
  updated_at: string;
}

/** 工位用户级配置里自带的 MCP（只读） */
export interface LocalMcpServer {
  name: string;
  transport: string;
  enabled: boolean;
}

/** `mcpServers` 是平铺写法里的容器键，不能当 server 名 */
export const MCP_NAME_RE = /^(?!mcpServers$)[A-Za-z0-9_-]+$/;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** 展示用的连接方式（Multica mcpTransport） */
export function mcpTransport(config: Record<string, unknown>): string {
  const type = typeof config.type === 'string' ? config.type.toLowerCase() : '';
  if (config.command || type === 'local' || type === 'stdio') return 'stdio';
  if (type === 'sse') return 'sse';
  if (config.url || type === 'remote' || type === 'http' || type === 'streamable-http') return 'http';
  return 'unknown';
}

export function listOwnMcpServers(doc: unknown): OwnMcpServer[] {
  if (!isRecord(doc)) return [];
  const byName = new Map<string, OwnMcpServer>();
  const add = (container: McpContainer, map: Record<string, unknown>) => {
    for (const [name, entry] of Object.entries(map)) {
      if (!isRecord(entry) || (container === 'root' && name === 'mcpServers')) continue;
      byName.set(name, {
        name,
        config: entry,
        container,
        transport: mcpTransport(entry),
        enabled: entry.enabled !== false && entry.disabled !== true,
      });
    }
  };
  add('root', doc);
  if (isRecord(doc.mcpServers)) add('mcpServers', doc.mcpServers);
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function containerOf(doc: Record<string, unknown>, container: McpContainer): Record<string, unknown> {
  return container === 'root' ? doc : isRecord(doc.mcpServers) ? { ...doc.mcpServers } : {};
}

function withContainer(doc: Record<string, unknown>, container: McpContainer, map: Record<string, unknown>) {
  return container === 'root' ? map : { ...doc, mcpServers: map };
}

/** 新加（previous 为空）或改一条（改名 / 换配置），返回新的整份文档 */
export function upsertOwnMcpServer(
  value: unknown,
  previous: OwnMcpServer | null,
  name: string,
  config: Record<string, unknown>,
): Record<string, unknown> {
  let doc: Record<string, unknown> = isRecord(value) ? { ...value } : {};
  if (previous) {
    const map = { ...containerOf(doc, previous.container) };
    delete map[previous.name];
    doc = withContainer(doc, previous.container, map);
  }
  const target: McpContainer = previous?.container ?? (isRecord(doc.mcpServers) ? 'mcpServers' : 'root');
  return withContainer(doc, target, { ...containerOf(doc, target), [name]: config });
}

export function removeOwnMcpServer(value: unknown, server: OwnMcpServer): Record<string, unknown> {
  const doc: Record<string, unknown> = isRecord(value) ? { ...value } : {};
  const map = { ...containerOf(doc, server.container) };
  delete map[server.name];
  return withContainer(doc, server.container, map);
}

const space = (id: string) => `/team/v1/spaces/${encodeURIComponent(id)}/mcp-servers`;
const employee = (id: string) => `/team/v1/employees/${encodeURIComponent(id)}`;

export const mcpApi = {
  library: (spaceId: string) => teamApi.get<LibraryMcpServer[]>(space(spaceId)),
  create: (spaceId: string, name: string, config: Record<string, unknown>) =>
    teamApi.post<LibraryMcpServer>(space(spaceId), { name, config }),
  update: (spaceId: string, serverId: string, body: { name?: string; config?: Record<string, unknown> }) =>
    teamApi.put<LibraryMcpServer>(`${space(spaceId)}/${encodeURIComponent(serverId)}`, body),
  remove: (spaceId: string, serverId: string) => teamApi.del(`${space(spaceId)}/${encodeURIComponent(serverId)}`),
  assigned: (employeeId: string) => teamApi.get<LibraryMcpServer[]>(`${employee(employeeId)}/mcp-servers`),
  assign: (employeeId: string, serverId: string) =>
    teamApi.post<LibraryMcpServer[]>(`${employee(employeeId)}/mcp-servers`, { server_id: serverId }),
  setEnabled: (employeeId: string, serverId: string, enabled: boolean) =>
    teamApi.put<LibraryMcpServer[]>(`${employee(employeeId)}/mcp-servers/${encodeURIComponent(serverId)}/enabled`, { enabled }),
  unassign: (employeeId: string, serverId: string) =>
    teamApi.del<LibraryMcpServer[]>(`${employee(employeeId)}/mcp-servers/${encodeURIComponent(serverId)}`),
  local: (employeeId: string) => teamApi.get<LocalMcpServer[]>(`${employee(employeeId)}/local-mcp-servers`),
};
