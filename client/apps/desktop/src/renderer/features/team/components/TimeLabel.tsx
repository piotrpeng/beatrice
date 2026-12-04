/**
 * 团队时间线里的时间：当天的写相对时间（「5 分钟前」，和 Solo 侧栏一样），更早的写「10月25日 14:52」，悬停看完整时间。
 * 任务时间线（Timeline）和目标详情共用。
 */
import { useTranslation } from 'react-i18next';

import { formatRelative } from '@/hooks/useRelativeTime';
import { cn } from '@/lib/utils';

import { TeamTip } from './TeamTip';

export function useTimeLabel(): (iso: string) => string {
  const { t, i18n } = useTranslation();
  return (iso) => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    if (d.toDateString() === new Date().toDateString()) return formatRelative(d.getTime(), Date.now(), t);
    return d.toLocaleString(i18n.language, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  };
}

export function TimeLabel({ iso, className }: { iso: string; className?: string }) {
  const { i18n } = useTranslation();
  const label = useTimeLabel();
  return (
    <TeamTip text={new Date(iso).toLocaleString(i18n.language)}>
      <span className={cn('shrink-0 cursor-default text-12 text-[var(--text-tertiary)]', className)}>{label(iso)}</span>
    </TeamTip>
  );
}
