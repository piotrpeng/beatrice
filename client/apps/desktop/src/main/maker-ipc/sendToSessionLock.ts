// Modified by the Kwork project.
import { AsyncLocalStorage } from 'node:async_hooks';

// 当前异步链已持有的锁记录。ALS 沿 await/回调自动传播，用于识别同链重入：
// 锁临界区内部再触发一次取同把锁的调用（如 orca 派发排水队列时
// drain → sendToAgentAccepted）若照常排队，会等自己释放 = 自锁。
// 记录随临界区生命周期失效：未 await 的后台任务会继承 ALS 上下文，但外层
// 释放后 active=false，它必须重新排队而不是绕过新持有者。
interface HeldLockRecord {
  active: boolean;
}

const heldLockKeys = new AsyncLocalStorage<ReadonlyMap<string, HeldLockRecord>>();

export const sendToSessionLocks = new Map<string, Promise<unknown>>();

/**
 * Acquire the per-session send/route lock until the returned release callback runs.
 *
 * Direct-send callers need this lease form because applying a deferred agent switch,
 * refreshing the resulting live Session, and calling Session.send happen in different
 * modules but must remain one atomic route decision.
 */
export async function acquireSendToSessionLock(sessionId: string): Promise<() => void> {
  const { release } = await acquireSendToSessionLockEntry(sessionId);
  return release;
}

async function acquireSendToSessionLockEntry(
  sessionId: string,
): Promise<{ release: () => void; entry: Promise<unknown> }> {
  const previous = sendToSessionLocks.get(sessionId);
  const waitPrevious = previous ? previous.catch(() => undefined) : Promise.resolve();
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  const run = waitPrevious.then(() => gate);
  const tracked = run.finally(() => {
    if (sendToSessionLocks.get(sessionId) === tracked) {
      sendToSessionLocks.delete(sessionId);
    }
  });
  sendToSessionLocks.set(sessionId, tracked);
  await waitPrevious;
  let released = false;
  return {
    entry: tracked,
    release: () => {
      if (released) return;
      released = true;
      releaseGate();
    },
  };
}

/**
 * Serialize every local send / runtime release / route mutation for one session.
 *
 * 同异步链重入直接放行：同一条链是天然串行的，与自身不存在竞争；不放行则嵌套获取会
 * 等自己持有的条目结算，自锁。跨链互斥不变。归属只看「本链临界区是否仍在进行」：外层
 * finally 把记录置为失效，继承上下文的后台任务因此落回正常排队。不能用
 * `sendToSessionLocks.get(sessionId)` 判断归属——那是队尾，后来的等待者一排队就会换掉它。
 */
export async function withSendToSessionLock<T>(
  sessionId: string,
  task: () => Promise<T>,
): Promise<T> {
  const held = heldLockKeys.getStore()?.get(sessionId);
  if (held?.active) return task();
  const { release, entry } = await acquireSendToSessionLockEntry(sessionId);
  const record: HeldLockRecord = { active: true };
  // 条目结算即视为不再持有：此时嵌套调用必须重新排队。
  void entry.then(
    () => {
      record.active = false;
    },
    () => {
      record.active = false;
    },
  );
  const nextHeld = new Map(heldLockKeys.getStore() ?? []);
  nextHeld.set(sessionId, record);
  try {
    return await heldLockKeys.run(nextHeld, task);
  } finally {
    record.active = false;
    release();
  }
}
