/**
 * Team 实时事件（渲染进程侧）。main 开 SSE，这里只订阅。
 *
 *   useTeamEvents((e) => { if (e.type === 'issue:updated') refetch(); }, [refetch]);
 *
 * 控制帧：`reset`（断线重连了，断线期间的事件不补发，应整页重取）、`connection`（open / closed）。
 */
import { useEffect, useRef } from 'react';

export interface TeamEvent<P = Record<string, unknown>> {
  seq?: number;
  type: string;
  space_id?: string | null;
  user_id?: string | null;
  payload?: P;
  actor_type?: string;
  actor_id?: string;
  created_at?: string;
  state?: 'open' | 'closed';
}

let started = false;

export function subscribeTeamEvents(handler: (event: TeamEvent) => void): () => void {
  const off = window.electronAPI.team.onEvent((frame) => {
    if (frame && typeof frame === 'object' && typeof (frame as TeamEvent).type === 'string') {
      handler(frame as TeamEvent);
    }
  });
  if (!started) {
    started = true;
    void window.electronAPI.team.startEvents().catch(() => {
      started = false;
    });
  }
  return off;
}

/** 订阅实时事件；handler 用最新闭包，不需要放进 deps。 */
export function useTeamEvents(handler: (event: TeamEvent) => void): void {
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => subscribeTeamEvents((event) => ref.current(event)), []);
}
