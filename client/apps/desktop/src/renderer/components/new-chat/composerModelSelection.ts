// Modified by the Kwork project.
import type { AgentKind } from '@/hooks/useAgentCapabilities';
import type { Effort } from '@/lib/userPreferences.types';

/** Composer 展示的一份完整模型配置(引擎 / 模型 / 来源 / 深度 / Fast)。 */
export interface ComposerSelectionProfile {
  agentKind: AgentKind;
  model: string;
  providerId: string | null;
  effort: Effort | null;
  fastMode: boolean;
}

/** 会话当前值:引擎身份没加载完时为 null(不拿某个引擎冒充),深度恒有值。 */
export type ComposerCurrentSelection = Omit<ComposerSelectionProfile, 'agentKind' | 'effort'> & {
  agentKind: AgentKind | null;
  effort: Effort;
};

/**
 * Keep every displayed axis on one authoritative snapshot, including explicit null/false.
 *
 * 优先级:已登记的跨引擎切换意图 > 本端乐观改选(远程 / AWB 写库在途) > 会话当前值。
 * 上游另有 main 侧运行时投影(runtimeEffective / runtimePending)作为当前值与待生效值,
 * 本仓没有那条投影链路(AWB / SSH 切模型只落本地 sessions 表),不接。
 */
export function resolveComposerModelSelection(input: {
  current: ComposerCurrentSelection;
  intent?: {
    target: AgentKind;
    model: string;
    providerId: string | null;
    effort?: Effort | null;
    fastMode?: boolean;
  } | null;
  optimistic?: {
    model: string;
    providerId: string | null;
    effort: Effort;
    fastMode: boolean;
  } | null;
}) {
  const current = input.current;
  const next = input.intent
    ? {
        agentKind: input.intent.target,
        model: input.intent.model,
        providerId: input.intent.providerId,
        effort: input.intent.effort ?? null,
        fastMode: input.intent.fastMode ?? false,
      }
    : input.optimistic
      ? { ...input.optimistic, agentKind: current.agentKind }
      : null;
  return { current, display: next ?? current, pending: next !== null };
}
