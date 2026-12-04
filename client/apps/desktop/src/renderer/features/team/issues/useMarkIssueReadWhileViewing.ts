/**
 * 打开任务时把我在这条任务上的未读清掉（照 Multica use-mark-issue-read-while-viewing，#9759）。
 * 未读 = 数字员工跑完这条任务后，我这边还没打开过（服务端 `team_issue_unread`）。
 * 触发：打开（或换到另一条任务）、这条任务又收到未读（服务端 `issue_unread:changed` unread=true）、实时连接断后重连、
 * 窗口回到前台；每个时机最多写一次。后台（窗口不可见）不发；失败不重试，下一次触发再写。
 * 写完的刷新走服务端的 `issue_unread:changed`（unread=false）：置顶行的圆点、「已读状态」筛选跟着变。
 */
import { useEffect, useRef, useState } from 'react';

import { teamApi } from '../api';
import { useTeamEvents } from '../events';
import { useAppVisible } from '../inbox/useMarkIssueInboxReadWhileViewing';

export function useMarkIssueReadWhileViewing(issueId: string): void {
  const visible = useAppVisible();
  // 每个会让它再读一次的原因都加一：这条任务又来了未读、断线重连
  const [generation, setGeneration] = useState(0);
  const written = useRef<string | null>(null);
  const lost = useRef(false);

  useTeamEvents((e) => {
    if (e.type === 'connection') {
      if (e.state === 'closed') lost.current = true;
      else if (e.state === 'open' && lost.current) {
        lost.current = false;
        setGeneration((n) => n + 1);
      }
      return;
    }
    if (e.type !== 'issue_unread:changed') return;
    const p = e.payload as { issue_id?: string; unread?: boolean } | undefined;
    if (issueId && p?.issue_id === issueId && p.unread) setGeneration((n) => n + 1);
  });

  useEffect(() => {
    if (!issueId || !visible) return;
    const key = `${issueId}|${generation}`;
    if (written.current === key) return;
    written.current = key;
    void teamApi.post(`/team/v1/issues/${encodeURIComponent(issueId)}/unread/read`).catch(() => {});
  }, [issueId, visible, generation]);
}
