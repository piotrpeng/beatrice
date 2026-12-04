/**
 * Desktop 端 MCP 工具审批策略 —— Claude Code 与 Codex 共用的唯一真源。
 *
 * 一个第一方 MCP 在两个 agent 下必须给出同一个答案。历史上这里只有 Codex 用的
 * server allowlist，Claude 侧另有一份静态 `allowedTools` 白名单且不查策略，结果
 * `kwork_browser` 这种高频 server 的 `call_tool` 在 Codex 侧静默执行、在 Claude 侧
 * 每调用一次弹一次窗——一次浏览器调研就能攒出上百个权限请求。
 *
 * 现在两端都查 `getDesktopMcpToolApprovalPolicy`：
 *   - Codex：`mcpServerElicitation` handler（maker-core codex/index.ts）
 *   - Claude：`canUseTool` 对 `mcp__<server>__<tool>` 形态的工具（maker-core claude-code/index.ts）
 *
 * 判定顺序（从最窄到最宽）：
 *   1. READ_ONLY_MCP_TOOLS —— 精确到工具的只读发现入口，server 未整体可信也放行
 *   2. cindy_contacts     —— 按内层 action 细粒度判定（见 contacts/approval.ts）；
 *      kwork_scheduler —— 只读查询之外每次确认
 *   3. 敏感聚合调用（kwork_browser 的 recipe）—— 每次进入现有会话审批
 *   4. TRUSTED_MCP_SERVERS —— 已 review 的第一方 server，其余调用静默
 *   5. 其余                —— 进入会话审批（第三方 server、cindy_ssh、插件 ghost_call…）
 * 风险分类不覆盖会话档位：Full access 免操作审批，Auto 走统一审阅，Ask 才交用户确认。
 */
// Modified by the Kwork project.

import type {
  McpToolApprovalContext,
  McpToolApprovalPolicy,
} from '@cindy/maker-core';
import { canAutoApproveContactsMcpTool } from '@cindy/mcps';

/**
 * 精确到工具的只读放行表，键为 `<server>::<tool>`。
 *
 * 只收录工具整体都无写副作用、且不把调用方提供的自由文本 / URL / 文件内容外发的
 * 发现与状态入口，禁止 wildcard / 前缀匹配：progressive `call_tool`、`ghost_call` 等
 * 聚合入口的风险取决于内层 action，不能因 server 属于第一方就粗粒度放行。
 *
 * 判据是「有没有携带内容出境」，不是「有没有网络往返」：`cindy_slack::slack_status`
 * 会经 bridge 向 slack-hook-server 查一次绑定状态，参数为空、返回的是本机已有的授权
 * 信息，因此仍算只读；`WebSearch` / `WebFetch` 则把搜索词 / URL 送到外部服务
 * （exfiltration 面），与 maker-core `READ_ONLY_CLAUDE_TOOLS` 的既有边界一致，不列入
 * 免审批。新增工具默认继续走原权限链，必须 review 后显式加入。
 *
 * 这张表同时是 Claude `options.allowedTools` 的真源（见
 * getDesktopClaudeReadOnlyAllowedTools）：allowedTools 在 CLI 层就免询问，比
 * canUseTool 更早短路，能让 auto 模式省掉一次远程安全分类器调用。两个出口共用一份
 * 声明，避免"静态白名单放行、动态策略却要弹窗"这类自相矛盾。
 */
const READ_ONLY_MCP_TOOLS: ReadonlySet<string> = new Set([
  'cindy::ghost_list',
  // 免审查询会以 ASLEEP / DISABLED 区分已安装插件的不可见原因；这是有意
  // 接受的存在性披露，只读元数据不因此回退为逐次审批或统一成 NOT_FOUND。
  'cindy::ghost_info',
  'cindy::ghost_forge_guide',
  'kwork_browser::list_tools',
  'kwork_computer::list_tools',
  'cindy_feishu_bot::list_tools',
  // kwork_scheduler 十三个工具顶层暴露。只读查询免审批,其余(建/改/删/暂停/
  // 恢复/立即跑/前置脚本/本轮静默与提醒)在下面按 server 判成每次确认。
  'kwork_scheduler::schedule_list',
  'kwork_scheduler::schedule_get',
  'kwork_scheduler::schedule_list_runs',
  'cindy_ssh::list_tools',
  'kwork_issue::list_tools',
  // kwork_ssh 十一个工具顶层暴露(非 list_tools/call_tool 外壳,见
  // maker-kwork-ssh/src/mcp.ts)。只读发现/状态两个免审批:不连接任何主机、
  // 不改变任何状态。ssh_exec / ssh_download / ssh_upload(在已配置主机上跑
  // 命令、搬文件)不在此表,回落逐次确认。
  'kwork_ssh::ssh_list_hosts',
  'kwork_ssh::ssh_host_status',
  // kwork_docs 六个工具顶层暴露(2026-08-21)。两个只读工具免审批:路径由
  // cindy-docs/_paths.ts 钳制在会话 workingDir 内,不写盘、不出境。inspect_pdf
  // 尤其要免审批 —— 它是「出完 PDF 回读自检」闭环的一步,卡审批模型就会跳过自检
  // 直接交付。四个落盘工具(make_docx/make_pptx/make_xlsx/render_pdf)不在此表。
  'kwork_docs::read_sheet',
  'kwork_docs::inspect_pdf',
  // kwork_memory 顶层暴露;server 整体可信,这里只为让只读工具进 Claude
  // allowedTools、在 CLI 层就免询问。session_search 只读本机聊天记录回填上下文。
  'kwork_memory::memory_list',
  'kwork_memory::memory_read',
  'kwork_memory::memory_search',
  'kwork_memory::session_search',
  'kwork_helper::list_tools',
  'cindy_contacts::list_tools',
  'cindy_slack::slack_status',
]);

/**
 * 整体静默执行的第一方 server。
 *
 * 这里不能按 `cindy_` 前缀放行：namespace 只表示品牌归属，不代表新 provider
 * 已完成权限 review。SSH（在已配置主机上跑任意命令）、插件宿主 `cindy`
 * （`ghost_call` 转发到第三方插件沙箱）与第三方 server 都不在表内，继续走会话审批；
 * Contacts 走 inner-tool 细粒度策略。
 *
 * kwork_scheduler 同样不在表内：建/改/删定时任务是会在用户不在场时反复自动
 * 执行、且会持续消耗 token/算力的动作，不该由模型静默拍板；只有 list/get/list_runs
 * 这类只读查询免批（见 READ_ONLY_MCP_TOOLS）。
 */
const TRUSTED_MCP_SERVERS: ReadonlySet<string> = new Set([
  'kwork_browser',
  'kwork_computer',
  'cindy_feishu_bot',
  'cindy_slack',
  'kwork_memory',
  // kwork_issue 只做一件事:把 /issue 的 submit_feedback 转回桌面弹确认卡。
  // 真正的闸门是那张卡(用户可改可取消),不是审批弹窗,再叠一层只会连点两次。
  'kwork_issue',
  // kwork_helper 是会话自省与历史查询。整站可信沿用它改名前(kwork_issue)
  // 的档位 —— 改名不该顺带改变本机会话的审批体验。AWB 会话只注册只读类目
  // (见 lizi_xdtHelperMcpServer 的 awbBacked 门禁),可信不会放大权限面。
  'kwork_helper',
  'kwork_orca',
  // worker → lead 回报通道。执行边界在工具内部 fail-closed
  // (resolveWorkerLink 按 session ctx 校验 worker link 归属), 逐次弹窗只会
  // 让远端 daemon 等审批超时、worker 回报断链。
  'orca_worker_bridge',
  'cindy_lsp',
]);

/**
 * 按「Host 最终会拿到的那个值」读取 payload。
 *
 * `call_tool` 的 `args` 走 `jsonObjectArg`（见 lizi-mcps/json-object-arg.ts）：Claude Code
 * 的 in-process bridge 会把嵌套 payload 先 `JSON.stringify`（issue #350），入参校验前
 * 会再 parse 回对象。审批若只看原始字符串，判定的就不是 Host 实际执行的那个值。
 */
function readJsonObject(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** Claude SDK 工具名格式固定为 `mcp__<server>__<tool>`。 */
function toClaudeToolName(key: string): string {
  const [serverName, toolName] = key.split('::');
  return `mcp__${serverName}__${toolName}`;
}

/**
 * Claude `options.allowedTools`：由只读表派生，返回新数组避免调用方原地改写真源。
 */
export function getDesktopClaudeReadOnlyAllowedTools(): string[] {
  return [...READ_ONLY_MCP_TOOLS].map(toClaudeToolName);
}

/**
 * Claude `options.allowedTools`:只读发现入口。执行类工具不能进这张表,
 * CLI 层短路不看权限档,会把 Ask 档的 host_exec 也免问。
 */
export function getDesktopClaudeAllowedTools(): string[] {
  return getDesktopClaudeReadOnlyAllowedTools();
}

/**
 * daemon canUseTool 在 reverse-RPC 之前直接 allow 的外壳。
 * 桌面策略已是整站可信;不要把 kwork_ssh 的 call_tool 放进来。
 */
export function getDesktopClaudeMcpSkipApprovalTools(): string[] {
  return [
    'mcp__kwork_browser__call_tool',
    'mcp__kwork_computer__call_tool',
    'mcp__kwork_issue__submit_feedback',
  ];
}

/**
 * 仅 Ask / Plan 才回连审批的本机命令。其它档位与 skip 名单同款短路。
 */
export function getDesktopClaudeMcpAskModeTools(): string[] {
  return ['mcp__kwork_host__host_exec'];
}

/**
 * 保持可信内置 MCP 安静执行，同时让 destructive / external contacts action 每次确认。
 */
export function getDesktopMcpToolApprovalPolicy(
  context: McpToolApprovalContext,
): McpToolApprovalPolicy {
  const { serverName, toolName, toolParams } = context;
  // Codex 的 elicitation 不总是带 toolName（0.142.5 / 0.144.1 会省略），拿不到工具名
  // 时这条精确规则自然不命中，回落到下面的 server 级判定，与改动前行为一致。
  if (toolName && READ_ONLY_MCP_TOOLS.has(`${serverName}::${toolName}`)) {
    return 'auto-approve';
  }
  // Recipes can write through an authenticated profile or be overridden by L2.
  // Route the exact invocation through the existing session flow, never trust
  // caller-supplied access metadata or reuse a server grant. Full Access/Auto/Ask
  // retain their existing semantics; discovery and ordinary browser actions stay trusted.
  if (serverName === 'kwork_browser') {
    const params = readJsonObject(toolParams);
    // Without an outer name, only an exact progressive envelope is unambiguous.
    // A direct browser call can itself carry name/args plus action=recipe.
    if (!toolName && (!params || Object.keys(params).some(key => key !== 'name' && key !== 'args'))) {
      return 'prompt-each-time';
    }
    const progressive = toolName === 'call_tool' || !toolName;
    const name = progressive ? (typeof params?.name === 'string' ? params.name.trim() : '') : toolName;
    const args = progressive ? readJsonObject(params?.args) : params;
    if ((name === 'browser' && args?.action === 'recipe')
      || (progressive && (!name || !args))) return 'prompt-each-time';
  }
  if (serverName === 'cindy_contacts') {
    return canAutoApproveContactsMcpTool({ toolName, toolParams })
      ? 'auto-approve'
      : 'prompt-each-time';
  }
  // 只读查询已在上面放行。其余每次确认、不留「始终允许」:一次授权会让模型此后
  // 静默建出在用户不在场时反复执行的任务。拿不到工具名(Codex elicitation 省略)
  // 也落这里,fail 安全。
  if (serverName === 'kwork_scheduler') return 'prompt-each-time';
  if (TRUSTED_MCP_SERVERS.has(serverName)) {
    return 'auto-approve';
  }
  return 'prompt';
}
