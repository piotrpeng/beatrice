/**
 * custom-mcp-store —— 用户自定义 MCP 服务器**配置**的 localDb CRUD（不含 token）。
 *
 * 存储：localDb `custom_mcp_servers` 表。DB 文件按 userId 切片
 * （`<userData>/xdt-maker-<userId>.db`，换账号 closeDb 重开），故本表天然账号隔离、无 owner 列
 * （与 `custom_providers` / `sessions` 一致）。bearer token 不在此——单独走 safeStorage
 * （`mcp_token_<id>`，见 shared/providerSecrets 的 customMcpSecretStorageKey）。
 *
 * 仅支持远程 transport（http/sse），一条记录 = 一个可被 Claude / Codex 共同调用的远程 MCP。
 *
 * 验证（`validateCustomMcpConfig`）是纯函数，便于单测；CRUD 经 `getDbClient().drizzle`
 * （测试用 `setCurrentDbClient` 注入内存 db，见 __tests__）。
 */
// Modified by the Kwork project.

import { asc, eq, sql } from 'drizzle-orm';

import { PROXYABLE_MCP_SERVER_NAME_RE } from '@cindy/maker-cc-manager';

import { getDbClient } from '../localDb/client/current.js';
import { customMcpServers } from '../localDb/schema.js';
import {
  MCP_TRANSPORTS,
  type CustomMcpConfig,
  type McpTransport,
} from '../../shared/customMcp.js';

export { MCP_TRANSPORTS };
export type { CustomMcpConfig, McpTransport };

/**
 * MCP id slug 规则(与 safeStorage key 名 `mcp_token_<id>` 合法字符对齐)。
 *
 * 事实源在 @cindy/maker-cc-manager 的 PROXYABLE_MCP_SERVER_NAME_RE —— 节点侧的
 * 纯壳 bundle(parseServerArg)按同一份规则校验 `--server` 值,这里的规则一旦
 * 单独漂了,用户存得进本地 DB 的 id 到了 AWB 会话里反而会被节点拒收。
 */
export const CUSTOM_MCP_ID_RE = PROXYABLE_MCP_SERVER_NAME_RE;

/**
 * slug 正则允许下划线，于是 `__proto__` / `constructor` 这类名字是合法 id，而 server 名
 * 会被当作普通对象的 key 使用（agent 侧的 mcpServers map）。装配层已改用 null-prototype
 * 兜底，这里从源头再拒一次，避免这种 id 流进任何按 key 建表的下游。
 */
const UNSAFE_OBJECT_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * 该 id 是否不适合当对象 key。
 *
 * 校验是**新加的**，旧版本存下来的行不会被重新校验：启动刷新直接读库建 provider。
 * 装配层因此要能自己识别并隔离这类历史行，共用这一个判定，避免两处名单漂移。
 */
export function isUnsafeMcpServerId(id: string): boolean {
  return UNSAFE_OBJECT_KEYS.has(id);
}
const MAX_ID_LEN = 40;
const MAX_NAME_LEN = 60;
const MAX_COMMAND_LEN = 500;
const MAX_ARGS_COUNT = 64;
const MAX_ARG_LEN = 4000;
const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * Claude Code requires custom HTTP header values to be printable ASCII. Keep
 * this check at the persisted-config boundary so an invalid value cannot be
 * saved and fail later during a non-interactive MCP startup.
 */
function isPrintableAsciiHeaderValue(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) return false;
  }
  return true;
}

/** 验证结果：ok 或带 code + message（供 handler 映射成 throwIpcError）。 */
export type ValidationResult =
  | { ok: true }
  | { ok: false; code: 'INVALID_PARAMS'; message: string };

function invalid(message: string): ValidationResult {
  return { ok: false, code: 'INVALID_PARAMS', message };
}

/**
 * 纯函数：校验一份自定义 MCP 配置的结构合法性。
 *
 * `reservedIds` 传内置 MCP server 名（生产由 getBuiltinMcpServerNames() 派生）。撞名的
 * 自定义 MCP 会在装配层按 key 顶替内置 server，还顺带继承审批策略里对该 server 名的
 * 信任，所以这里直接拒收；装配层另有一道纵深防御会跳过它。
 */
export function validateCustomMcpConfig(
  config: unknown,
  reservedIds: readonly string[] = [],
): ValidationResult {
  if (!config || typeof config !== 'object') return invalid('config must be an object');
  const c = config as Record<string, unknown>;

  if (typeof c.id !== 'string' || c.id.length === 0) return invalid('id required');
  if (c.id.length > MAX_ID_LEN) return invalid(`id too long (max ${MAX_ID_LEN})`);
  if (!CUSTOM_MCP_ID_RE.test(c.id)) return invalid('id must match /^[a-z0-9_-]+$/');
  if (UNSAFE_OBJECT_KEYS.has(c.id)) {
    return invalid(`id '${c.id}' is not allowed`);
  }
  if (reservedIds.includes(c.id)) {
    return invalid(`id '${c.id}' is reserved by a builtin MCP server; pick another id`);
  }

  if (typeof c.name !== 'string' || c.name.trim().length === 0) return invalid('name required');
  if (c.name.length > MAX_NAME_LEN) return invalid(`name too long (max ${MAX_NAME_LEN})`);

  if (typeof c.transport !== 'string' || !MCP_TRANSPORTS.includes(c.transport as McpTransport)) {
    return invalid(`transport must be one of ${MCP_TRANSPORTS.join('|')}`);
  }

  if (c.transport === 'stdio') {
    if (typeof c.command !== 'string' || c.command.trim().length === 0) {
      return invalid('command required for stdio transport');
    }
    if (c.command.length > MAX_COMMAND_LEN) {
      return invalid(`command too long (max ${MAX_COMMAND_LEN})`);
    }
    if (c.args !== undefined) {
      if (!Array.isArray(c.args) || c.args.some((a) => typeof a !== 'string')) {
        return invalid('args must be a string array');
      }
      if (c.args.length > MAX_ARGS_COUNT) return invalid(`too many args (max ${MAX_ARGS_COUNT})`);
      if ((c.args as string[]).some((a) => a.length > MAX_ARG_LEN)) {
        return invalid(`an arg is too long (max ${MAX_ARG_LEN})`);
      }
    }
    if (c.env !== undefined) {
      if (!c.env || typeof c.env !== 'object' || Array.isArray(c.env)) {
        return invalid('env must be an object');
      }
      for (const [k, v] of Object.entries(c.env as Record<string, unknown>)) {
        if (typeof k !== 'string' || typeof v !== 'string') {
          return invalid('env must be string→string');
        }
      }
    }
    return { ok: true };
  }

  if (typeof c.url !== 'string' || c.url.trim().length === 0) return invalid('url required');
  try {
    const u = new URL(c.url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      return invalid('url must be http(s)');
    }
  } catch {
    return invalid('url is not a valid URL');
  }

  if (c.headers !== undefined) {
    if (!c.headers || typeof c.headers !== 'object' || Array.isArray(c.headers)) {
      return invalid('headers must be an object');
    }
    for (const [k, v] of Object.entries(c.headers as Record<string, unknown>)) {
      if (typeof k !== 'string' || typeof v !== 'string') {
        return invalid('headers must be string→string');
      }
      const headerName = k.trim();
      if (headerName.length > 0 && !HTTP_HEADER_NAME_RE.test(headerName)) {
        return invalid('header names must be valid HTTP tokens');
      }
      if (!isPrintableAsciiHeaderValue(v)) {
        return invalid('header values must contain printable ASCII characters');
      }
    }
  }
  return { ok: true };
}

/** trim 一份 string→string record 的 key(空 key 丢弃),值原样保留。 */
function trimRecordKeys(record: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(record ?? {})) {
    const key = k.trim();
    if (key.length > 0) out[key] = v;
  }
  return out;
}

/** 规整配置(trim、裁剪 headers/env/args)。按 transport 分支,两组字段互不产出。 */
function normalizeConfig(config: CustomMcpConfig): CustomMcpConfig {
  if (config.transport === 'stdio') {
    return {
      id: config.id,
      name: config.name.trim(),
      transport: config.transport,
      command: (config.command ?? '').trim(),
      args: [...(config.args ?? [])],
      env: trimRecordKeys(config.env),
    };
  }
  return {
    id: config.id,
    name: config.name.trim(),
    transport: config.transport,
    url: (config.url ?? '').trim(),
    headers: trimRecordKeys(config.headers),
  };
}

/** 安全解析一份 JSON string→string record(坏数据兜底 {}）。供 headers/env 共用。 */
function parseStringRecord(raw: string): Record<string, string> {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (typeof val === 'string') out[k] = val;
  }
  return out;
}

/** 安全解析 args JSON 数组(坏数据兜底 []）。 */
function parseArgs(raw: string): string[] {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(v)) return [];
  return v.filter((a): a is string => typeof a === 'string');
}

function rowToConfig(row: typeof customMcpServers.$inferSelect): CustomMcpConfig {
  const transport = (MCP_TRANSPORTS.includes(row.transport as McpTransport)
    ? row.transport
    : 'http') as McpTransport;
  const id = row.id;
  const name = row.name;
  if (transport === 'stdio') {
    return {
      id,
      name,
      transport,
      command: row.command ?? '',
      args: parseArgs(row.args ?? '[]'),
      env: parseStringRecord(row.env ?? '{}'),
    };
  }
  return {
    id,
    name,
    transport,
    url: row.url,
    headers: parseStringRecord(row.headers),
  };
}

/**
 * 规整配置 → 数据列。两个 transport 分支互斥使用各自的列,另一组写占位值
 * (空字符串 / '{}' / '[]')而不是 NULL —— url/headers 两列历史上是
 * `.notNull()`,占位值让新增 stdio 分支不用碰这两列的约束,迁移只需新增三个
 * 可空列(command/args/env)。
 */
function configToColumns(c: CustomMcpConfig): {
  url: string;
  headers: string;
  command: string | null;
  args: string | null;
  env: string | null;
} {
  if (c.transport === 'stdio') {
    return {
      url: '',
      headers: '{}',
      command: c.command ?? '',
      args: JSON.stringify(c.args ?? []),
      env: JSON.stringify(c.env ?? {}),
    };
  }
  return {
    url: c.url ?? '',
    headers: JSON.stringify(c.headers ?? {}),
    command: null,
    args: null,
    env: null,
  };
}

/** 列出当前账号的全部自定义 MCP（按 sortOrder 升序，再按 createdAt）。 */
export async function listCustomMcpServers(): Promise<CustomMcpConfig[]> {
  const db = getDbClient().drizzle;
  const rows = await db
    .select()
    .from(customMcpServers)
    .orderBy(asc(customMcpServers.sortOrder), asc(customMcpServers.createdAt));
  return rows.map(rowToConfig);
}

/** 取单个；不存在返回 null。 */
export async function getCustomMcpServer(id: string): Promise<CustomMcpConfig | null> {
  const db = getDbClient().drizzle;
  const row = await db.select().from(customMcpServers).where(eq(customMcpServers.id, id)).get();
  return row ? rowToConfig(row) : null;
}

/** 该 id 是否已存在。 */
export async function customMcpServerExists(id: string): Promise<boolean> {
  return (await getCustomMcpServer(id)) != null;
}

/**
 * 新建。调用方须先 `validateCustomMcpConfig` + 处理重名（`customMcpServerExists`）。
 * 返回入库后的规整配置。
 */
export async function createCustomMcpServer(
  config: CustomMcpConfig,
  now: number = Date.now(),
): Promise<CustomMcpConfig> {
  const c = normalizeConfig(config);
  const db = getDbClient().drizzle;
  const agg = await db
    .select({ maxOrder: sql<number | null>`MAX(${customMcpServers.sortOrder})` })
    .from(customMcpServers)
    .get();
  const nextOrder = (agg?.maxOrder ?? -1) + 1;
  await db.insert(customMcpServers).values({
    id: c.id,
    name: c.name,
    transport: c.transport,
    ...configToColumns(c),
    sortOrder: nextOrder,
    createdAt: now,
    updatedAt: now,
  });
  return c;
}

/**
 * 更新（id 不可改）。调用方须先 `validateCustomMcpConfig`。返回更新后的规整配置；
 * 行不存在时返回 null（handler 映射成 NOT_FOUND）。
 */
export async function updateCustomMcpServer(
  id: string,
  config: CustomMcpConfig,
  now: number = Date.now(),
): Promise<CustomMcpConfig | null> {
  const c = normalizeConfig({ ...config, id });
  const db = getDbClient().drizzle;
  const existing = await db
    .select()
    .from(customMcpServers)
    .where(eq(customMcpServers.id, id))
    .get();
  if (!existing) return null;
  await db
    .update(customMcpServers)
    .set({
      name: c.name,
      transport: c.transport,
      ...configToColumns(c),
      updatedAt: now,
    })
    .where(eq(customMcpServers.id, id));
  return c;
}

/** 删除（幂等：不存在也不报错）。 */
export async function deleteCustomMcpServer(id: string): Promise<void> {
  const db = getDbClient().drizzle;
  await db.delete(customMcpServers).where(eq(customMcpServers.id, id));
}
