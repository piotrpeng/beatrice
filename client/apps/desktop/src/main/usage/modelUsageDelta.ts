/**
 * modelUsageDelta — Claude SDK modelUsage 累计值 → per-turn delta 的纯函数。
 *
 * 背景: Claude SDK done 事件的 `modelUsage: Record<model, ModelUsage>` 与
 * `total_cost_usd` 同语义 — 都是**子进程内累计**, 不是 per-turn。要写入
 * daily_model_usage 表必须 cumulative - lastReported (与 register.ts 的
 * lastReportedCostUsdBySession 同款手法)。
 *
 * 子进程重 spawn (强杀后 resume / 崩溃重启) 后累计值归零, 按没有基线处理 (见下文
 * 「重连回来的会话没有基线」); 各字段差值另外钳到 >= 0。
 *
 * ## 已知上游行为: output 归属可能滞后一轮
 *
 * 部分路由(实测 Vertex, requestId 前缀 msg_vrtx_)在 done 事件时点报出的 modelUsage
 * 尚未结算本轮的输出 token: 一条几千 token 的长回复只报个位数 output, 差额在下一轮的
 * delta 里补上。result.usage 与 modelUsage 两个源同时滞后, 所以客户端在 done 时刻拿
 * 不到正确值 —— 总量不丢, 但**归属会错位一轮**, 表现为某条消息的费用明显偏低、下一条
 * 明显偏高。
 *
 * 这里不做纠正: 把 output 挪到别处需要知道"本轮真实输出是多少", 而两个可用数据源都
 * 还没结算; 猜一个值会把"归属错位"升级成"金额算错"。detectOutputLag 只把可疑轮次标出
 * 来供日志定位与 TPS 可靠性门禁，不参与任何计费或 token 纠正。
 *
 * ## 重连回来的会话没有基线
 *
 * cc-mgr daemon 是 setsid 持久化的, 桌面关掉它不死; 应用重启后 attach 回同一个还活着
 * 的 query。那个子进程的累计值一路涨着, 而基线只活在上一个主进程的内存里 —— 拿 0 当
 * 基线, 这条会话重启前的全部 token 会被当成"这一轮"再记一遍。
 *
 * 反过来, Server 强杀回收会话后 resume 重起, CLI 来不及存累计值, 新进程从 0 累计;
 * 比上一轮的基线小, 同样算没有基线。两个来源解决它:
 *   - done 事件的 modelUsageCumulativeStartsAtZero: 这个 query 是不是全新起的;
 *   - done 事件的 usageSegments: 本轮各次请求的实测用量, 与累计值互相独立。
 * 判定逻辑见 computeModelUsageDeltas 里的三档注释。
 *
 * 纯函数、零 Electron 依赖 — 可直接单测。
 */
// Modified by the Kwork project.

/** SDK modelUsage 单模型条目里我们关心的字段 (其余忽略)。 */
export interface ModelUsageCumulative {
  costUSD: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
}

/**
 * 本轮**实际观测到**的单模型用量 —— 来自 translator 按请求攒的 usageSegments,
 * 与 SDK 那份子进程累计值互相独立。没有基线时用它顶上, 就不必整轮跳过。
 */
export interface ObservedModelTurnUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
}

/** 单模型 per-turn 增量。 */
export interface ModelUsageDeltaEntry {
  model: string;
  costUsdDelta: number;
  inputTokensDelta: number;
  outputTokensDelta: number;
  cacheReadTokensDelta: number;
  cacheCreateTokensDelta: number;
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
}

/** 把 SDK 原始条目清洗成全数字快照 (缺字段 / 脏值归 0)。 */
function sanitize(raw: unknown): ModelUsageCumulative {
  const r = (raw ?? {}) as Record<string, unknown>;
  return {
    costUSD: num(r.costUSD),
    inputTokens: num(r.inputTokens),
    outputTokens: num(r.outputTokens),
    cacheReadInputTokens: num(r.cacheReadInputTokens),
    cacheCreationInputTokens: num(r.cacheCreationInputTokens),
  };
}

/**
 * 计算本次 done 事件相对上次的 per-model delta。
 *
 * @param prev    该 session 上次记录的累计快照 (首个 turn 传 undefined)
 * @param current SDK done 事件的 modelUsage (原始, 未清洗)
 * @param observedTurnUsage 本轮按请求实测的用量; 没有基线时用它顶上, 避免整轮跳过
 * @param options cumulativeStartsAtZero = 这个 query 是全新起的, 累计值本身就只含本轮
 * @returns next  = 本次累计快照 (调用方存回 map, 供下个 turn 用)
 *          deltas = 有增量的模型列表 (全 0 的模型不出现)
 */
export function computeModelUsageDeltas(
  prev: Map<string, ModelUsageCumulative> | undefined,
  current: Record<string, unknown>,
  observedTurnUsage?: ReadonlyMap<string, ObservedModelTurnUsage>,
  options: { cumulativeStartsAtZero?: boolean } = {},
): { next: Map<string, ModelUsageCumulative>; deltas: ModelUsageDeltaEntry[] } {
  const next = new Map<string, ModelUsageCumulative>();
  const deltas: ModelUsageDeltaEntry[] = [];

  for (const [model, raw] of Object.entries(current)) {
    if (!model) continue;
    const cum = sanitize(raw);
    const last = prev?.get(model);
    // 重 spawn 归零检测: 任一累计字段比上次小 → 把上次基线当 0 (从头累计)。
    // 逐字段 max(0, ...) 也能兜住, 但整体归零更贴近"子进程重启"的真实语义,
    // 避免归零后部分字段仍按旧基线钳成 0、部分按新值全额计入的混合口径。
    const reset =
      last !== undefined &&
      (cum.costUSD < last.costUSD ||
        cum.inputTokens < last.inputTokens ||
        cum.outputTokens < last.outputTokens ||
        cum.cacheReadInputTokens < last.cacheReadInputTokens ||
        cum.cacheCreationInputTokens < last.cacheCreationInputTokens);
    // 没有可用基线 (首轮, 或子进程重 spawn 归零)。这时累计值可能只含本轮, 也可能
    // 含整条会话 —— 桌面重启后 attach 回还活着的 query 就是后者。分三档:
    //   1. cumulativeStartsAtZero: 全新起的 query, 累计值本身就是本轮, 直接认;
    //   2. 有实测分段: 用实测值, 与累计值无关 —— 重连 / 强杀重起那一轮的量因此不会丢;
    //   3. 都没有: 基线取当前累计 (delta = 0), 少记这一轮, 也绝不把整条会话重记一遍。
    const unbaselined = reset || last === undefined;
    const cumulativeStartsAtZero = options.cumulativeStartsAtZero === true;
    const observed =
      observedTurnUsage?.get(model) ?? observedTurnUsage?.get(model.replace(/\[[^\]]*\]\s*$/, ''));
    const observedMatchesCumulative =
      observed !== undefined &&
      cum.inputTokens === observed.inputTokens &&
      cum.outputTokens === observed.outputTokens &&
      cum.cacheReadInputTokens === observed.cacheReadTokens &&
      cum.cacheCreationInputTokens === observed.cacheCreateTokens;
    const base = unbaselined
      ? cumulativeStartsAtZero
        ? { costUSD: 0, inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 }
        : cum
      : last;
    const useObserved = observed !== undefined && unbaselined && !cumulativeStartsAtZero;

    const entry: ModelUsageDeltaEntry = {
      model,
      // 费用没有分段口径可用: 只有"全新起"或"实测与累计逐桶相等"才敢认这笔钱,
      // 否则记 0 —— 宁可漏一轮的钱, 不把整条会话的钱记到一轮上。
      costUsdDelta: unbaselined
        ? cumulativeStartsAtZero || observedMatchesCumulative
          ? cum.costUSD
          : 0
        : Math.max(0, cum.costUSD - base.costUSD),
      inputTokensDelta: useObserved
        ? observed.inputTokens
        : Math.max(0, cum.inputTokens - base.inputTokens),
      outputTokensDelta: useObserved
        ? observed.outputTokens
        : Math.max(0, cum.outputTokens - base.outputTokens),
      cacheReadTokensDelta: useObserved
        ? observed.cacheReadTokens
        : Math.max(0, cum.cacheReadInputTokens - base.cacheReadInputTokens),
      cacheCreateTokensDelta: useObserved
        ? observed.cacheCreateTokens
        : Math.max(0, cum.cacheCreationInputTokens - base.cacheCreationInputTokens),
    };
    next.set(model, cum);
    if (
      entry.costUsdDelta > 0 ||
      entry.inputTokensDelta > 0 ||
      entry.outputTokensDelta > 0 ||
      entry.cacheReadTokensDelta > 0 ||
      entry.cacheCreateTokensDelta > 0
    ) {
      deltas.push(entry);
    }
  }

  // prev 里有但 current 没有的模型: 保留旧快照 (SDK 不保证每次 done 都带全部模型)。
  if (prev) {
    for (const [model, snap] of prev) {
      if (!next.has(model)) next.set(model, snap);
    }
  }

  return { next, deltas };
}

/**
 * 本轮 output 归属是否可疑（见文件头「已知上游行为」）。
 *
 * 判据：这一轮明明送进去了实质性的输入（input + cache 合计过万 token，说明不是空转），
 * 报回来的 output 却只有个位到几十 —— 真实回复不可能这么短。阈值取得很松，只求把
 * "长回复被记成 7 个 token" 这种量级的异常捞出来，不追求精确。
 *
 * 只判异常：调用方可据此打日志或隐藏不可靠 TPS，但不得改计费、token 或金额。
 */
export function detectOutputLag(
  deltas: readonly ModelUsageDeltaEntry[],
  requestId?: string,
): boolean {
  // A concise high-context reply is legitimate. Only the known Vertex request
  // family is evidence that this shape means deferred output settlement.
  if (!requestId?.startsWith('msg_vrtx_')) return false;
  const OUTPUT_FLOOR = 64;
  const INPUT_SIGNIFICANT = 10_000;
  return deltas.some((delta) => {
    const inputSide =
      delta.inputTokensDelta + delta.cacheReadTokensDelta + delta.cacheCreateTokensDelta;
    return inputSide >= INPUT_SIGNIFICANT && delta.outputTokensDelta < OUTPUT_FLOOR;
  });
}

/**
 * Suppresses generation timing for both the turn where output settlement is
 * visibly late and the following turn where the missing output is expected to
 * be backfilled. Token/cost accounting remains untouched.
 */
export class ClaudeOutputLagTimingGuard {
  private readonly suppressCurrentTurnBySession = new Set<string>();
  private readonly detectedInCurrentTurnBySession = new Set<string>();

  evaluate(
    sessionId: string,
    deltas: readonly ModelUsageDeltaEntry[],
    isProductTurnFinal: boolean,
    requestId?: string,
    allowDetection = true,
  ): { detected: boolean; suppressTiming: boolean } {
    const detected = allowDetection && detectOutputLag(deltas, requestId);
    if (detected) this.detectedInCurrentTurnBySession.add(sessionId);
    const suppressTiming =
      this.suppressCurrentTurnBySession.has(sessionId) ||
      this.detectedInCurrentTurnBySession.has(sessionId);
    if (isProductTurnFinal) {
      if (this.detectedInCurrentTurnBySession.has(sessionId)) {
        this.suppressCurrentTurnBySession.add(sessionId);
      } else {
        this.suppressCurrentTurnBySession.delete(sessionId);
      }
      this.detectedInCurrentTurnBySession.delete(sessionId);
    }
    return {
      detected,
      suppressTiming,
    };
  }

  clear(sessionId: string): void {
    this.suppressCurrentTurnBySession.delete(sessionId);
    this.detectedInCurrentTurnBySession.delete(sessionId);
  }
}

/**
 * 把 done 事件里的 usageSegments 按模型归并成"本轮实测用量"。
 *
 * 不看 translator 的 usageSegmentsComplete: 它拿分段去对 result.usage 的跨轮差值,
 * 而实测 result.usage 本身就是单轮量, 两边常对不上 —— 按它挡掉会让没有基线的那一轮
 * 整轮记 0。分段都是本轮请求的实测值, 至多因某个网关只在终态里报 cache 而少记一些。
 *
 * 不是数组、为空、或有任何一段说不清自己跑的是哪个模型 —— 返回 undefined, 让调用方
 * 退回累计差的保守口径。不拿一份说不清归属的数去顶账。
 *
 * key 去掉网关路由后缀 (如 `[1m]`): modelUsage 的 key 带后缀而流事件里的模型名
 * 通常不带, computeModelUsageDeltas 查表时会用去后缀的名字兜一次。
 */
export function buildObservedTurnUsageByModel(
  segments: unknown,
): ReadonlyMap<string, ObservedModelTurnUsage> | undefined {
  if (!Array.isArray(segments) || segments.length === 0) return undefined;
  const byModel = new Map<string, ObservedModelTurnUsage>();
  for (const raw of segments) {
    if (!raw || typeof raw !== 'object') return undefined;
    const seg = raw as Record<string, unknown>;
    const model = typeof seg.model === 'string' ? seg.model.replace(/\[[^\]]*\]\s*$/, '') : '';
    if (!model) return undefined;
    const prev = byModel.get(model) ?? {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreateTokens: 0,
    };
    byModel.set(model, {
      inputTokens: prev.inputTokens + num(seg.inputTokens),
      outputTokens: prev.outputTokens + num(seg.outputTokens),
      cacheReadTokens: prev.cacheReadTokens + num(seg.cacheReadTokens),
      cacheCreateTokens: prev.cacheCreateTokens + num(seg.cacheCreateTokens),
    });
  }
  return byModel;
}
