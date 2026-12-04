// Modified by the Kwork project.
import type { AgentKind, Catalog, CatalogModel } from '@cindy/model-providers';
import { dbToMakerAgentKind } from './agentKindConversion';

/** Route identity carried by both persisted sessions and their renderer projection. */
export interface ContextWindowSession {
  agentKind?: string | null;
  model?: string | null;
  providerId?: string | null;
}

/**
 * 解析某条**具体路由**上该模型已核实的上下文窗口上限；没有则返回 null。
 *
 * 为什么不能按 id 查 `availableModels`：那是跨 provider union + 首见去重的扁平表，同一
 * model id 可以由多个 provider 提供（订阅直连发现的 `gpt-5.6-sol` 注入 `openai`、网关下发
 * 的同 id 落在 `xd`；自定义 provider 也可能与内置重名），去重后 provider 归属就丢了。用错
 * 路由的上限去收敛运行期上报值，比不收敛更糟。
 *
 * 所以收敛的取值交给 host —— 只有它同时持有完整目录与 provider 维度：
 * - 给了 `providerId`（会话实际路由）→ 只认该 provider 的条目。
 * - 没给（默认路由 / 解析不出）→ 要求全目录对该 id **无歧义**：恰好一个候选才用它。
 * - 候选未标记 `contextWindowVerified` → null（那是派生兜底值，只够展示，见该字段注释）。
 *
 * 返回 null 一律意味着「不收敛」，也就是改动前的行为（fail-safe）。
 */
export function resolveVerifiedContextWindow(
  catalog: Pick<Catalog, 'providers'>,
  agent: AgentKind,
  providerId: string | null | undefined,
  modelId: string,
): number | null {
  const candidates: CatalogModel[] = [];
  for (const provider of catalog.providers) {
    if (provider.routing[agent]?.disabled === true) continue;
    if (providerId && provider.id !== providerId) continue;
    for (const model of provider.models[agent] ?? []) {
      if (model.id === modelId) candidates.push(model);
    }
  }
  if (candidates.length !== 1) return null;
  const only = candidates[0];
  if (only.contextWindowVerified !== true) return null;
  return Number.isFinite(only.contextWindow) && only.contextWindow > 0 ? only.contextWindow : null;
}

/** Pi's runtime window can differ from its catalog; preserve its saved snapshot. */
export function resolveSessionContextWindow(
  catalog: Pick<Catalog, 'providers'>,
  session: ContextWindowSession,
): number | null {
  if (!session.model || session.agentKind === 'pi') return null;
  return resolveVerifiedContextWindow(
    catalog,
    dbToMakerAgentKind(session.agentKind),
    session.providerId,
    session.model,
  );
}

/** Read-only projection: retain token counts and storage, refresh only the denominator. */
export function projectSessionContextWindow<
  T extends ContextWindowSession & { contextWindow: number },
>(session: T, resolve?: (session: ContextWindowSession) => number | null): T {
  const window = resolve?.(session);
  return window && Number.isFinite(window) && window > 0 && window !== session.contextWindow
    ? { ...session, contextWindow: window }
    : session;
}
