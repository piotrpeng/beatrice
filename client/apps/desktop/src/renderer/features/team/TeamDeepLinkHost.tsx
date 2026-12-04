import { isAwbProductModeEnabled } from '../../../shared/awbProductMode';
/**
 * Team 外壳接深链（kwork:// 链接、通知、悬浮窗回主窗口……）。Team 模式下 MainLayout 不挂载，没有这一份时
 * 推来的深链和冷启动缓存的那条都没人接。
 * - Team 的目的地（任务、对话、分享链接）就地处理
 * - Solo 的目的地（会话、项目、新建对话、导入、设置）记下来切回 Solo，MainLayout 挂载时取走照原样处理
 */
import { useCallback, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { toast } from '@/lib/toast';
import { toggleAgentIslandSoundEnabled } from '@/hooks/useAgentIslandSettings';

import { teamDeepLinkPath } from './nav';
import { useJoinByShareLink } from './spaces/shareLinkJoin';
import { useTeamSpaces } from './useTeamSpaces';

export type DeepLinkPayload = Parameters<Parameters<Window['electronAPI']['onDeepLinkNavigate']>[0]>[0];
type IssueDeepLink = Extract<DeepLinkPayload, { type: 'team-issue' | 'team-project' }>;

let soloHandoff: DeepLinkPayload | null = null;

/** MainLayout 挂载时取一次：Team 外壳交过来的 Solo 目的地（从 Team 切回 Solo 一定重新挂载 MainLayout） */
export function takeSoloDeepLinkHandoff(): DeepLinkPayload | null {
  const payload = soloHandoff;
  soloHandoff = null;
  return payload;
}

/**
 * 任务深链先看目标空间在不在自己的空间列表里（同 TeamLayout 的数据源）：不在就不导航，提示「任务不存在或已被删除」，留在原页面。
 * 列表还没取到（冷启动）先记着，取到再判；取不到就一直记着，不导航。
 */
export function TeamDeepLinkHost() {
  const navigate = useNavigate();
  const join = useJoinByShareLink();
  const { t } = useTranslation('teamIssues');
  const spaces = useTeamSpaces();
  const spacesRef = useRef(spaces);
  spacesRef.current = spaces;
  const pendingIssue = useRef<IssueDeepLink | null>(null);
  const flushIssue = useCallback(() => {
    const { loaded, spaces: list } = spacesRef.current;
    const link = pendingIssue.current;
    if (!link || !loaded) return;
    pendingIssue.current = null;
    if (list.some((s) => s.id === link.spaceId)) navigate(teamDeepLinkPath(link));
    else toast.error(t('detail.notFound'));
  }, [navigate, t]);
  useEffect(() => flushIssue(), [flushIssue, spaces.loaded, spaces.spaces]);
  const handle = useCallback(
    (payload: DeepLinkPayload) => {
      if (payload.type === 'team-join') void join(payload.code);
      else if (payload.type === 'team-issue' || payload.type === 'team-project') {
        pendingIssue.current = payload;
        flushIssue();
      } else if (payload.type === 'team-chat') navigate(teamDeepLinkPath(payload));
      else {
        soloHandoff = payload;
        navigate('/cc-agent');
      }
    },
    [flushIssue, join, navigate],
  );
  useEffect(() => window.electronAPI.onDeepLinkNavigate(handle), [handle]);
  useEffect(() => window.electronAPI?.onApplicationMenuCommand?.((command) => {
    if (isAwbProductModeEnabled()) return;
    if (command === 'open-agent-island-settings') navigate('/settings?tab=agent-island');
    else if (command === 'toggle-agent-island-sound') toggleAgentIslandSoundEnabled();
  }), [navigate]);
  // 冷启动缓存的那条：Solo、Team 哪个外壳先挂谁取（同 MainLayout 的 pull-on-mount，ref 防严格模式取两次）
  const pulled = useRef(false);
  useEffect(() => {
    if (pulled.current) return;
    pulled.current = true;
    void window.electronAPI.takePendingDeepLink().then((payload) => payload && handle(payload));
  }, [handle]);
  return null;
}
