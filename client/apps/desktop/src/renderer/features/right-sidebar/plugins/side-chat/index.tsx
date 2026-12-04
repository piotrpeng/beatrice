/**
 * side-chat plugin —— 右侧栏「辅助对话」tab。
 *
 * 用途:主任务跑到一半想岔开问一句,又不想污染主线。开一个 tab,里面是一条
 * 独立任务,继承宿主会话的项目 / 工作目录 / 模型 / 来源,主任务原样不动。
 *
 * 会话在 TabBody 首次挂载时创建,id 存进 tab state(随 RSB 持久化),重开窗口
 * 后原位复活。宿主会话 id 就是"承接自"的来源,不另存一份。
 *
 * 默认不进左侧栏,关掉 tab 就找不回来;顶栏「保存到左侧栏」把它转成普通任务。
 * 按钮在发出第一条消息后才出现:空着转正会丢掉首发时从宿主分叉的上下文(main 侧
 * sessions:promote-side-chat 同样拒绝空会话,这里只兜点击与落库之间的竞态)。
 */
// Modified by the Kwork project.

import { useEffect, useRef, useState } from 'react';
import { AlertCircle, LoaderCircle, MessagesSquare } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';

import { Button } from '@/components/ui/button';
import { CCAgentSessionView } from '@/features/cc-agent/CCAgentSessionView';
import * as sessionService from '@/lib/sessionService';
import { appendQuoteToDraft } from '@/lib/composerDraftStore';
import { ApiError } from '@/lib/httpClient';
import { createLogger } from '@/lib/logger';
import { onPatch } from '@/lib/sessionsBus';
import { toast } from '@/lib/toast';
import { useDocumentVisible, useWindowVisible } from '@/hooks/useWindowVisible';
import { isProjectDraftRightSidebarSessionId } from '../../../../../shared/rightSidebarDraftSession';
import { CenteredState } from '../../CenteredState';
import { SidebarHostSessionProvider } from '../../lib/sidebarHostSession';
import { registerTabKind } from '../../registry';
import type { TabKindHostContext, TabKindPlugin } from '../../types';
import { createSideChatSession } from './createSideChatSession';
import { hydrateSideChatState, type SideChatState } from './state';

const log = createLogger('SideChatPlugin');

function SideChatTabPillTitle({ t }: { state: SideChatState; t: TFunction }) {
  return <>{t('rightSidebar.tabs.kinds.sideChat')}</>;
}

function SideChatTabBody({
  state,
  ctx,
  active,
  shellVisible = true,
}: {
  state: SideChatState;
  ctx: TabKindHostContext;
  active?: boolean;
  shellVisible?: boolean;
}) {
  const { t } = useTranslation();
  const windowVisible = useWindowVisible(Boolean(active && shellVisible));
  const documentVisible = useDocumentVisible(Boolean(active && shellVisible));
  const viewVisible = Boolean(active && shellVisible && windowVisible);
  const chatRealtime = Boolean(active && shellVisible && documentVisible);

  const [sessionId, setSessionId] = useState<string | null>(state.sessionId);
  const [failed, setFailed] = useState(false);
  // 建会话只允许发生一次。StrictMode 双挂载、tab 快速切换重挂载都会重跑 effect,
  // 没有这道闸就会建出一串空任务。
  const creatingRef = useRef(false);
  const [hostTitle, setHostTitle] = useState<string | null>(null);
  // null = 还没读到会话行;true = 已转成普通任务(在左侧栏里)。
  const [saved, setSaved] = useState<boolean | null>(null);
  // 发过消息才能保存。发送路径会经 sessionsBus 广播 userSendAt,这里跟着翻。
  const [sent, setSent] = useState(false);
  const [saving, setSaving] = useState(false);
  // 新会话还没发消息：主任务还不存在，没有可承接的上下文。
  const hostIsDraft = isProjectDraftRightSidebarSessionId(ctx.sessionId);

  useEffect(() => {
    if (hostIsDraft) return;
    if (state.sessionId) {
      setSessionId(state.sessionId);
      return;
    }
    if (creatingRef.current) return;
    creatingRef.current = true;
    let cancelled = false;
    void (async () => {
      try {
        const created = await createSideChatSession(ctx.sessionId, {
          forkAtMessageClientId: state.forkAtMessageClientId,
        });
        if (cancelled) return;
        // 先写草稿再挂会话视图:输入框挂载时直接读到引用。
        if (state.pendingQuote) appendQuoteToDraft(created.id, state.pendingQuote);
        setSessionId(created.id);
        // 分叉点已经落到会话行上、引用已经进了草稿,tab state 不再留一份
        // (留着只会在重开时误导)。
        ctx.patchState({ sessionId: created.id, pendingQuote: null } satisfies SideChatState);
      } catch (err) {
        log.warn('create side chat session failed', err);
        if (!cancelled) {
          setFailed(true);
          // 失败后允许重试:用户关掉 tab 重开就是一次新尝试。
          creatingRef.current = false;
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // ctx 每帧新建对象,只认真正决定身份的两个字段。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ctx.sessionId, state.sessionId]);

  useEffect(() => {
    if (hostIsDraft) return;
    let cancelled = false;
    void sessionService
      .get(ctx.sessionId)
      .then((host) => {
        if (!cancelled) setHostTitle(host?.title?.trim() || null);
      })
      .catch(() => {
        // 拿不到标题就只显示通用文案,不挡功能。
      });
    return () => {
      cancelled = true;
    };
  }, [ctx.sessionId]);

  useEffect(() => {
    if (!sessionId) return;
    let cancelled = false;
    setSaved(null);
    setSent(false);
    const off = onPatch((id, patch) => {
      if (id !== sessionId) return;
      if (patch.userSendAt) setSent(true);
      if (patch.source === 'desktop' || patch.source === 'orca-side-chat') setSaved(true);
    });
    void sessionService
      .get(sessionId)
      .then((row) => {
        if (cancelled || !row) return;
        setSaved(row.source !== 'side-chat');
        if (row.userSendAt || (row._count?.messages ?? 0) > 0) setSent(true);
      })
      .catch(() => {
        // 读不到就不出按钮,不挡对话本身。
      });
    return () => {
      cancelled = true;
      off();
    };
  }, [sessionId]);

  const saveToSidebar = async () => {
    if (!sessionId || saving) return;
    setSaving(true);
    try {
      await sessionService.promoteSideChat(sessionId);
      setSaved(true);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'PRECONDITION_FAILED') {
        toast.error(t('rightSidebar.tabs.sideChat.saveNeedsMessage'));
        return;
      }
      log.warn('promote side chat failed', err);
      toast.error(t('rightSidebar.tabs.sideChat.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  if (hostIsDraft) {
    return (
      <CenteredState icon={MessagesSquare} label={t('rightSidebar.tabs.sideChat.needsHostMessage')} />
    );
  }

  if (failed) {
    return (
      <CenteredState icon={AlertCircle} label={t('rightSidebar.tabs.sideChat.createFailed')} />
    );
  }

  if (!sessionId) {
    return (
      <CenteredState icon={LoaderCircle} spinning label={t('rightSidebar.tabs.sideChat.creating')} />
    );
  }

  return (
    // 内嵌会话里的侧栏入口要开到宿主会话的可见桶,而不是辅助对话自己的桶。
    <SidebarHostSessionProvider sessionId={ctx.sessionId}>
      <div className="flex h-full min-h-0 w-full flex-col">
        <div
          className="flex shrink-0 items-center gap-2 border-b px-3 py-1 text-xs text-muted-foreground"
          style={{ borderColor: 'var(--border-default)' }}
        >
          <span className="min-w-0 flex-1 truncate" title={hostTitle ?? undefined}>
            {hostTitle
              ? t('rightSidebar.tabs.sideChat.derivedFrom', { title: hostTitle })
              : t('rightSidebar.tabs.sideChat.derivedFromUnknown')}
          </span>
          {saved === true && (
            <span className="shrink-0">{t('rightSidebar.tabs.sideChat.saved')}</span>
          )}
          {saved === false && sent && (
            <Button
              variant="secondary"
              size="xxs"
              compact
              type="button"
              loading={saving}
              onClick={() => void saveToSidebar()}
            >
              {t('rightSidebar.tabs.sideChat.saveToSidebar')}
            </Button>
          )}
        </div>
        <div className="chat-rail-compact min-h-0 flex-1">
          <CCAgentSessionView
            key={sessionId}
            sessionIdProp={sessionId}
            compact
            compactToolbar
            viewVisible={viewVisible}
            chatRealtime={chatRealtime}
            navigationMode="sidebar-embedded"
            isSideChatView
            sidebarTargetSessionId={ctx.sessionId}
          />
        </div>
      </div>
    </SidebarHostSessionProvider>
  );
}

const plugin: TabKindPlugin<SideChatState> = {
  kind: 'side-chat',
  menu: {
    kind: 'side-chat',
    labelKey: 'rightSidebar.tabs.kinds.sideChat',
    icon: MessagesSquare,
    order: 12,
    enabled: true,
  },
  TabPillTitle: SideChatTabPillTitle,
  TabBody: SideChatTabBody,
  defaultState: () => ({ sessionId: null }),
  hydrateState: hydrateSideChatState,
  onBeforeClose: async (state, { tabId, sessionId: parentSessionId }) => {
    if (!state.sessionId) return true;
    try {
      await window.electronAPI.maker.closeLinkedOrcaSideChat({ tabId, parentSessionId, sessionId: state.sessionId });
      return true;
    } catch (error) {
      log.warn('unable to archive linked side chat', error);
      toast.error(error instanceof Error ? error.message : String(error));
      return false;
    }
  },
};

registerTabKind(plugin as unknown as TabKindPlugin, import.meta.hot);

export { SideChatTabBody };
