import { contextUsagePercent, resolveDisplayContextWindow } from '@/lib/contextWindow';
import { getModelsForVendor } from '@/lib/modelDefinitions';

/**
 * 「该另起任务省 token」的上下文占用阈值(%)。
 *
 * 与圆环的视觉分级(>70 变黄 / >90 变红，见 ContextCapacityHover)刻意分开：那条是「快要
 * 满了」的告警色，这条是提前提醒，语义不同。判定用严格大于（与圆环同款），刚好等于阈值不提示。
 */
export const CONTEXT_USAGE_NOTICE_THRESHOLD_PCT = 60;

/** AWB Server 目录里的模型条目（只取窗口解析用到的两个字段）。 */
export interface AwbCatalogModel {
  id: string;
  contextWindow: number;
}

function findAwbModelWindow(
  model: string,
  awbModels?: ReadonlyArray<AwbCatalogModel> | null,
): number | undefined {
  if (!awbModels || awbModels.length === 0) return undefined;
  const bare = model.endsWith('[1m]') ? model.slice(0, -'[1m]'.length) : model;
  const hit =
    awbModels.find((m) => m.id === bare || m.id === model) ??
    awbModels.find((m) => m.id.endsWith(`/${bare}`));
  return hit && hit.contextWindow > 0 ? hit.contextWindow : undefined;
}

/**
 * 从 device capabilities 缓存 / AWB Server catalog 查模型声明的 contextWindow。
 * 拿不到时返回 undefined，由 resolveDisplayContextWindow 兜底到 200K。
 *
 * AWB 会话：优先用 Server model_list（awbModels）—— 本机 maker capabilities 通常只有
 * `deepseek/deepseek-v4-flash` 这类带前缀 id，裸 id `deepseek-v4-flash` 会 miss，窗口就会
 * 被 SDK 的未知模型默认值 200K 卡住。
 */
export function getModelContextWindow(
  model: string,
  vendorKey: 'cc' | 'codex' | 'pi',
  deviceId?: string,
  awbModels?: ReadonlyArray<AwbCatalogModel> | null,
): number | undefined {
  const serverWindow = findAwbModelWindow(model, awbModels);
  if (serverWindow) return serverWindow;
  const bare = model.endsWith('[1m]') ? model.slice(0, -'[1m]'.length) : model;
  const list = getModelsForVendor(vendorKey, deviceId);
  const found =
    list.find((m) => m.id === bare || m.id === model) ??
    list.find((m) => m.id.endsWith(`/${bare}`));
  return found?.contextWindow;
}

export interface SessionContextUsageInput {
  /** 最近一次 API call 的输入 token(上下文水位)，不是本轮累计。 */
  contextTokens: number;
  /** SDK 上报的窗口大小；0 = 未知。 */
  sdkContextWindow: number;
  model: string;
  vendorKey: 'cc' | 'codex' | 'pi';
  /** device-link 远程任务所属被控端 id；本机任务 undefined。 */
  deviceId?: string;
  /** AWB Server catalog 模型（1M 窗口的裸网关 id）。 */
  awbModels?: ReadonlyArray<AwbCatalogModel> | null;
  /**
   * 会话实际路由上已核实的窗口（shared/sessionContextWindow 的 resolveSessionContextWindow），
   * 只在运行时还没上报窗口时补缺。AWB / ssh:// 会话的目录由 Server catalog 合成，不带 contextWindowVerified，恒为 null，
   * 窗口仍由 awbModels 给出。
   */
  verifiedContextWindow: number | null;
}

/**
 * 结算某任务当前的上下文窗口与占用百分比 —— 圆环与占用提示的唯一口径。
 *
 * 窗口必须走 resolveDisplayContextWindow：SDK 对未知模型默认回 200K，AWB 的 1M 窗口模型
 * 直接用 SDK 值会被算成超 100%，一进任务就误报。
 */
export function resolveSessionContextUsage({
  contextTokens,
  sdkContextWindow,
  model,
  vendorKey,
  deviceId,
  awbModels,
  verifiedContextWindow,
}: SessionContextUsageInput): { contextWindow: number; percentage: number } {
  const contextWindow = resolveDisplayContextWindow({
    sdkContextWindow,
    verifiedContextWindow,
    modelContextWindow: getModelContextWindow(model, vendorKey, deviceId, awbModels),
    // Server 目录命中 = 该窗口是权威值:SDK 对它报默认 200K 时,更小的 Server 窗口也要生效。
    serverAuthoritative: findAwbModelWindow(model, awbModels) !== undefined,
  });
  return { contextWindow, percentage: contextUsagePercent(contextTokens, contextWindow) };
}
