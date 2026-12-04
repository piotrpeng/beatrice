/**
 * AWB 草稿预热槽:一张草稿页同一时刻最多一条预热会话。
 *
 * 会话 id 只在 createSession 落库之后才交给发送路径 —— 在途时就交出去,发送会拿它
 * 查本地库撞上 NOT_FOUND,弹「创建任务失败」,而随后落库的预热会话成了没人回收的隐身会话。
 */
export interface AwbDraftWarmupSlot {
  /** 已有预热(在途或已落库)。进一次草稿页只预热一次。 */
  readonly busy: boolean;
  start(key: string, create: () => Promise<string>): void;
  /** 参数对得上就等预热落库后取走 id;对不上 / 预热失败返回 null,槽保持原样。 */
  take(key: string): Promise<string | null>;
  /** 清空槽,返回在途 createSession 落地后的 id(没有则 null),由调用方回收。 */
  discard(): Promise<string | null>;
}

export function createAwbDraftWarmupSlot(): AwbDraftWarmupSlot {
  let key: string | null = null;
  let pending: Promise<string | null> | null = null;

  return {
    get busy() {
      return key !== null;
    },
    start(nextKey, create) {
      key = nextKey;
      const promise: Promise<string | null> = create().catch(() => {
        if (pending === promise) {
          key = null;
          pending = null;
        }
        return null;
      });
      pending = promise;
    },
    async take(expectedKey) {
      const current = pending;
      if (key !== expectedKey || !current) return null;
      const id = await current;
      // 等待期间被回收 / 失败清槽:这条已不归发送路径。
      if (pending !== current) return null;
      key = null;
      pending = null;
      return id;
    },
    discard() {
      const current = pending;
      key = null;
      pending = null;
      return current ?? Promise.resolve(null);
    },
  };
}
