/**
 * terminalRouter —— preload 里的 keyed IPC 路由（E7）。
 *
 * 旧形态继承自上游 Cindy：`terminal:data` 是广播 fanOut —— 每条 PTY 帧
 * `{id, chunk}` 派发给**每一个**订阅者，N 个终端 tab 就派发 N 份、N-1 份在
 * renderer 里按 id 过滤后丢弃。Kwork 的多终端常驻挂载把这个成本放大成
 * 「IPC 量 × tab 数」。
 *
 * 新形态：按帧里的 key（terminal id）唯一路由 —— 每帧只调用命中 id 的那个
 * callback，其余订阅者零成本。频道绑定与 fanOut 同一套懒绑定/计数规则：
 * 首个订阅 bind、最后一个退订 unbind、`__reset()` 供 HMR 兜底清场。
 *
 * 纯工厂、bind/keyOf 依赖注入 —— 不 import electron，测试不起 renderer。
 */

/** key 缺失/非法时返回 null：这类帧直接丢弃（与「无人订阅」同路）。 */
export type KeyOf<P> = (payload: unknown) => string | null;

/** 频道绑定由调用方注入（生产 = ipcRenderer.on / removeListener）。 */
export interface KeyedRouterDeps<P> {
  bind: (handler: (payload: P) => void) => () => void;
  keyOf: KeyOf<P>;
}

export interface KeyedRouter<P> {
  /** 订阅某个 key；返回退订函数。同 key 多订阅合法（各自都收到帧）。 */
  subscribe(key: string, callback: (payload: P) => void): () => void;
  /** HMR 兜底：清掉全部订阅并解绑频道（与 fanOut 的 `__reset` 同语义）。 */
  __reset(): void;
}

export function createKeyedIpcRouter<P>(deps: KeyedRouterDeps<P>): KeyedRouter<P> {
  const byKey = new Map<string, Set<(payload: P) => void>>();
  let unbind: (() => void) | null = null;

  const handler = (payload: P): void => {
    const key = deps.keyOf(payload);
    if (key === null) return;
    const listeners = byKey.get(key);
    if (!listeners) return;
    // 复制一份：callback 内退订（含同 key 的其它订阅）不影响本轮派发。
    for (const cb of [...listeners]) cb(payload);
  };

  return {
    subscribe(key: string, callback: (payload: P) => void): () => void {
      let listeners = byKey.get(key);
      if (!listeners) {
        listeners = new Set();
        byKey.set(key, listeners);
      }
      listeners.add(callback);
      if (byKey.size === 1 && unbind === null) {
        unbind = deps.bind(handler as (payload: P) => void);
      }
      return () => {
        const set = byKey.get(key);
        if (!set) return;
        set.delete(callback);
        if (set.size === 0) byKey.delete(key);
        if (byKey.size === 0 && unbind !== null) {
          unbind();
          unbind = null;
        }
      };
    },
    __reset(): void {
      byKey.clear();
      if (unbind !== null) {
        unbind();
        unbind = null;
      }
    },
  };
}
