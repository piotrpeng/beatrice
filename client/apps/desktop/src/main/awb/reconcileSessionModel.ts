/**
 * 会话模型对账 —— 让「chip 显示的」和「实际发送的」是同一个模型。
 *
 * 背景:sessions 表里存的模型 id 可能已经不在 AWB 目录里了(平台切认证模式、网关
 * 下线某个模型)。输入框对此**已经**有回落(ChatInput 的 catalogContainsModel 分支
 * 会改用目录第一个来显示),但 createOpts 取的是 sessions 表原值,于是 chip 显示
 * 一个模型、spawn 与 Auto 审阅用的是另一个 —— 比单纯发不出去更糟,因为用户看到的
 * 是个能用的模型名。
 *
 * 这里补上执行侧的那一半:建 createOpts 时对一次账,不在目录里就换成目录第一个,
 * 与输入框的回落口径一致。
 */

/** `xxx[1m]` / dated 后缀是 wire 串写法,目录 id 是裸的 —— 比对前先归一化。 */
export function bareModelId(modelId: string): string {
  const trimmed = modelId.trim();
  return trimmed.endsWith('[1m]') ? trimmed.slice(0, -'[1m]'.length) : trimmed;
}

export interface ReconcileModelInput {
  /** 会话当前的模型 id(sessions 表值)。 */
  model: string | null | undefined;
  /** 目录里的有序模型 id;null = 还没读到过目录(不知道,不做判断)。 */
  catalogIds: string[] | null;
  /** 该会话是否跑在 Kwork Server 上(AWB 或 ssh:// 项目)。 */
  awbBacked: boolean;
}

/**
 * 返回应当实际使用的模型 id;`null` 表示无需改动(沿用原值)。
 *
 * 只在**确知**目录内容且模型确实不在其中时才替换。目录未知、目录为空、会话不走
 * Server、模型本来就在目录里 —— 一律不动。
 */
export function reconcileSessionModel(input: ReconcileModelInput): string | null {
  if (!input.awbBacked) return null;
  const current = (input.model ?? '').trim();
  if (!current) return null;
  const catalogIds = input.catalogIds;
  if (!catalogIds || catalogIds.length === 0) return null;
  const bare = bareModelId(current);
  if (catalogIds.some((id) => id === current || id === bare)) return null;
  return catalogIds[0] ?? null;
}
