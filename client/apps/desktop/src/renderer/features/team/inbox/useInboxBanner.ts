/**
 * 收件箱新通知 → 角落角色（和 Solo 会话同一张卡、同一档「始终 / 仅失焦 / 关闭」，档位与按通知 id 去重在 main 判）。
 * 挂在登录区根（DesktopNotificationSync），停在 Solo 页面也收得到；只在主窗口挂，任务弹出窗不挂。
 * 不弹：正在看这条任务（窗口在前台，地址就是这条任务，或收件箱里选中的是它）、这个空间关了「弹出角落角色」（system_notifications: muted）。
 * 卡片：第一行空间名和头像，第二行通知标题（任务 / 目标标题），第三行这条通知说了什么（和收件箱列表第二行同一句）。
 * 点角色：窗口拉到前台、打开这个空间的收件箱并选中这一项（`inbox?issue=<任务 id，没有任务时是通知 id>`），标为已读。
 * 照 Multica use-realtime-sync 的 inbox:new；Multica 弹的是系统原生横幅、只在失焦时弹，见 ADR-0035。
 */
import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';

import { teamApi } from '../api';
import { useTeamEvents } from '../events';
import { teamPath } from '../nav';
import { detailLabel, failureLabel } from '../pages/InboxPage';
import { teamQueryClient } from '../query/client';
import { spaceListOptions } from '../query/queries';
import type { TeamSpace } from '../useTeamSpaces';
import { isTeamWindowForeground } from '../useTeamWindowForeground';
import { inboxToastKind, type InboxItem } from './inboxModel';

type T = Parameters<typeof detailLabel>[0];

/** 窗口在前台且正停在这条任务上（任务页，或收件箱里选中它） */
export function isViewingInboxTarget(pathname: string, search: string, spaceId: string, issueId: string | null | undefined): boolean {
  if (!issueId || !isTeamWindowForeground()) return false;
  const base = `/team/${spaceId}`;
  if (pathname === `${base}/issues/${issueId}`) return true;
  return pathname.startsWith(`${base}/inbox`) && new URLSearchParams(search).get('issue') === issueId;
}

async function findSpace(spaceId: string): Promise<TeamSpace | undefined> {
  const cached = await teamQueryClient.ensureQueryData(spaceListOptions()).catch(() => [] as TeamSpace[]);
  const hit = cached.find((s) => s.id === spaceId);
  if (hit) return hit;
  // 刚被拉进的空间还不在缓存里：重取一次
  const fresh = await teamQueryClient.fetchQuery(spaceListOptions()).catch(() => [] as TeamSpace[]);
  return fresh.find((s) => s.id === spaceId);
}

export function useInboxBanner(): void {
  const navigate = useNavigate();
  const location = useLocation();
  const here = useRef(location);
  here.current = location;
  const { t: rawT, i18n } = useTranslation('teamInbox');
  const t = rawT as unknown as T;
  const tIssues = useTranslation('teamIssues').t;
  const tTeam = useTranslation('team').t;
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  /** route → 通知 id，点击后标已读 */
  const pending = useRef(new Map<string, string>());

  useTeamEvents((e) => {
    if (e.type === 'chat:done') {
      const reply = e.payload as { chat_id?: string; space_id?: string; status?: string; notification_title?: string | null; message?: { id?: string; content?: string } } | undefined;
      const spaceId = e.space_id ?? reply?.space_id;
      const chatId = reply?.chat_id;
      const messageId = reply?.message?.id;
      if (!spaceId || !chatId || !messageId || reply?.notification_title == null || !window.electronAPI?.team?.notify) return;
      const page = teamPath(spaceId, 'chat');
      void Promise.all([
        teamApi.get<{ preferences?: Record<string, string> }>(
          `/team/v1/spaces/${encodeURIComponent(spaceId)}/notification-preferences`,
        ).catch(() => null),
        findSpace(spaceId),
      ]).then(([res, space]) => {
        if (!active.current || !space ||
          res?.preferences?.system_notifications === 'muted' || res?.preferences?.chat_replies === 'muted') return;
        return window.electronAPI.team.notify({
          itemId: `chat:${messageId}`,
          spaceName: space.name,
          spaceAvatar: space.icon ?? '',
          title: reply.notification_title || t('settings.groups.chat_replies.label'),
          body: reply.message?.content?.trim().replace(/\s+/g, ' ').slice(0, 160) || t('chat_reply'),
          kind: 'done',
          route: `${page}?session=${encodeURIComponent(chatId)}`,
        });
      });
      return;
    }
    if (e.type !== 'inbox:new') return;
    const item = (e.payload as { item?: InboxItem } | undefined)?.item;
    const spaceId = item?.space_id || e.space_id;
    if (!item?.id || !spaceId || !window.electronAPI?.team?.notify) return;
    if (item.type === 'status_changed' && item.details?.to === 'in_progress') return;
    if (isViewingInboxTarget(here.current.pathname, here.current.search, spaceId, item.issue_id)) return;
    void Promise.all([
      teamApi
        .get<{ preferences?: Record<string, string> }>(`/team/v1/spaces/${encodeURIComponent(spaceId)}/notification-preferences`)
        .catch(() => null), // 取不到偏好按默认（开）
      findSpace(spaceId),
    ]).then(([res, space]) => {
      if (!active.current || res?.preferences?.system_notifications === 'muted' ||
          isViewingInboxTarget(here.current.pathname, here.current.search, spaceId, item.issue_id)) return;
      const route = teamPath(spaceId, `inbox?issue=${encodeURIComponent(item.issue_id || item.id)}`);
      const statusName = (key: string) => tIssues(`statusName.${key}`, { defaultValue: key });
      const body = item.type === 'task_failed' ? failureLabel(t, item.body, i18n.language) : detailLabel(t, item, statusName, i18n.language);
      pending.current.set(route, item.id);
      return window.electronAPI.team.notify({
        itemId: item.id,
        spaceName: space?.name || tTeam('switcher.team'),
        spaceAvatar: space?.icon ?? '',
        title: item.issue_title || item.goal_title || item.title || 'Kwork',
        body,
        kind: inboxToastKind(item.type),
        route,
      });
    });
  });

  useEffect(
    () =>
      window.electronAPI?.team?.onNavigate?.((route) => {
        navigate(route);
        const id = pending.current.get(route);
        if (!id) return;
        pending.current.delete(route);
        void teamApi.post(`/team/v1/inbox/${encodeURIComponent(id)}/read`).catch(() => {});
      }),
    [navigate],
  );
}
