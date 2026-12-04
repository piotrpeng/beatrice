/**
 * 运行消息（任务页运行块、执行记录弹窗、对话窗的实时步骤共用）：读 `query/runMessages.ts` 里 `["run-messages", runId]` 的缓存。
 * 实时的 `run:message`（每条一个事件）由 realtime 层攒 100ms 一并写进缓存，这里只订阅缓存，不自己听事件。
 */
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';

import { teamQueryClient } from '../../query/client';
import { runMessagesOptions } from '../../query/runMessages';
import type { TeamRunMessage } from '../types';

export type RunMessagesLoad = 'idle' | 'loading' | 'done' | 'error';

const NONE: TeamRunMessage[] = [];

/**
 * 一次运行的消息：`enabled` 时才建缓存条目并拉一次全量（`after=0`），之后靠实时事件增量并入。
 * `live` 从真变假（运行结束）时再拉一次兜底。换 runId 就是另一份缓存（旧的不会闪一下）。
 */
export function useRunMessages(runId: string | null | undefined, enabled = true, live = false) {
  const id = runId ?? '';
  const query = useQuery({ ...runMessagesOptions(id), enabled: Boolean(id) && enabled }, teamQueryClient);
  const { refetch } = query;
  const wasLive = useRef(live);
  useEffect(() => {
    if (wasLive.current && !live && id && enabled) void refetch();
    wasLive.current = live;
  }, [live, id, enabled, refetch]);

  const messages = query.data ?? NONE;
  const load: RunMessagesLoad =
    query.status === 'success' ? 'done' : query.status === 'error' ? 'error' : query.fetchStatus === 'fetching' ? 'loading' : 'idle';
  return { messages, load, reload: () => void refetch() };
}
