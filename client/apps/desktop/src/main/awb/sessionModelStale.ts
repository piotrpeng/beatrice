/**
 * 「活的会话与表里模型不一致」判定 —— 决定派发前要不要重建会话(Claude / Codex 共用)。
 *
 * 背景:AWB / SSH 项目切模型只写 sessions 表(renderer 的 AWB 分支不调
 * `maker.setModel`),靠「下次 spawn 的 createOpts 带上」这条约定生效。但会话进程在
 * Server 上常驻,模型是启动时定的,只要桌面这头的会话对象还活着,下次 send 就直接复用,
 * 不会重新 spawn:
 *   - Claude:cc-mgr 空闲回收(默认 30 分钟)杀掉进程后,下次发送由 Server 按启动参数
 *     resume,用的仍是旧模型(2026-10-17 实报:闲置 48 分钟后切到 Haiku 5.5,回复仍由
 *     Sonnet 5.5 给出,界面提示「本轮由 Sonnet 5.5 响应,而非所选的 Haiku 5.5」);
 *   - Codex:app-server 是 per-operator 长命 daemon,thread 没有空闲回收(2026-09-11
 *     实报:会话表已切到 deepseek-v4.1-flash,实际仍发已下架的 deepseek-v4-flash-vision-exp
 *     → 网关 `No available channel` 503)。
 *
 * 修法不是把新模型热推给进程(热切实测不生效,且有 turn 中途跨计费的隐患),而是在
 * **派发那一刻**对一次账:会话模型与表里不一致就软关该会话,让它落到 SEND 的
 * lazy-create 分支按新模型重建(resume 从磁盘恢复历史,上下文不丢)。
 *
 * 只判「明确不一致」,判不了就维持现状 —— 重建是有代价的动作,不能凭一次读失败或
 * 口径不明的两个字符串就去关用户的会话。
 */

import { reconcileSessionModel } from './reconcileSessionModel.js';

/** 「用 server 默认模型」的哨兵,不是真实目录条目 —— 无从比对,一律不动。 */
const SERVER_DEFAULT_MODEL_SENTINEL = 'gpt-5';

/**
 * 归一化到可比较的口径。**只剥掉「同一模型的不同写法」,不碰模型本身**:
 *   - 去尾部 `[..]` 段(`[1m]` 是客户端上下文窗口标记,不是模型 id 的一部分)
 *   - 去 `-YYYYMMDD` / `-latest` 日期别名
 *   - 去尾部 `-codex`:app-server 会把请求 id 规范化成只在 wire 上存在的变体
 *     (实测 `gpt-5.4` → `gpt-5.4-codex`),那是同一个模型的另一个写法
 *   - trim + 小写
 *
 * 点号 / 其它连字符**原样保留**:`deepseek-v4.1-flash` 与 `deepseek-v4-flash` 是
 * 两个不同的模型,任何「点横等价」的归一化都会把它们误判成同一个 —— 而本判定一旦
 * 误判为「一致」,再也不会重建线程,用户切了模型却一直不生效。
 */
export function normalizeSessionModelId(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  let id = raw.trim().toLowerCase();
  if (!id) return '';
  id = id.replace(/\[[^\]]*\]\s*$/, '').trim();
  id = id.replace(/-\d{8}$/, '').replace(/-latest$/, '');
  id = id.replace(/-codex$/, '');
  return id;
}

/**
 * 活的会话是否需要用「表里模型」重建。
 *
 * 返回 `true` 才算明确不一致(且两边都是可比较的真实模型 id);任一为空、读不到、
 * 或任一侧是 `gpt-5` 哨兵 → `false`,调用方保持现状。
 */
export function isSessionModelStale(
  liveModel: string | null | undefined,
  desiredModel: string | null | undefined,
): boolean {
  const live = normalizeSessionModelId(liveModel);
  const desired = normalizeSessionModelId(desiredModel);
  if (!live || !desired) return false;
  if (live === SERVER_DEFAULT_MODEL_SENTINEL || desired === SERVER_DEFAULT_MODEL_SENTINEL) {
    return false;
  }
  return live !== desired;
}

/**
 * 派发前要不要按表里 / 目录里的模型重建活会话（SEND 与目标续跑共用这一份判据）。
 *
 * 两种情况要重建：
 * - 活会话的模型与表里不一致（用户切过模型，见 {@link isSessionModelStale}）；
 * - 两边一致，但这个模型已不在目录里（下架、平台换了认证模式）：照旧发只会每轮报错，
 *   界面上的模型选择器却显示目录回落后的那个。重建走 lazy-create 的目录对账，换成可用模型并回写表。
 *
 * 目录还没读到（null）时不判第二种；`gpt-5` 哨兵不在目录里是正常的，同样不判。
 */
export function liveSessionNeedsModelRebuild(input: {
  liveModel: string | null | undefined;
  desiredModel: string | null | undefined;
  catalogIds: string[] | null;
}): boolean {
  if (isSessionModelStale(input.liveModel, input.desiredModel)) return true;
  const live = normalizeSessionModelId(input.liveModel);
  if (!live || live === SERVER_DEFAULT_MODEL_SENTINEL) return false;
  return reconcileSessionModel({ model: input.liveModel, catalogIds: input.catalogIds, awbBacked: true }) !== null;
}
