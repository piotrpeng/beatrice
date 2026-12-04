/**
 * 在任务详情里打开任务时，把我在这条任务上的收件箱通知标已读（照 Multica use-mark-issue-inbox-read-while-viewing）。
 * 触发：打开（或换到另一条任务）、这条任务又来了未读通知、实时连接断后重连、窗口回到前台；每个时机最多写一次。
 * 没有未读（未读汇总里这个空间是 0）不发请求。写完的刷新走服务端的 `inbox:batch` 事件，收件箱列表和未读数跟着变。
 * 收件箱里嵌的任务详情传 `enabled: false`：那边自己读选中的那条，并保住用户手动「标为未读」的那条。
 * 后台（窗口不可见）不发；失败不重试，下一次触发再写。
 */
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';

import { teamApi } from '../api';
import { useTeamEvents } from '../events';
import { teamQueryClient } from '../query/client';
import { unreadSummaryOptions } from '../query/queries';

export function useAppVisible(): boolean {
  const [visible, setVisible] = useState(() => document.visibilityState === 'visible');
  useEffect(() => {
    const onChange = () => setVisible(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', onChange);
    return () => document.removeEventListener('visibilitychange', onChange);
  }, []);
  return visible;
}

export function useMarkIssueInboxReadWhileViewing(spaceId: string, issueId: string, enabled = true): void {
  const visible = useAppVisible();
  const unread = useQuery(unreadSummaryOptions(), teamQueryClient).data?.[spaceId] ?? 0;
  const hasUnread = unread > 0;
  // 每个会让它再读一次的原因都加一：同一任务的通知到了、断线重连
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
    if (e.type !== 'inbox:new') return;
    const item = (e.payload as { item?: { issue_id?: string | null; read?: boolean } } | undefined)?.item;
    if (issueId && item?.issue_id === issueId && !item.read) setGeneration((n) => n + 1);
  });

  useEffect(() => {
    if (!enabled || !issueId || !visible || !hasUnread) return;
    const key = `${issueId}|${generation}`;
    if (written.current === key) return;
    written.current = key;
    void teamApi.post(`/team/v1/issues/${encodeURIComponent(issueId)}/inbox/read`).catch(() => {});
  }, [enabled, issueId, visible, hasUnread, generation]);
}
