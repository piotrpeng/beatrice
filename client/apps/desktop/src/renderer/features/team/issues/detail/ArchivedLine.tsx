import { Archive } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { TeamIssue } from '../types';

/** 任务已归档：标题下一行灰条写明，右侧可直接取消归档（ADR-0026 第 9 条） */
export function ArchivedLine({ issue, onUnarchive }: { issue: TeamIssue; onUnarchive: () => void }) {
  const { t } = useTranslation('teamIssues');
  if (!issue.archived_at) return null;
  return (
    <div
      className="mt-2 flex min-w-0 items-center gap-1.5 rounded-md bg-[var(--surface-hover-soft)] px-2.5 py-1.5 text-13 text-[var(--text-secondary)]"
      data-archived-line
    >
      <Archive className="h-3.5 w-3.5 shrink-0" />
      <span className="min-w-0 flex-1 truncate">{t('detail.archivedNote')}</span>
      <button type="button" className="shrink-0 rounded px-1.5 py-0.5 text-[var(--text-primary)] hover:bg-[var(--surface-hover)]" onClick={onUnarchive}>
        {t('menu.unarchive')}
      </button>
    </div>
  );
}
