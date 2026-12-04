/** 建好任务后的提示「已创建 UX-n · 查看」：点「查看」才进详情，不打断当前页面。 */
import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { toast } from '@/lib/toast';

import { teamPath } from '../nav';
import type { TeamIssue } from './types';
import { TOAST_ACTION_MS } from '../components/motion';

export function useIssueCreatedToast(spaceId: string): (issue: TeamIssue) => void {
  const { t } = useTranslation('teamIssues');
  const navigate = useNavigate();
  return useCallback(
    (issue: TeamIssue) =>
      toast.success(t('create.done', { id: issue.identifier }), {
        duration: TOAST_ACTION_MS,
        action: { label: t('create.open'), onClick: () => navigate(teamPath(spaceId, `issues/${issue.id}`)) },
      }),
    [t, navigate, spaceId],
  );
}
