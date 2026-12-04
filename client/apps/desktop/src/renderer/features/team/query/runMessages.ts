/**
 * 运行消息缓存（照 Multica packages/core/chat/queries.ts 的 task messages 和 use-realtime-sync.ts 的 `task:message` 处理）。
 *
 * - key `["run-messages", runId]`，不分空间；`staleTime: Infinity`，只有 `reset` / 终态时手动重取
 * - `structuralSharing` 按 seq 并集：服务端的行覆盖本地同 seq 的行，已有的行不删；没有新增就原样返回旧数组，订阅方不重渲染
 * - 实时事件（每条消息一个 `run:message`）只写「已经有缓存条目」的运行——没人看过的运行不攒数据（门禁）
 * - 窗口外的第一条立即写；窗口内的攒着，每 {@link RUN_MESSAGE_FLUSH_MS} 一并写，写之前再确认条目还在
 */
import { queryOptions, type QueryClient } from '@tanstack/react-query';

import { teamApi } from '../api';
import type { TeamRunMessage } from '../issues/types';

export const RUN_MESSAGE_FLUSH_MS = 100;
export const RUN_MESSAGE_EVENT = 'run:message';

export const runMessageKeys = {
  run: (runId: string) => ['run-messages', runId] as const,
};

/** 把 `incoming` 按 seq 并进有序的 `list`；`overwrite` 为真时同 seq 以 incoming 为准。没有变化返回原数组 */
function mergeBySeq(list: TeamRunMessage[], incoming: readonly TeamRunMessage[], overwrite: boolean): TeamRunMessage[] {
  if (!incoming.length) return list;
  const last = list[list.length - 1];
  // 常见情形：新消息按 seq 升序接在尾部
  if (!last || (!overwrite && incoming[0].seq > last.seq && incoming.every((m, i) => i === 0 || m.seq > incoming[i - 1].seq))) return [...list, ...incoming];
  const bySeq = new Map<number, TeamRunMessage>();
  for (const m of list) bySeq.set(m.seq, m);
  let changed = false;
  for (const m of incoming) {
    const have = bySeq.get(m.seq);
    if (have && (!overwrite || have === m || (have.content === m.content && have.output === m.output && have.output_truncated === m.output_truncated))) continue;
    bySeq.set(m.seq, m);
    changed = true;
  }
  if (!changed) return list;
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

/** 缓存里的并集：服务端（`incoming`）覆盖同 seq，已有的行不删 */
export const unionRunMessagesBySeq = (old: unknown, next: unknown): TeamRunMessage[] =>
  mergeBySeq(Array.isArray(old) ? (old as TeamRunMessage[]) : [], Array.isArray(next) ? (next as TeamRunMessage[]) : [], true);

/** 实时来的行：已有的 seq 不动 */
export const mergeRunMessagesBySeq = (list: TeamRunMessage[], incoming: readonly TeamRunMessage[]): TeamRunMessage[] =>
  mergeBySeq(list, incoming, false);

export const runMessagesOptions = (runId: string) =>
  queryOptions({
    queryKey: runMessageKeys.run(runId),
    queryFn: async () => {
      const list = await teamApi.get<TeamRunMessage[]>(`/team/v1/runs/${encodeURIComponent(runId)}/messages?after=0`);
      return Array.isArray(list) ? list : [];
    },
    staleTime: Infinity,
    structuralSharing: unionRunMessagesBySeq,
  });

/** 这个运行的消息缓存有没有条目（对应 Multica isTaskMessageTimelineHeld）：没有就丢事件 */
export const isRunMessagesHeld = (qc: QueryClient, runId: string): boolean =>
  qc.getQueryCache().find({ queryKey: runMessageKeys.run(runId) }) !== undefined;

/** 写进缓存；条目已被回收就丢掉。返回是否留着没写（初次拉取还在路上，等它落地后下一轮再并） */
function writeRunMessages(qc: QueryClient, runId: string, batch: TeamRunMessage[]): 'written' | 'dropped' | 'wait' {
  const query = qc.getQueryCache().find({ queryKey: runMessageKeys.run(runId) });
  if (!query) return 'dropped';
  if (query.state.data === undefined) return query.state.fetchStatus === 'fetching' ? 'wait' : 'dropped';
  qc.setQueryData<TeamRunMessage[]>(runMessageKeys.run(runId), (old) => mergeRunMessagesBySeq(old ?? [], batch));
  return 'written';
}

export interface RunMessageSink {
  push: (message: TeamRunMessage) => void;
  dispose: () => void;
}

export function createRunMessageSink(qc: QueryClient, flushMs = RUN_MESSAGE_FLUSH_MS): RunMessageSink {
  const buffer = new Map<string, TeamRunMessage[]>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const flush = () => {
    timer = undefined;
    let waiting = false;
    let wrote = false;
    for (const [runId, batch] of [...buffer]) {
      const r = writeRunMessages(qc, runId, batch);
      if (r === 'wait') {
        waiting = true;
        continue;
      }
      buffer.delete(runId);
      wrote ||= r === 'written';
    }
    // 窗口内写过就继续开下一个窗口，持续流式时保持每 100ms 一次
    if (waiting || wrote) timer = setTimeout(flush, flushMs);
  };

  return {
    push(message) {
      const runId = message?.run_id;
      if (!runId || typeof message.seq !== 'number' || !isRunMessagesHeld(qc, runId)) return;
      if (timer) {
        const list = buffer.get(runId);
        if (list) list.push(message);
        else buffer.set(runId, [message]);
        return;
      }
      if (writeRunMessages(qc, runId, [message]) === 'wait') buffer.set(runId, [message]);
      timer = setTimeout(flush, flushMs);
    },
    dispose() {
      clearTimeout(timer);
      timer = undefined;
      buffer.clear();
    },
  };
}
