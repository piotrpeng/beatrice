/**
 * 打开团队空间分享链接（照 Multica /join 页）：预览 → 确认加入 → 进入空间。
 * 入口是 `kwork://team/join/<码>` 深链（Solo 外壳 MainLayout、Team 外壳 TeamDeepLinkHost 各接各的）。
 * 已是成员直接进去；链接失效、过期给错误提示。
 */
import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { useAuth } from '@/contexts/AuthContext';
import { toast } from '@/lib/toast';

import { teamApi } from '../api';
import { saveMode, teamMode } from '../modeStore';
import { teamPath } from '../nav';
import { teamQueryClient } from '../query/client';
import { spaceListOptions } from '../query/queries';
import type { TeamSpace } from '../useTeamSpaces';
import { spaceErrorText } from './spaceForm';

interface SharePreview {
  space_name: string;
  space_icon: string;
  role: 'admin' | 'member';
  creator_name: string;
  already_member: boolean;
  space_id?: string;
}

export function useJoinByShareLink(): (code: string) => Promise<void> {
  const { t } = useTranslation('teamSpaces');
  const { confirm } = useConfirmDialog();
  const navigate = useNavigate();
  const { dataOwnerId } = useAuth();
  return useCallback(async (code: string) => {
    const enter = (spaceId: string) => {
      saveMode(dataOwnerId, teamMode(spaceId));
      navigate(teamPath(spaceId, 'inbox'));
    };
    let info: SharePreview;
    try {
      info = await teamApi.get<SharePreview>(`/team/v1/share-links/${encodeURIComponent(code)}`);
    } catch (error) {
      toast.error(spaceErrorText(t, error));
      return;
    }
    if (info.already_member && info.space_id) {
      toast.info(t('shareLinks.alreadyMember', { name: info.space_name }));
      enter(info.space_id);
      return;
    }
    const ok = await confirm({
      title: t('shareLinks.joinTitle', { name: info.space_name }),
      description: t('shareLinks.joinDesc', { inviter: info.creator_name, role: t(`roles.${info.role}`) }),
      confirmText: t('shareLinks.join'),
    });
    if (!ok) return;
    try {
      const { space } = await teamApi.post<{ space: TeamSpace }>('/team/v1/share-links/join', { code });
      // 先写进列表缓存：TeamLayout 发现当前空间不在列表里会把人弹回 Solo
      teamQueryClient.setQueryData(spaceListOptions().queryKey, (prev) =>
        prev?.some((s) => s.id === space.id) ? prev : [...(prev ?? []), space],
      );
      void teamQueryClient.invalidateQueries({ queryKey: spaceListOptions().queryKey });
      toast.success(t('shareLinks.joined', { name: space.name }));
      enter(space.id);
    } catch (error) {
      toast.error(spaceErrorText(t, error));
    }
  }, [confirm, dataOwnerId, navigate, t]);
}
