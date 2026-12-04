/**
 * kwork_mcpMcpServer.ts —— 让 agent 在对话里直接增删改用户的自定义 MCP 配置。
 * ---------------------------------------------------------------------------
 * 用户已有一套"自定义 MCP"功能(设置页 McpServerDialog):增删改查一条自定义 MCP
 * 配置,支持 http/sse 远程服务和 stdio 本机命令两种 transport。这套 CRUD 原本
 * 只能在设置界面手动操作 —— 本 server 是第二个入口,4 个顶层工具(数量少,不需要
 * list_tools/call_tool 渐进式外壳,同 kwork_issue 的写法),内部直接复用宿主
 * 注入的既有校验与 CRUD 实现(见 CustomMcpManagementDeps),不重新实现任何校验。
 *
 * 与 kwork_issue 相同的解耦方式:@cindy/mcps 不 import apps/desktop,真正的
 * localDb 读写、校验、"让新会话立刻看到最新配置"的 refresh 全部由 host 侧注入。
 *
 * AWB 会话:这是 Kwork 自己写的固定能力(跟 kwork_host/kwork_memory 同类),
 * 不是用户自定义的本机命令,走既有的 listTools/callTool 语义转发通道(桌面侧
 * mcp-integrations/mcp-providers.ts 的 gated.push 条目 + desktopMcpProxy.ts),
 * 不走 stdio 字节隧道那条路(那条是给用户自定义本机命令用的)。
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { errorPayload, okPayload } from './xdt-helper/_payload.js';
import type { CustomMcpConfigLike, CustomMcpManagementDeps } from './types.js';

const D_LIST =
  '列出当前账号已保存的全部自定义 MCP 配置(与设置页「自定义 MCP」列表同一份数据)。' +
  '每条包含 id/name/transport,以及该 transport 对应的字段(http/sse 是 url/headers,' +
  'stdio 是 command/args/env)。不含鉴权 token —— 这套配置本来就不存 token,不用你操心脱敏。';

const D_ADD =
  '新增一个自定义 MCP 配置,与用户在设置页「自定义 MCP」里手动填表是同一份存储。' +
  '**transport=stdio 时 command 会在用户自己的电脑上被真实执行**(不是沙箱、不是远端)—— ' +
  '添加前必须先向用户确认命令内容,不要在未经用户确认的情况下擅自添加会执行任意本机命令的配置。' +
  'transport=http/sse 是远程 MCP 服务,通过 url 访问。' +
  '保存结果返回 codexMcpRefreshed 和 note；false 表示 Codex 刷新已排队，等待当前任务结束后生效。SSE 仅 Claude 可用，Codex 不支持。' +
  '错误码:`ALREADY_EXISTS` = id 已被占用(换个 id,或用 update_custom_mcp 改现有配置);' +
  '`INVALID_PARAMS` = 配置没通过校验,message 里有具体原因,按提示修正后重试。';

const D_UPDATE =
  '更新一个已存在的自定义 MCP 配置 —— 按 id 整体替换,不是部分合并:只想改其中一个字段,' +
  '也要把其它字段一起传全(可先用 list_custom_mcp 查出当前完整配置再改),漏传的字段会被清空。' +
  'id 本身不可修改,要换 id 只能先 remove_custom_mcp 再 add_custom_mcp。' +
  '同样提醒:transport=stdio 时 command 会在用户本机被真实执行,改动前请与用户确认。' +
  '保存结果返回 codexMcpRefreshed 和 note；false 表示 Codex 刷新已排队，等待当前任务结束后生效。SSE 仅 Claude 可用，Codex 不支持。' +
  '错误码:`NOT_FOUND` = 该 id 不存在;`INVALID_PARAMS` = 配置没通过校验,message 里有具体原因。';

const D_REMOVE =
  '删除一个自定义 MCP 配置(幂等 —— 目标 id 不存在也当成功处理)。删除后当前正在运行的' +
  '任务不中断。返回 codexMcpRefreshed=false 时，Codex 刷新已排队，当前任务结束后生效。';

const TRANSPORT_DOC =
  'transport 类型。"http"/"sse" 是远程 MCP 服务(经 url 访问)，SSE 仅 Claude 支持，Codex 不支持；' +
  '"stdio" 是本机命令 —— 会在用户自己电脑上被真实执行,添加/修改前必须先与用户确认命令内容。';

/**
 * zod 层只做类型宽松校验(哪些字段存在、类型对不对),不做"transport 决定哪些
 * 字段必填"这类强校验 —— 那是 deps.validate(即 validateCustomMcpConfig)已经做
 * 的事,真正的业务校验全部委托给它,这里不重复一遍判断逻辑。
 */
const customMcpConfigShape = {
  id: z
    .string()
    .describe('MCP id(仅小写字母、数字、下划线、短横线),同账号内唯一;新建后不可修改。'),
  name: z.string().describe('展示名,给用户在设置页看的。'),
  transport: z.enum(['http', 'sse', 'stdio']).describe(TRANSPORT_DOC),
  url: z.string().optional().describe('远程 MCP 端点 URL(http/https)。仅 http/sse 需要。'),
  headers: z
    .record(z.string(), z.string())
    .optional()
    .describe('额外请求头(不含鉴权 token)。仅 http/sse 使用。'),
  command: z
    .string()
    .max(500)
    .optional()
    .describe('本机可执行命令。仅 stdio 使用 —— 会在用户本机真实执行,添加前请与用户确认命令内容。'),
  args: z
    .array(z.string().max(4000))
    .max(64)
    .optional()
    .describe('命令参数数组。仅 stdio 使用。'),
  env: z
    .record(z.string(), z.string())
    .optional()
    .describe('命令的额外环境变量。仅 stdio 使用。'),
};

/** 保存成功后的统一提示 —— 让模型准确转告用户"什么时候生效"。 */
function savedNote(refreshed: boolean, transport?: string): string {
  const note = refreshed
    ? '已保存。新建或重启的 Agent 会话使用新配置。'
    : '已保存。Codex 配置刷新已排队，当前任务结束后自动生效，之后新建或重启会话使用新配置。';
  return note + (transport === 'sse' ? ' SSE 配置仅 Claude 可用，Codex 不支持；请改用 Claude，或填写服务提供的 Streamable HTTP 端点。' : '');
}

export function createKworkMcpManagementMcpServer(deps: CustomMcpManagementDeps): McpServer {
  const server = new McpServer({ name: 'kwork_mcp', version: '1.0.0' });

  server.tool('list_custom_mcp', D_LIST, {}, async () => {
    const servers = await deps.list();
    return okPayload({ servers });
  });

  server.tool('add_custom_mcp', D_ADD, customMcpConfigShape, async (config) => {
    if (await deps.exists(config.id)) {
      return errorPayload(
        'ALREADY_EXISTS',
        `id "${config.id}" 已存在。换一个 id,或用 update_custom_mcp 修改现有配置。`,
      );
    }
    const validation = deps.validate(config, deps.reservedIds());
    if (!validation.ok) {
      return errorPayload('INVALID_PARAMS', validation.message);
    }
    const created = await deps.create(config as CustomMcpConfigLike);
    const result = await deps.afterMutate();
    return okPayload({ ...created, ...result, note: savedNote(result.codexMcpRefreshed, config.transport) });
  });

  server.tool('update_custom_mcp', D_UPDATE, customMcpConfigShape, async (config) => {
    const validation = deps.validate(config, deps.reservedIds());
    if (!validation.ok) {
      return errorPayload('INVALID_PARAMS', validation.message);
    }
    const updated = await deps.update(config.id, config as CustomMcpConfigLike);
    if (!updated) {
      return errorPayload(
        'NOT_FOUND',
        `id "${config.id}" 不存在,无法更新。用 list_custom_mcp 查看当前已保存的配置,或改用 add_custom_mcp 新建。`,
      );
    }
    const result = await deps.afterMutate();
    return okPayload({ ...updated, ...result, note: savedNote(result.codexMcpRefreshed, config.transport) });
  });

  server.tool(
    'remove_custom_mcp',
    D_REMOVE,
    { id: z.string().describe('要删除的自定义 MCP id。') },
    async ({ id }) => {
      await deps.remove(id);
      const result = await deps.afterMutate();
      return okPayload({ id, removed: true, ...result, note: savedNote(result.codexMcpRefreshed) });
    },
  );

  return server;
}
