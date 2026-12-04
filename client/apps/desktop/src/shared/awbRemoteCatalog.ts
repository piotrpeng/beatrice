/**
 * AWB remote model/capability catalog helpers.
 * Builds synthetic ProviderView + capabilities from Server model_list /
 * agent_capabilities so AWB sessions do not depend on the local provider catalog.
 */

import type { AgentKind, ProviderView } from '@cindy/model-providers';

export const AWB_PROVIDER_ID = 'awb-server';

/** Kwork Server 供得出目录的引擎。Pi 不在 Server 上跑,所以不在这里。 */
export type AwbCatalogAgent = Extract<AgentKind, 'claude-code' | 'codex'>;

/**
 * 收窄到 Server 供得出目录的引擎;供不出的返回 null。
 *
 * 不能把供不出的引擎悄悄折成 'claude-code' —— 那正是本文件修过的那个 bug 的形状
 * (一个引擎的目录被当成另一个引擎的用)。null 的语义是「AWB 目录对这个会话不适用」,
 * 由调用方据此关掉整条 AWB 目录链路。
 */
export function toAwbCatalogAgent(agent: string | null | undefined): AwbCatalogAgent | null {
  return agent === 'claude-code' || agent === 'codex' ? agent : null;
}

export interface AwbModelDescriptor {
  id: string;
  displayName: string;
  contextWindow: number;
  efforts: string[];
  defaultEffort: string | null;
  mode?: string;
  group?: string;
  supportsFastMode?: boolean;
}

export interface AwbNamedDescriptor {
  id: string;
  displayName: string;
  description?: string;
}

export interface AwbAgentCapabilities {
  availableModels: AwbModelDescriptor[];
  hasFastMode: boolean;
  effortLevels: AwbNamedDescriptor[];
  permissionModes: AwbNamedDescriptor[];
  supportsSessionAgentSwitch?: boolean;
  supportsSessionAgentSwitchCas?: boolean;
  planMode?: { supported: boolean; reason?: string };
  fork?: { supported: boolean; reason?: string };
  rewind?: { supported: boolean; reason?: string };
  manualCompact?: { supported: boolean; reason?: string };
}

export interface AwbModelWire {
  id: string;
  name?: string;
  display_name?: string;
  displayName?: string;
  context_window?: number;
  contextWindow?: number;
  mode?: string;
  /** per-model 推理强度档位（Server 端 override > 网关 capabilities > 启发式）。 */
  efforts?: string[];
  /** per-model 默认档位（缺省由客户端按 efforts 兜底）。 */
  default_effort?: string;
  defaultEffort?: string | null;
}

export interface AwbModelListResult {
  models: AwbModelWire[];
  default_model: string;
  source: string;
  auth_mode?: string;
  gateway_base?: string | null;
  error?: string | null;
  permission_modes?: Array<{
    id: string;
    display_name?: string;
    displayName?: string;
    description?: string;
  }>;
  effort_levels?: Array<{ id: string; display_name?: string; displayName?: string }>;
  engine?: string;
}

export interface AwbRemoteCatalog {
  providers: ProviderView[];
  capabilities: AwbAgentCapabilities;
  /**
   * 新会话的起点模型 —— 不是「默认模型」。网关模式下就是目录第一个;订阅模式
   * Server 会给一个(那边没有网关清单可取第一个)。目录为空 = null,由调用方
   * 提示「网关不可达」,而不是拿一个编出来的模型名顶上。
   */
  startModel: string | null;
  source: string;
  authMode: string | null;
  error: string | null;
}

function modelDisplayName(m: AwbModelWire): string {
  return String(m.display_name || m.displayName || m.name || m.id).trim() || m.id;
}

function modelContextWindow(m: AwbModelWire): number {
  // Server 目录恒带窗口;缺失按「未知」(0)处理,下游一律把 ≤0 当未知,不编数字。
  const n = Number(m.context_window ?? m.contextWindow);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Server 没下发档位(或目录拉取失败)时的兜底,按引擎各一份,与 Server 的
 * CLAUDE_/CODEX_PERMISSION_MODES、CLAUDE_/CODEX_EFFORTS 对齐。
 */
const DEFAULT_PERMISSION_MODES: Record<AwbCatalogAgent, AwbNamedDescriptor[]> = {
  'claude-code': [
    {
      id: 'ask',
      displayName: 'Ask permissions',
      description: 'Always ask before making changes',
    },
    {
      id: 'acceptEdits',
      displayName: 'Auto accept edits',
      description: 'Automatically accept all file edits',
    },
    {
      id: 'auto',
      displayName: 'Auto',
      description:
        'Auto-approve safe in-workspace actions; ask before out-of-workspace or risky ones',
    },
    {
      id: 'bypassPermissions',
      displayName: 'Bypass permissions',
      description: 'Accepts all permissions',
    },
  ],
  codex: [
    {
      id: 'ask',
      displayName: 'Default permissions',
      description: '工作区内可读写,需要更多权限时询问',
    },
    {
      id: 'auto',
      displayName: 'Auto',
      description: '工作区沙箱内自动执行,越界操作交给自动审查器;高风险操作可能拒绝或询问',
    },
    {
      id: 'bypassPermissions',
      displayName: 'Full access',
      description: '可改任意文件、跑联网命令,免询问;风险高',
    },
  ],
};

const DEFAULT_EFFORTS: AwbNamedDescriptor[] = [
  { id: 'low', displayName: 'Low' },
  { id: 'medium', displayName: 'Medium' },
  { id: 'high', displayName: 'High' },
];

const DEFAULT_EFFORT_LEVELS: Record<AwbCatalogAgent, AwbNamedDescriptor[]> = {
  'claude-code': DEFAULT_EFFORTS,
  codex: [
    ...DEFAULT_EFFORTS,
    { id: 'xhigh', displayName: 'Extra High' },
    { id: 'max', displayName: 'Max' },
    { id: 'ultra', displayName: 'Ultra' },
  ],
};

function wireModelsToDescriptors(models: AwbModelWire[]): AwbModelDescriptor[] {
  const out: AwbModelDescriptor[] = [];
  const seen = new Set<string>();
  for (const m of models) {
    const id = String(m.id || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const efforts =
      Array.isArray(m.efforts) && m.efforts.length > 0
        ? [...m.efforts]
        : DEFAULT_EFFORTS.map((e) => e.id);
    const defaultEffort =
      (m.default_effort || m.defaultEffort || '').trim() ||
      (efforts.includes('high') ? 'high' : (efforts[efforts.length - 1] ?? null));
    out.push({
      id,
      displayName: modelDisplayName(m),
      contextWindow: modelContextWindow(m),
      efforts,
      defaultEffort: efforts.includes(defaultEffort) ? defaultEffort : (efforts[0] ?? null),
      mode: String(m.mode || 'chat'),
      group: id.toLowerCase().includes('deepseek') ? 'china' : 'ungrouped',
      supportsFastMode: false,
    });
  }
  return out;
}

/** 各引擎在网关上游实际说的 wire protocol —— Claude 走 Messages,Codex 走 Responses。 */
const AGENT_WIRE_PROTOCOL: Record<AwbCatalogAgent, 'anthropic-messages' | 'openai-responses'> = {
  'claude-code': 'anthropic-messages',
  codex: 'openai-responses',
};

const AGENT_LOGO_KIND: Record<AwbCatalogAgent, 'anthropic' | 'openai'> = {
  'claude-code': 'anthropic',
  codex: 'openai',
};

/**
 * `agent` 决定合成来源声明支持哪个引擎。目录本身是**按引擎**向 Server 取的
 * (`agent_capabilities({agent})`),所以这里必须把模型挂在同一个引擎名下 ——
 * 挂错了,`connectedProvidersForAgent(providers, 'codex')` 一个来源都找不到,
 * 模型选择器直接是「暂无可用来源」空态。
 */
export function buildAwbProviderView(
  models: AwbModelWire[],
  agent: AwbCatalogAgent,
  opts?: { name?: string },
): ProviderView {
  const catalogModels = wireModelsToDescriptors(models).map((d) => ({
    id: d.id,
    name: d.displayName,
    contextWindow: d.contextWindow,
    efforts: d.efforts as Array<'low' | 'medium' | 'high'>,
    defaultEffort: d.defaultEffort as 'low' | 'medium' | 'high' | null,
    mode: d.mode,
    group: d.group,
    supportsFastMode: false,
  }));
  return {
    id: AWB_PROVIDER_ID,
    name: opts?.name || 'Kwork Server',
    source: 'user',
    agents: [agent],
    auth: { method: 'managed' },
    access: { kind: 'managed' },
    routing: {
      // 合成的展示用供应商:AWB 会话由 Server 侧的引擎进程发起,本机不做上游路由,
      // 所以没有 upstream 可填,也不需要本机凭证。
      [agent]: { wireProtocol: AGENT_WIRE_PROTOCOL[agent], upstream: '', authStrategy: 'none' },
    },
    models: {
      [agent]: catalogModels,
    },
    connected: true,
    logoKind: AGENT_LOGO_KIND[agent],
  };
}

export function buildAwbCapabilitiesFromModels(
  models: AwbModelWire[],
  agent: AwbCatalogAgent,
  extras?: {
    permissionModes?: AwbNamedDescriptor[];
    effortLevels?: AwbNamedDescriptor[];
  },
): AwbAgentCapabilities {
  return {
    availableModels: wireModelsToDescriptors(models),
    hasFastMode: false,
    effortLevels: extras?.effortLevels?.length ? extras.effortLevels : DEFAULT_EFFORT_LEVELS[agent],
    permissionModes: extras?.permissionModes?.length
      ? extras.permissionModes
      : DEFAULT_PERMISSION_MODES[agent],
    supportsSessionAgentSwitch: false,
    supportsSessionAgentSwitchCas: false,
    planMode: { supported: false, reason: 'not-implemented' },
    fork: { supported: false, reason: 'not-implemented' },
    rewind: { supported: true },
    // List-shape / empty catalogs only (no Server caps). Ring compact is claude-input,
    // not session_compact. This flag advertises capability, not the channel.
    manualCompact: { supported: true },
  };
}

/**
 * Accept either model_list wire shape or agent_capabilities (camelCase models).
 *
 * `agent` 是这份 payload 是**向哪个引擎要的** —— 调用方(useAwbRemoteCatalog)
 * 按引擎分缓存、分别拉取,合成来源必须挂回同一个引擎名下。
 */
export function parseAwbRemoteCatalog(raw: unknown, agent: AwbCatalogAgent): AwbRemoteCatalog {
  if (!raw || typeof raw !== 'object') {
    throw new Error('invalid AWB catalog payload');
  }
  const o = raw as Record<string, unknown>;

  // Prefer agent_capabilities shape when availableModels present.
  if (Array.isArray(o.availableModels) && o.availableModels.length > 0) {
    const caps = o as unknown as AwbAgentCapabilities & {
      defaultModel?: string;
      source?: string;
      auth_mode?: string;
      authMode?: string;
      error?: string | null;
    };
    const models: AwbModelWire[] = caps.availableModels.map((m) => ({
      id: m.id,
      displayName: m.displayName,
      contextWindow: m.contextWindow,
      mode: m.mode,
      efforts: m.efforts,
      defaultEffort: m.defaultEffort,
    }));
    // 归一化后的 descriptors：无 efforts 的模型兜底三段档位，保证 capabilities 与
    // provider 模型列表逐字节一致（都经 wireModelsToDescriptors）。
    const normalizedModels = wireModelsToDescriptors(models);
    // 没有「默认模型」这个概念——Server 两种认证模式都给 null,起点就是目录第一个。
    const startModel =
      (typeof caps.defaultModel === 'string' && caps.defaultModel) ||
      caps.availableModels[0]?.id ||
      null;
    return {
      providers: [buildAwbProviderView(models, agent)],
      capabilities: {
        availableModels: normalizedModels,
        hasFastMode: !!caps.hasFastMode,
        effortLevels: caps.effortLevels?.length ? caps.effortLevels : DEFAULT_EFFORT_LEVELS[agent],
        permissionModes: caps.permissionModes?.length
          ? caps.permissionModes
          : DEFAULT_PERMISSION_MODES[agent],
        supportsSessionAgentSwitch: false,
        supportsSessionAgentSwitchCas: false,
        planMode: caps.planMode ?? { supported: false, reason: 'not-implemented' },
        fork: caps.fork ?? { supported: false, reason: 'not-implemented' },
        rewind: caps.rewind ?? { supported: false, reason: 'not-implemented' },
        manualCompact: caps.manualCompact ?? { supported: false, reason: 'not-implemented' },
      },
      startModel,
      source: typeof caps.source === 'string' ? caps.source : 'server',
      authMode:
        (typeof caps.auth_mode === 'string' && caps.auth_mode) ||
        (typeof caps.authMode === 'string' && caps.authMode) ||
        null,
      error: typeof caps.error === 'string' ? caps.error : null,
    };
  }

  const list = o as unknown as AwbModelListResult;
  // 空列表是 Server 的真实状态(该引擎没配模型),照常返回空目录,不当成读取失败。
  const models = Array.isArray(list.models) ? list.models : [];
  const permissionModes: AwbNamedDescriptor[] = (list.permission_modes ?? []).map((p) => ({
    id: p.id,
    displayName: p.display_name || p.displayName || p.id,
    description: p.description,
  }));
  const effortLevels: AwbNamedDescriptor[] = (list.effort_levels ?? []).map((e) => ({
    id: e.id,
    displayName: e.display_name || e.displayName || e.id,
  }));
  const startModel = String(list.default_model || models[0]?.id || '') || null;
  return {
    providers: [buildAwbProviderView(models, agent)],
    capabilities: buildAwbCapabilitiesFromModels(models, agent, {
      permissionModes: permissionModes.length ? permissionModes : undefined,
      effortLevels: effortLevels.length ? effortLevels : undefined,
    }),
    startModel,
    source: String(list.source || 'server'),
    authMode: typeof list.auth_mode === 'string' ? list.auth_mode : null,
    error: typeof list.error === 'string' ? list.error : null,
  };
}

/** Static offline fallback when server unreachable but session is AWB-bound. */
export function catalogContainsModel(
  catalog:
    | {
        // useAwbRemoteCatalog 在目录未就绪时 capabilities 为 null,这里按可空吃。
        capabilities?: AwbRemoteCatalog['capabilities'] | null;
        providers?: AwbRemoteCatalog['providers'];
      }
    | null
    | undefined,
  modelId: string | null | undefined,
): boolean {
  const id = String(modelId || '').trim();
  if (!id) return false;
  const bare = id.endsWith('[1m]') ? id.slice(0, -'[1m]'.length) : id;
  if (catalog?.capabilities?.availableModels.some((m) => m.id === id || m.id === bare)) {
    return true;
  }
  return (catalog?.providers ?? []).some((provider) =>
    Object.values(provider.models).some((models) =>
      (models ?? []).some((m) => m.id === id || m.id === bare),
    ),
  );
}

/**
 * Server 够不着时的空目录。以前这里会编一个模型条目顶上,那等于把一个猜出来的
 * 模型名交给模型选择器和新会话 —— 网关未必供得出来,发过去就是 404。现在返回
 * 空目录 + error,UI 显示「目录读取失败」,用户重试而不是撞上一次失败的发送。
 */
export function fallbackAwbRemoteCatalog(agent: AwbCatalogAgent): AwbRemoteCatalog {
  const models: AwbModelWire[] = [];
  return {
    providers: [buildAwbProviderView(models, agent)],
    capabilities: buildAwbCapabilitiesFromModels(models, agent),
    startModel: null,
    source: 'unavailable',
    authMode: null,
    error: 'AWB catalog unavailable',
  };
}
