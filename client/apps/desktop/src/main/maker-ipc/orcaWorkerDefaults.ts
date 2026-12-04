// Modified by the Kwork project.
import type { AgentKind } from '@cindy/maker-core';
import { isAwbBackedSession } from '../../shared/awbProfile.js';
import { isAwbProductModeEnabled } from '../../shared/awbProductMode.js';
import { isSubscriptionDirectModel } from '../../shared/subscriptionModels.js';
import type {
  OrcaLeadSessionSnapshot, OrcaWorkerCreateParams, OrcaWorkerCreationDeps,
  OrcaWorkerCreationResult, OrcaWorkerProviderRoutingContext,
} from './orcaWorkerCreationService.js';

export type OrcaWorkerCreateRequest = Omit<OrcaWorkerCreateParams, 'agent'> & {
  agent?: AgentKind;
  /** MCP 使用面板最后提交选择；手动创建已经提供明确值。 */
  useCreationPrefs?: boolean;
};
export interface WorkerDefaultsResolution {
  source: 'memory' | 'original-policy' | 'explicit';
  fallbackReason?: string;
}
type Resolution = {
  ok: true;
  params: OrcaWorkerCreateParams;
  defaults: WorkerDefaultsResolution;
  routing?: OrcaWorkerProviderRoutingContext;
} | Extract<OrcaWorkerCreationResult, { ok: false }>;
const agents: AgentKind[] = ['claude-code', 'codex', 'pi'];
const invalid = (message: string): Resolution => ({ ok: false, errorCode: 'INVALID_PARAMS', message });

/** 在数量/重名准入后解析；完整记忆失效时不泄漏其中任一默认字段。 */
export async function resolveWorkerCreationDefaults(
  input: OrcaWorkerCreateRequest,
  lead: OrcaLeadSessionSnapshot,
  deps: Pick<OrcaWorkerCreationDeps,
    'getCreationSelection' | 'getProviderRoutingContext' | 'getAvailableModels' | 'getAwbCatalogModelIds' | 'getAwbCatalogModels'>,
): Promise<Resolution> {
  const original: WorkerDefaultsResolution = {
    source: input.agent !== undefined && input.model !== undefined ? 'explicit' : 'original-policy',
  };
  const remembered = input.useCreationPrefs && input.providerId === undefined
    ? deps.getCreationSelection?.() : null;
  const awb = isAwbProductModeEnabled() && isAwbBackedSession(lead.workingDir, lead.remoteHostId);
  let routing: OrcaWorkerProviderRoutingContext | undefined;
  const catalog = async () => routing ??= await deps.getProviderRoutingContext();
  const mayRemember = remembered && !(input.agent !== undefined && input.model !== undefined)
    && (input.agent === undefined || input.agent === remembered.agent)
    && (input.model === undefined || input.model === remembered.model);
  let fallbackReason: string | undefined;
  if (mayRemember) {
    if (remembered.agentDeviceId !== null) {
      fallbackReason = 'the saved Agent computer is not the current execution computer';
    } else if (awb) {
      const models = await deps.getAwbCatalogModels?.(remembered.agent).catch(() => null);
      const model = models?.find((item) => item.id === remembered.model);
      if (remembered.agent === 'pi' || !model) {
        fallbackReason = 'the saved model is unavailable in the Server catalog';
      } else if (input.effort === undefined && remembered.effort !== ''
        && !model.efforts?.includes(remembered.effort)) {
        fallbackReason = 'the saved reasoning effort is unavailable in the Server catalog';
      } else if (input.fast === undefined && remembered.fast && model.supportsFastMode !== true) {
        fallbackReason = 'the saved Fast mode is unavailable in the Server catalog';
      }
    } else {
      try {
        const route = await catalog();
        const providers = route.availability[remembered.agent];
        const providerId = remembered.providerId
          ?? route.resolveDefaultProviderIdForModel(remembered.agent, remembered.model);
        const provider = providers.find((item) => item.id === providerId);
        const model = deps.getAvailableModels(remembered.agent).find((item) => item.id === remembered.model);
        const tuning = provider?.effortMetaByModel?.[remembered.model] ?? model;
        if (!model || !provider?.models.includes(remembered.model)) {
          fallbackReason = 'the saved provider or model is unavailable';
        } else if (lead.remoteHostId && (remembered.agent === 'pi'
          || isSubscriptionDirectModel(remembered.model) || provider.chatBridgedCodex)) {
          fallbackReason = 'the saved route is incompatible with SSH workers';
        } else if (input.effort === undefined && remembered.effort !== ''
          && !(tuning?.efforts ?? []).includes(remembered.effort)) {
          fallbackReason = 'the saved reasoning effort is unavailable';
        } else if (input.fast === undefined && remembered.fast
          && !(provider.fastModels?.includes(remembered.model) ?? model.supportsFastMode)) {
          fallbackReason = 'the saved Fast mode is unavailable';
        }
      } catch {
        fallbackReason = 'the provider catalog is unavailable';
      }
    }
    if (!fallbackReason) return {
      ok: true,
      params: {
        ...input, agent: remembered.agent, model: remembered.model,
        providerId: awb ? null : remembered.providerId,
        effort: input.effort ?? ((remembered.effort || undefined) as OrcaWorkerCreateParams['effort']),
        fast: input.fast ?? remembered.fast,
      },
      defaults: { source: 'memory' }, routing,
    };
    fallbackReason = `Saved route (${remembered.agent}, ${remembered.model}) is unavailable: ${fallbackReason}.`;
  }
  let agent = input.agent;
  if (!agent && input.model) {
    const matches: AgentKind[] = [];
    try {
      for (const candidate of agents) {
        if (awb) {
          if (candidate !== 'pi' && (await deps.getAwbCatalogModelIds(candidate))?.includes(input.model)) matches.push(candidate);
        } else {
          const route = await catalog();
          if (deps.getAvailableModels(candidate).some((model) => model.id === input.model)
            && route.availability[candidate].some((provider) => provider.models.includes(input.model!)
              && (!input.providerId || provider.id === input.providerId))) matches.push(candidate);
        }
      }
    } catch {
      return invalid(`${fallbackReason ? `${fallbackReason} ` : ''}Cannot infer agent from the current catalog; specify agent and retry.`);
    }
    if (matches.length === 1) agent = matches[0];
  }
  if (!agent) return invalid(`${fallbackReason ? `${fallbackReason} ` : ''}Specify agent: no applicable complete Worker selection is available, or the model belongs to multiple agents.`);
  return {
    ok: true, params: { ...input, agent }, routing,
    defaults: fallbackReason
      ? { source: 'original-policy', fallbackReason: `${fallbackReason} Used the original defaults policy.` }
      : original,
  };
}
