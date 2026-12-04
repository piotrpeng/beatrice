/**
 * contextUsageNotice —— 「上下文占用了不少，建议另起任务省 token」这条提醒的已读状态，
 * localStorage 持久化，按任务分别记账。
 *
 * 为什么需要它：圆环一直在算占用率，但只有颜色分级，用户得自己瞟那个小图标才知道该换任务了。
 * 这条提醒在占用超过阈值时出现一次，读过就不再打扰——同一个任务被反复提醒等于噪音，
 * 而提醒是为了让用户主动开新任务，不是让他关弹窗。
 *
 * 一次性语义：点过 X 就不再出。占用被压缩压回阈值以下后提醒自然消失，之后再涨回来也不再出
 * （已经告知过的事不该重复告知）。判断「已读」只看这条记录，不看占用率是否回弹。
 *
 * 读取纪律：这个模块挂在聊天流式渲染路径上（useSyncExternalStore 每帧调 getSnapshot），
 * 所以 localStorage 只 hydrate 一次；之后 getSnapshot 只返回内存里的稳定快照字符串。
 * 快照只在 acknowledge / 收到 storage event 时重建，流式 rerender 不再碰 storage。
 */

const STORAGE_KEY = 'contextUsageNotice.acknowledgedSessionIds';

/** 已读记录上限：保留最近 100 个任务，新增时淘汰最旧（先来先记的当最旧）。 */
export const CONTEXT_USAGE_NOTICE_MAX_ACKNOWLEDGED = 100;

type Subscriber = () => void;
const subscribers = new Set<Subscriber>();

/**
 * 进程内状态：hydrate 之后的已读集合（原序保留，尾部是最近记录）与其派生的
 * 稳定快照字符串。localStorage 不可用（隐私模式/配额）时集合照样维护在内存里，
 * 至少本次运行内关得掉。
 */
let acknowledgedOrder: string[] = [];
let acknowledgedSnapshot = '';

/** localStorage 不可用(隐私模式/配额)时的进程内兜底：至少本次运行内关得掉。 */
let memoryAcknowledged = new Set<string>();

function notify(): void {
  subscribers.forEach((cb) => cb());
}

/**
 * 记账键。sessionId 理论上不会含分隔符，仍 encode 一道 —— 快照是逗号分隔的字符串
 * （见 getAcknowledgedContextUsageNotices），一旦 id 里出现逗号，两段边界就错位了。
 */
function noticeKey(sessionId: string): string {
  return encodeURIComponent(sessionId);
}

/**
 * 读入 storage 里的存量列表：原序去重后按上限截断，坏数据按「没读过」处理，
 * 绝不因此抛错让首屏白屏。旧版本留下的超长列表在这里一次性收敛到新上限 ——
 * 与 acknowledge 的淘汰方向一致，保留原序里靠后（最近）的一段。
 */
function readStoredTrimmed(): string[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const ordered: string[] = [];
    for (const v of parsed) {
      if (typeof v !== 'string' || seen.has(v)) continue;
      seen.add(v);
      ordered.push(v);
    }
    return ordered.slice(-CONTEXT_USAGE_NOTICE_MAX_ACKNOWLEDGED);
  } catch {
    return [];
  }
}

/** 用内存集合重建派生快照（排序仅供调试可读性，判定走 split 比对，顺序无关）。 */
function rebuildSnapshot(): void {
  acknowledgedSnapshot = [...acknowledgedOrder].sort().join(',');
}

/** 从 localStorage 重新 hydrate 一次（模块首次使用 / storage event 时）。 */
function hydrate(): void {
  acknowledgedOrder = readStoredTrimmed();
  rebuildSnapshot();
}

/** 测试与需要重读 storage 的入口：丢掉内存状态重新 hydrate。 */
export function resetContextUsageNoticeMemoryState(): void {
  memoryAcknowledged = new Set();
  hydrate();
}

/**
 * 快照：已读的任务 id 集合。
 *
 * 返回稳定字符串而不是 Set —— useSyncExternalStore 会按引用比对快照，每次新建 Set
 * 会让它认为状态一直在变(无限重渲染)。调用方用 isContextUsageNoticeAcknowledged 判定。
 */
export function getAcknowledgedContextUsageNotices(): string {
  return acknowledgedSnapshot;
}

/** 判定某任务的提醒是否已读(入参 = getAcknowledgedContextUsageNotices 的快照)。 */
export function isContextUsageNoticeAcknowledged(snapshot: string, sessionId: string): boolean {
  if (snapshot.length === 0) return false;
  return snapshot.split(',').includes(noticeKey(sessionId));
}

/** 标记该任务的提醒为已读(一次性，不再出现)；超过上限时淘汰最旧的记录。 */
export function acknowledgeContextUsageNotice(sessionId: string): void {
  const key = noticeKey(sessionId);
  // 三路合并：storage 里已有的 + 本运行内存兜底里的 + 本次新读的。少了中间那份，
  // localStorage 持续不可用时同一次运行第二次 acknowledge 会把第一次的内存记录整份覆盖。
  // Set 保持插入序(最旧在前)；key 删了重插让它排到尾部算最新。
  const next = new Set<string>([...acknowledgedOrder, ...memoryAcknowledged]);
  next.delete(key);
  next.add(key);
  const merged = [...next].slice(-CONTEXT_USAGE_NOTICE_MAX_ACKNOWLEDGED);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(merged));
    // 写成功则 storage 是唯一真值源，不置内存态 —— 否则跨窗口清 key 后本窗口会
    // 因内存态永远判定已读(同 inheritedSubscriptionNotice 的既有教训)。
    memoryAcknowledged = new Set();
  } catch {
    memoryAcknowledged = new Set(merged);
  }
  acknowledgedOrder = merged;
  rebuildSnapshot();
  notify();
}

/**
 * 订阅变化(useSyncExternalStore 形态)。返回 unsubscribe。
 *
 * storage 监听是模块级的,只挂一份:它负责 storage event 时的重载 + 通知,
 * 与有没有订阅者无关 —— 重载本身不能依赖「恰有人在听」。
 */
export function subscribeContextUsageNotice(cb: Subscriber): () => void {
  subscribers.add(cb);
  return () => {
    subscribers.delete(cb);
  };
}

// 首次 import 即 hydrate：热路径的首次读取不再触发 storage 解析。
hydrate();

// 模块级 storage 监听只挂一份：本窗口观察其它窗口的改写（新增 / clear）靠它重载。
window.addEventListener('storage', (e: StorageEvent) => {
  // key === null 是其它窗口 localStorage.clear()；storageArea 过滤掉 sessionStorage。
  if (e.storageArea !== localStorage) return;
  if (e.key !== null && e.key !== STORAGE_KEY) return;
  hydrate();
  notify();
});
