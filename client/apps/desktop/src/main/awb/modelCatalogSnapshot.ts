/**
 * AWB 模型目录的「上次已知」快照(main 侧,同步可读),按 agent 分 key。
 *
 * 存在的理由:`buildCreateOptsWithStderr` 是同步的,而目录只能异步拿。会话表里
 * 存的模型 id 可能已经不在目录里了(平台切认证模式、网关下线某个模型),这时:
 *   - 输入框会回落到目录第一个**显示**(ChatInput 的 catalogContainsModel 分支)
 *   - 但 createOpts 取的是 sessions 表原值
 * 于是「chip 显示一个、实际发送另一个」。对账需要在建 createOpts 那一刻同步拿到
 * 目录,所以把每次经过 main 的 model_list / agent_capabilities 结果记在这里。
 *
 * 按 agent 分 key:codex 与 claude-code 的目录内容不同(网关下线的模型、认证模式
 * 各自独立),裸的全局变量会让后到的回包覆盖先到的 —— 给某个 agent 建 createOpts
 * 时可能对着另一个 agent 的目录做「是否在目录里」判断,把还能用的模型错误换掉。
 *
 * 快照是 best-effort:冷的时候(该 agent 还没有任何一次目录读取)返回 null,调用方
 * 按「不知道」处理、不做任何替换 —— 宁可维持现状,也不要凭一份空目录把用户的模型
 * 判死。
 */

import type { AgentKind, Effort } from '@cindy/maker-core';

import { createLogger } from '../logger.js';

const log = createLogger('awb:model-catalog-snapshot');

/** 目前只有 claude-code / codex 会写入(走 AWB model_list / agent_capabilities);pi 永远读到 null。 */
const modelIdsByAgent = new Map<AgentKind, string[]>();
/**
 * 同一份目录里 Server 下发的上下文窗口(token 数),按 agent 分桶。
 *
 * Claude 侧把它经 `XDT_MAKER_MODEL_CONTEXT_WINDOWS` / `[1m]` 后缀交给节点上的 CLI
 * (`maker-host/awb-model-window.ts`);codex 没有等价通道 —— app-server 自己报的
 * `modelContextWindow` 对目录外模型(折扣路由、国产模型)是它假设的默认值。这张表
 * 是 codex 侧 `resolveVerifiedContextWindow` 的 Server 权威来源,缺它时上下文圆环
 * 会照小窗口画、auto-compact 也按错的天花板触发。
 */
const contextWindowsByAgent = new Map<AgentKind, Map<string, number>>();
/** 同一份目录里 Server 下发的各模型推理强度档位,按 agent 分桶;与窗口同载荷同覆盖。 */
const effortsByAgent = new Map<AgentKind, Map<string, Effort[]>>();
export interface AwbModelCapabilitiesSnapshot {
  id: string;
  efforts?: readonly string[];
  defaultEffort?: string | null;
  supportsFastMode?: boolean;
}
const capabilitiesByAgent = new Map<AgentKind, AwbModelCapabilitiesSnapshot[]>();

export function getAwbModelCapabilitiesSnapshot(agent: AgentKind): AwbModelCapabilitiesSnapshot[] | null {
  return capabilitiesByAgent.get(agent)?.map((model) => ({ ...model, ...(model.efforts ? { efforts: [...model.efforts] } : {}) })) ?? null;
}

function extractCapabilities(payload: unknown, ids: string[]): AwbModelCapabilitiesSnapshot[] {
  const body = payload as { models?: unknown; availableModels?: unknown };
  const entries = Array.isArray(body.models) ? body.models : Array.isArray(body.availableModels) ? body.availableModels : [];
  return ids.map((id) => {
    const row = entries.find((entry) => entry && typeof entry === 'object' && String(entry.id ?? '').trim() === id);
    if (!row) return { id };
    return {
      id,
      ...(Array.isArray(row.efforts) ? { efforts: row.efforts.filter((effort: unknown): effort is string => typeof effort === 'string') } : {}),
      ...(typeof row.defaultEffort === 'string' || row.defaultEffort === null ? { defaultEffort: row.defaultEffort } : {}),
      ...(typeof row.supportsFastMode === 'boolean' ? { supportsFastMode: row.supportsFastMode } : {}),
    };
  });
}

function extractAwbEfforts(payload: unknown): Map<string, Effort[]> {
  const out = new Map<string, Effort[]>();
  if (!payload || typeof payload !== 'object') return out;
  const body = payload as { models?: unknown; availableModels?: unknown };
  const list = Array.isArray(body.models)
    ? body.models
    : Array.isArray(body.availableModels)
      ? body.availableModels
      : [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const row = entry as { id?: unknown; efforts?: unknown };
    const id = String(row.id ?? '').trim();
    if (!id || !Array.isArray(row.efforts)) continue;
    out.set(id, row.efforts.filter((e): e is Effort => typeof e === 'string'));
  }
  return out;
}

/** 从一份 model_list / agent_capabilities 结果里取出 `id → context_window`(只收正整数)。 */
function extractAwbContextWindows(payload: unknown): Map<string, number> {
  const windows = new Map<string, number>();
  if (!payload || typeof payload !== 'object') return windows;
  const body = payload as { models?: unknown; availableModels?: unknown };
  const list = Array.isArray(body.models)
    ? body.models
    : Array.isArray(body.availableModels)
      ? body.availableModels
      : [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const row = entry as { id?: unknown; context_window?: unknown; contextWindow?: unknown };
    const id = String(row.id ?? '').trim();
    if (!id) continue;
    const raw = row.context_window ?? row.contextWindow;
    const window = typeof raw === 'number' ? raw : Number(raw);
    if (!Number.isFinite(window) || window <= 0) continue;
    windows.set(id, Math.floor(window));
  }
  return windows;
}

/** 从一份 model_list / agent_capabilities 结果里取出有序模型 id。非法输入返回 []。 */
export function extractAwbModelIds(payload: unknown): string[] {
  if (!payload || typeof payload !== 'object') return [];
  const body = payload as { models?: unknown; availableModels?: unknown };
  const list = Array.isArray(body.models)
    ? body.models
    : Array.isArray(body.availableModels)
      ? body.availableModels
      : [];
  const ids: string[] = [];
  for (const entry of list) {
    const id =
      typeof entry === 'string'
        ? entry.trim()
        : entry && typeof entry === 'object'
          ? String((entry as { id?: unknown }).id ?? '').trim()
          : '';
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/**
 * 记下一次目录读取的结果。空列表不覆盖已有快照(一次失败的探测不该抹掉事实)。
 *
 * `agent` 缺省 `'claude-code'`:`maker-host/awb-cc.ts` 的 `model_list` 请求本来
 * 就只服务 Claude Code 建 opts、请求本身不带 agent 参数,这里补一个明确默认值,
 * 而不是让它落进一个匿名共享桶。
 */
export function recordAwbModelCatalog(payload: unknown, agent: AgentKind = 'claude-code'): void {
  const ids = extractAwbModelIds(payload);
  if (ids.length === 0) return;
  const prev = modelIdsByAgent.get(agent) ?? null;
  const changed = prev === null || prev.join(' ') !== ids.join(' ');
  modelIdsByAgent.set(agent, ids);
  capabilitiesByAgent.set(agent, extractCapabilities(payload, ids));
  // 窗口与 id 同一份载荷、同一次覆盖:agent_capabilities 这类不带窗口的回包会写入
  // 一张空表,读侧据此如实返回「不知道」,而不是留着上一次 model_list 的旧窗口。
  contextWindowsByAgent.set(agent, extractAwbContextWindows(payload));
  effortsByAgent.set(agent, extractAwbEfforts(payload));
  if (changed) log.debug('awb model catalog snapshot updated', { agent, count: ids.length });
}

/** 该 agent 目录里的有序模型 id;还没读到过任何一次目录时返回 null(= 不知道,别做判断)。 */
export function getAwbModelIdsSnapshot(agent: AgentKind = 'claude-code'): string[] | null {
  return modelIdsByAgent.get(agent) ?? null;
}

/**
 * Server 目录下发的该模型上下文窗口;没读到过目录、或这条目录项没带窗口 → null
 * (= 不知道,调用方保持原有判定,不要估算)。
 *
 * 同时按裸 id 与 `[1m]` 后缀查:两种写法在会话表与 wire 上都出现过,与 Claude 侧
 * `resolveAwbModelContextWindowsJson` 同时登记两把键是同一个理由。
 */
export function getAwbModelContextWindow(
  agent: AgentKind,
  modelId: string | null | undefined,
): number | null {
  const windows = contextWindowsByAgent.get(agent);
  if (!windows) return null;
  const trimmed = (modelId ?? '').trim();
  if (!trimmed) return null;
  const bare = trimmed.endsWith('[1m]') ? trimmed.slice(0, -'[1m]'.length) : trimmed;
  return windows.get(trimmed) ?? windows.get(bare) ?? null;
}

/** Server 目录下发的该模型推理强度档位;没读到目录或该项没带 efforts → null(= 不知道)。 */
export function getAwbModelEfforts(
  agent: AgentKind,
  modelId: string | null | undefined,
): Effort[] | null {
  const efforts = effortsByAgent.get(agent);
  const trimmed = (modelId ?? '').trim();
  if (!efforts || !trimmed) return null;
  const bare = trimmed.endsWith('[1m]') ? trimmed.slice(0, -'[1m]'.length) : trimmed;
  return efforts.get(trimmed) ?? efforts.get(bare) ?? null;
}

/** 换账号 / 切认证模式后作废,避免拿上一个租户的目录去对账。 */
export function resetAwbModelCatalogSnapshot(): void {
  modelIdsByAgent.clear();
  contextWindowsByAgent.clear();
  effortsByAgent.clear();
  capabilitiesByAgent.clear();
}
