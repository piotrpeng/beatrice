/**
 * 右下角浮动对话（照 Multica floating-chat / chat-fab / chat-window）：Team 布局内容区右下角一个圆形浮钮，所有 Team 页面共用，
 * 点开弹出对话面板（浮钮这时收起）。面板里就是任务页「私聊」那份对话（DockChatPanel），区别：
 * - 不绑任务，第一条消息不带任务引用
 * - 打开时接着上次在浮动面板里用的那段对话（按团队空间记在本机），没有就是新对话，默认员工见 defaultChatEmployee
 * - 默认 380 × 600，拖左边、上边、左上角调大小（最小 360 × 480，最大内容区的 90%），「展开」撑到最大、再点还原到最小，
 *   右上角「最小化」收回浮钮（照 Multica use-chat-resize / chat-resize-handles）；窄窗口（< 1100px）改成贴右侧的全高抽屉，
 *   不挡主要内容，不能调大小；Esc 收起
 * - 浮钮：有在跑的对话时右上角一颗呼吸的运行点，否则有未读回复时右上角亮点；面板从右侧滑入、滑出（DESIGN §14.4 侧滑面板），滑完再画对话；悬停提示区分默认 / 未读 / 运行中，带快捷键（Ctrl/⌘J 开关）
 * 出不出由 floatingChatStore 决定：设置里关了、在「对话」页、任务详情的「私聊」开着时都不出。
 */
import { useQuery } from '@tanstack/react-query';
import { Expand, MessageCircle, Shrink } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation } from 'react-router-dom';

import { QuickChatResizeHandles, useQuickChatPanelSize } from '@/components/layout/QuickChatPanelSize';
import { QuickChatActions, type QuickChatItem } from '@/components/layout/QuickChatBar';
import { AttentionDot } from '@/components/sidebar/AttentionDot';
import { useAppShortcutDisplay } from '@/hooks/useAppShortcut';
import { cn } from '@/lib/utils';

import { useEntered, usePresence } from '../components/motion';
import { TeamTip } from '../components/TeamTip';
import { STATE } from '../stateColors';
import { teamPath, useTeamSpaceId } from '../nav';
import { teamQueryClient } from '../query/client';
import { chatListOptions, chatPendingOptions, employeeListOptions } from '../query/queries';
import { shortcutLayerOpen } from '../useTeamShortcut';
import { useNarrowWindow } from '../useNarrowWindow';
import { DOCK_ICON_BUTTON, DockChatPanel } from './DockChatPanel';
import {
  lastFloatingChat,
  rememberFloatingChat,
  selectFloatingChat,
  startNewFloatingChat,
  setFloatingChatExpanded,
  setFloatingChatOpen,
  setFloatingChatSize,
  useFloatingChatEmployee,
  useFloatingChatState,
  useFloatingChatVisible,
} from './floatingChatStore';
import { useChatUnread } from './useChatUnread';

/** 浮钮占的位置：边距 + 直径 + 与页面内容的间隙。TeamLayout 把它设成 `--chat-launcher-clearance`，贴右下角的东西据此让位 */
export const CHAT_LAUNCHER_CLEARANCE = '4.5rem';

function FloatingFab({ spaceId }: { spaceId: string }) {
  const { t } = useTranslation('teamChat');
  const running = (useQuery(chatPendingOptions(spaceId), teamQueryClient).data?.length ?? 0) > 0;
  const unread = useChatUnread(spaceId, null);
  const keys = useAppShortcutDisplay('team-toggle-chat');
  const label = running ? t('floating.running') : unread > 0 ? t('floating.unread', { count: unread }) : t('floating.default');
  return (
    <TeamTip text={label} keys={keys}>
      <button
        type="button"
        aria-label={label}
        data-floating-chat="fab"
        data-running={running || undefined}
        data-unread={unread > 0 || undefined}
        onClick={() => setFloatingChatOpen(true)}
        className={cn(
          'absolute bottom-4 right-4 z-40 flex size-10 items-center justify-center rounded-full border border-[var(--border-default)]',
          'bg-[var(--surface-elevated)] text-[var(--text-secondary)] shadow-lg hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
        )}
      >
        <MessageCircle size={18} />
        {running ? (
          <span
            aria-hidden
            data-floating-chat-running
            className={cn('absolute right-0 top-0 size-2.5 animate-pulse rounded-full ring-2 ring-[var(--surface-elevated)]', STATE.orange.dot)}
          />
        ) : (
          unread > 0 && (
            <AttentionDot tone="done" size={10} className="absolute right-0 top-0 ring-2 ring-[var(--surface-elevated)]" />
          )
        )}
      </button>
    </TeamTip>
  );
}

function FloatingPanel({ spaceId, presence, onChatChange }: { spaceId: string; presence: ReturnType<typeof usePresence<string>>; onChatChange: (id: string | null) => void }) {
  const { t } = useTranslation('teamChat');
  const narrow = useNarrowWindow();
  const close = () => setFloatingChatOpen(false);
  const [panel, setPanel] = useState<HTMLElement | null>(null);
  const enter = useEntered();
  const { newChatRequest, size, expanded } = useFloatingChatState();
  const preferredEmployee = useFloatingChatEmployee(spaceId);
  const resize = useQuickChatPanelSize(narrow ? null : panel, size, expanded, setFloatingChatSize, setFloatingChatExpanded);
  const expandLabel = resize.expanded ? t('floating.restore') : t('floating.expand');
  return (
    // 不能加 role="dialog"：useTeamShortcut 把页面上有 dialog 当成「有弹窗开着」，单键快捷键会全部让路
    <aside
      ref={(el) => {
        setPanel(el);
        presence.ref(el);
        enter.ref(el);
      }}
      data-state={presence.state}
      inert={presence.state === 'closed'}
      onAnimationEnd={(e) => {
        presence.onAnimationEnd(e);
        enter.onAnimationEnd(e);
      }}
      aria-label={t('floating.title')}
      data-floating-chat={narrow ? 'drawer' : 'panel'}
      style={narrow ? undefined : { width: resize.width, height: resize.height }}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !e.defaultPrevented && !shortcutLayerOpen()) close();
      }}
      className={cn(
        'team-slide-right absolute z-40 flex flex-col overflow-hidden border-[var(--border-default)] bg-[var(--surface)]',
        narrow
          ? 'inset-y-0 right-0 w-[min(420px,calc(100%-48px))] border-l shadow-xl'
          : 'bottom-4 right-4 max-h-[calc(100%-2rem)] max-w-[calc(100%-2rem)] rounded-xl border shadow-xl',
      )}
    >
      {!narrow && <QuickChatResizeHandles resize={resize} />}
      {enter.entered && <DockChatPanel
        key={newChatRequest}
        preferredEmployee={preferredEmployee}
        pickChat={(chats) => {
          const last = lastFloatingChat(spaceId);
          return chats.find((c) => c.id === last && c.status === 'active')?.id ?? null;
        }}
        newDraftId="new:floating"
        // 窄窗口的抽屉顶着窗口右上角（给窗口按钮让位）；宽窗口的浮窗在页面中间
        windowChrome={narrow}
        onChatChange={onChatChange}
        offerKwork
        onClose={close}
        minimize
        windowActions={
          narrow ? undefined : (
            <TeamTip text={expandLabel}>
              <button type="button" aria-label={expandLabel} className={DOCK_ICON_BUTTON} onClick={resize.toggleExpand}>
                {resize.expanded ? <Shrink size={14} /> : <Expand size={14} />}
              </button>
            </TeamTip>
          )
        }
      />}
    </aside>
  );
}

export function FloatingChat({ showFab = true, onChatChange }: { showFab?: boolean; onChatChange?: (id: string) => void } = {}) {
  const spaceId = useTeamSpaceId();
  const { pathname } = useLocation();
  const visible = useFloatingChatVisible(pathname, teamPath(spaceId, 'chat'));
  const { open } = useFloatingChatState();
  // 浮钮出来就先取对话列表和员工，点开时面板直接有内容（冷开不用等两趟请求）
  useEffect(() => {
    if (!visible || !spaceId) return;
    void teamQueryClient.prefetchQuery(chatListOptions(spaceId));
    void teamQueryClient.prefetchQuery(employeeListOptions(spaceId));
  }, [visible, spaceId]);
  // 收起时面板先播完滑出再卸，浮钮当场回来
  const presence = usePresence(open ? spaceId : null);
  if (!visible) return null;
  return (
    <>
      {presence.value && <FloatingPanel spaceId={presence.value} presence={presence} onChatChange={(id) => {
        rememberFloatingChat(spaceId, id);
        if (id) onChatChange?.(id);
      }} />}
      {showFab && !open && <FloatingFab spaceId={spaceId} />}
    </>
  );
}

export function TeamQuickChatActions({ spaceId, visited, onForget }: { spaceId: string; visited: string[]; onForget: (id: string) => void }) {
  const { t } = useTranslation('teamChat');
  const { open } = useFloatingChatState();
  const chats = useQuery(chatListOptions(spaceId), teamQueryClient).data;
  const pending = useQuery(chatPendingOptions(spaceId), teamQueryClient).data;
  const runs = new Set(pending?.map((run) => run.chat_id));
  const awaiting = new Set(pending?.filter((run) => run.awaiting).map((run) => run.chat_id));
  const conversations = (chats ?? [])
    .filter((chat) => chat.status === 'active')
    .sort((a, b) => (b.last_message?.created_at ?? b.updated_at).localeCompare(a.last_message?.created_at ?? a.updated_at))
    .map((chat): QuickChatItem => {
      const running = runs.has(chat.id);
      return {
        id: chat.id,
        activityAt: chat.last_message?.created_at ?? chat.updated_at,
        title: chat.title || t('untitled'),
        running,
        unread: chat.has_unread,
        attention: awaiting.has(chat.id) ? 'awaiting' : !running && chat.last_message?.failure_reason ? 'error' : undefined,
      };
    });
  const last = lastFloatingChat(spaceId);
  return <QuickChatActions conversations={conversations} visited={visited} onForget={(id) => {
      onForget(id);
      if (open && last === id) setFloatingChatOpen(false);
    }}
    openId={open ? last : null} newOpen={open && !last}
    onNew={() => startNewFloatingChat(spaceId)} onSelect={(id) => selectFloatingChat(spaceId, id)} />;
}
