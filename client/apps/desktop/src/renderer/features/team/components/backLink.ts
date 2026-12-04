/** 详情页面包屑最前的返回：嵌在收件箱时由外面给；从收件箱 / 我的任务点进来时按路由 state.from 回到那一页（带选中） */
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';

export interface BackLink {
  label: string;
  onClick: () => void;
}

export function useBackLink(back: BackLink | undefined): BackLink | undefined {
  const { t } = useTranslation('teamIssues');
  const { t: ti } = useTranslation('teamInbox');
  const navigate = useNavigate();
  const from = (useLocation().state as { from?: unknown } | null)?.from;
  if (back) return back;
  if (typeof from !== 'string') return undefined;
  const page = from.split('?')[0];
  const label = page.endsWith('/inbox') ? ti('page.title') : page.endsWith('/my-issues') ? t('page.myIssues') : '';
  return label ? { label, onClick: () => navigate(-1) } : undefined;
}
