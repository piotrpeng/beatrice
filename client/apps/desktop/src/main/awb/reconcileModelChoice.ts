/**
 * 本地存过的模型选择 vs. 服务端目录 —— 失效判定与降级目标。
 *
 * 背景:服务端的模型分组只在**列目录**时生效(`allowed_model_ids` 过滤 `list_models`),
 * 发送时不校验。所以管理员把某个模型移出分组后,该模型只是从客户端的选择器里消失 ——
 * 任何在别处**存过**这个模型 id 的地方(子agent 覆盖、定时任务…)仍会照旧把它发出去,
 * 权限收窄事实上不生效。
 *
 * 修法不是去发送时拦截(那要动 wire 契约,且订阅模式下模型名本就不归我们管),而是在
 * 客户端**拿到新目录**的那一刻,把本地存过的失效模型就地降级 —— 让「目录里看不见」和
 * 「本地不再选它」变成同一件事。范围只限「用户选的、且按引擎目录取的」存量:管理员配的
 * 平台级辅助模型、以及另一套词汇表的幽灵能力覆盖都不在内
 * (见 docs/adr/0015-模型分组的效力边界与客户端降级.md)。
 *
 * 本模块只做纯判断(输入:存的值 + 目录;输出:降级结果),可单测;落盘由调用方做。
 * 与 `reconcileSessionModel`(会话主模型对账)同一口径:**只在确知目录内容、且模型确实
 * 不在其中时才动**;目录未知/为空一律不动(一次拉取失败不该误清用户配置)。
 */

import { bareModelId } from './reconcileSessionModel.js';

export interface ReconcileModelChoiceInput {
  /** 本地存的模型 id(null/空 = 本来就没指定,不动)。 */
  model: string | null | undefined;
  /** 该引擎当前目录里的模型 id;null 或空 = 不知道,不做任何判断。 */
  catalogIds: string[] | null | undefined;
}

/**
 * 这个存过的模型是不是已经离开目录 —— 是则返回 `true`,调用方据此降级。
 *
 * 只在**确知**目录非空、且该 id 不在其中时返回 true。`[1m]` 后缀按裸 id 比对
 * (cc-mgr 那条路会给 1M 模型加后缀,目录 id 是裸的;不归一化会把好模型判死)。
 */
export function isModelChoiceStale(input: ReconcileModelChoiceInput): boolean {
  const current = (input.model ?? '').trim();
  if (!current) return false;
  const catalogIds = input.catalogIds;
  if (!catalogIds || catalogIds.length === 0) return false;
  const bare = bareModelId(current);
  return !catalogIds.some((id) => id === current || id === bare);
}

/**
 * 降级到哪个模型 —— 取目录第一个。
 *
 * 用于**必须有具体模型才能跑**的存量(定时任务):模型没了任务会整个跑不起来,
 * 换目录第一个与 `reconcileSessionModel` 对会话的处理一致(桌面新建会话也取第一个)。
 * 没有可用目录时返回 `null`,调用方保持原值不动。
 */
export function fallbackModelChoice(input: ReconcileModelChoiceInput): string | null {
  if (!isModelChoiceStale(input)) return null;
  const catalogIds = input.catalogIds ?? [];
  return catalogIds.find((id) => id.trim()) ?? null;
}
