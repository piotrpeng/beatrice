/**
 * 非 XD 渠道的参考报价投影。
 *
 * 数据只来自公共 Model Registry 与用户覆盖，用于 BYOK / 订阅价值估算。Kwork AI
 * Gateway 的模型与售价由 modelPricing.ts 独占维护，本模块显式拒绝 XD 数据。
 */
// Modified by the Kwork project.

import { BrowserWindow } from 'electron';

import { BUNDLED_CATALOG } from '@cindy/model-providers';

import {
  getModelPriceQuote,
  providerReferencePriceQuote,
  registryPricingCatalog,
  subscriptionDirectPriceQuote,
} from '../../shared/modelPriceQuote.js';
import type { ModelPriceQuote, ModelPricingCatalog } from '../../shared/regionalMoney.js';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import {
  applyModelPriceOverrides,
  mergeStoredModelPriceOverride,
  type ModelPriceOverridesSnapshot,
} from './modelPriceOverrideStore.js';

export type { ModelPriceOverridesSnapshot } from './modelPriceOverrideStore.js';
export { readModelPriceOverridesSnapshot } from './modelPriceOverrideStore.js';

export const REFERENCE_MODEL_PRICING_CHANGED_CHANNEL = 'usage:reference-model-pricing-changed';

/** Catalog 刷新只重建非 XD 参考价；registryPricingCatalog 本身也会过滤 XD route。 */
export function getReferenceModelPricing(): ModelPricingCatalog {
  const registry = getActiveCatalog().modelRegistry;
  return applyModelPriceOverrides(registryPricingCatalog(registry), registry);
}

/**
 * 当前目录 registry 里的参考价，缺价时退回随包 registry。
 *
 * 远端公共目录的 registry 比随包新时会整份顶替随包那份（source.ts 的
 * selectNewerModelRegistry），而它未必收录平台在用的模型 —— 实测远端 2026-09-22 那份
 * 有 gpt-6-astra 却没有 gpt-6-luna，订阅价值因此估不出来。远端有价的照用远端（保住
 * 上游的价格更正），只在远端缺价时才用随包补的那份。
 */
function referenceQuote(
  providerId: string,
  modelId: string,
  opts: Parameters<typeof providerReferencePriceQuote>[3],
): ModelPriceQuote | undefined {
  const registry = getActiveCatalog().modelRegistry;
  return (
    providerReferencePriceQuote(providerId, modelId, registry, opts) ??
    (registry === BUNDLED_CATALOG.modelRegistry
      ? undefined
      : providerReferencePriceQuote(providerId, modelId, BUNDLED_CATALOG.modelRegistry, opts))
  );
}

export function broadcastReferenceModelPricing(): void {
  const pricing = getReferenceModelPricing();
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send(REFERENCE_MODEL_PRICING_CHANGED_CHANNEL, pricing);
    }
  }
}

/** 按显式来源估算 Codex 订阅轮价值，不读取 XD Gateway 报价。 */
export function getCodexProviderSubscriptionValuePrice(
  providerId: string,
  modelId: string,
  pricing: ModelPricingCatalog | null | undefined,
  at?: string | Date,
  overrides?: ModelPriceOverridesSnapshot,
): ModelPriceQuote | undefined {
  if (providerId === 'xd') return undefined;
  const effective = getModelPriceQuote(pricing, providerId, modelId, 'codex');
  if (effective?.source === 'user-override') {
    if (at === undefined) return effective;
    return (
      mergeStoredModelPriceOverride(
        { providerId, agent: 'codex', modelId: effective.modelId },
        referenceQuote(providerId, effective.modelId, { agent: 'codex', at }),
        overrides,
      ) ?? effective
    );
  }
  const reference = referenceQuote(providerId, modelId, { agent: 'codex', at });
  return reference ?? (at === undefined ? effective : undefined);
}

export function getCodexSubscriptionValuePrice(
  modelId: string,
  pricing: ModelPricingCatalog | null | undefined,
  at?: string | Date,
  overrides?: ModelPriceOverridesSnapshot,
): ModelPriceQuote | undefined {
  return getCodexProviderSubscriptionValuePrice('openai', modelId, pricing, at, overrides);
}

export function getClaudeSubscriptionValuePrice(
  modelId: string,
  pricing: ModelPricingCatalog | null | undefined,
  at?: string | Date,
  overrides?: ModelPriceOverridesSnapshot,
): ModelPriceQuote | undefined {
  const effective = getModelPriceQuote(pricing, 'anthropic', modelId, 'claude-code');
  if (effective?.source === 'user-override') {
    if (at === undefined) return effective;
    return (
      mergeStoredModelPriceOverride(
        { providerId: 'anthropic', agent: 'claude-code', modelId: effective.modelId },
        referenceQuote('anthropic', effective.modelId, { agent: 'claude-code', at }),
        overrides,
      ) ?? effective
    );
  }
  const reference = referenceQuote('anthropic', modelId, { agent: 'claude-code', at });
  return reference ?? (at === undefined ? effective : undefined);
}

export function getSubscriptionDirectValuePrice(
  modelId: string,
  agent?: 'claude-code' | 'codex',
  pricing?: ModelPricingCatalog | null,
  at?: string | Date,
  overrides?: ModelPriceOverridesSnapshot,
): ModelPriceQuote | undefined {
  const registry = getActiveCatalog().modelRegistry;
  const fallback = subscriptionDirectPriceQuote(modelId, registry, agent, at);
  const routingQuote = fallback ?? subscriptionDirectPriceQuote(modelId, registry, agent);
  if (!routingQuote || routingQuote.providerId === 'xd') return undefined;
  const effective = getModelPriceQuote(pricing, routingQuote.providerId, modelId, agent);
  const quote =
    effective?.source === 'user-override'
      ? at === undefined || agent === undefined
        ? effective
        : (mergeStoredModelPriceOverride(
            { providerId: effective.providerId, agent, modelId: effective.modelId },
            providerReferencePriceQuote(effective.providerId, effective.modelId, registry, {
              agent,
              at,
            }),
            overrides,
          ) ?? effective)
      : fallback;
  if (!quote) return undefined;
  return {
    ...quote,
    modelId,
    source: quote.source === 'provider-reference' ? 'subscription-reference' : quote.source,
  };
}
