/** 选任务（标为重复、父子任务、唤醒条件、项目里添加已有任务）：按编号或标题搜本空间的任务；本身是重复的任务不列出（照 Multica），`hide` 命中的也不列。 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { qs, teamApi } from '../../api';
import { useIssueCatalog } from '../catalog';
import { StatusIcon } from '../icons';
import type { TeamIssue } from '../types';

export function IssueSearchList({
  spaceId,
  excludeIds,
  hide,
  onPick,
}: {
  spaceId: string;
  excludeIds: string[];
  hide?: (issue: TeamIssue) => boolean;
  onPick: (issue: TeamIssue) => void;
}) {
  const { t } = useTranslation('teamIssues');
  const catalog = useIssueCatalog();
  const [query, setQuery] = useState('');
  const [issues, setIssues] = useState<TeamIssue[]>([]);

  useEffect(() => {
    let alive = true;
    const timer = setTimeout(() => {
      teamApi
        .get<{ issues: TeamIssue[] }>(
          `/team/v1/spaces/${encodeURIComponent(spaceId)}/issues${qs({ q: query.trim(), sort: 'updated_at', direction: 'desc', limit: 20 })}`,
        )
        .then((r) => alive && setIssues(r?.issues ?? []))
        .catch(() => alive && setIssues([]));
    }, 200);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [spaceId, query]);

  const shown = issues.filter((i) => !excludeIds.includes(i.id) && !i.duplicate_of && !hide?.(i));
  return (
    <div>
      <input
        autoFocus
        aria-label={t('relations.search')}
        className="mb-1 w-full rounded-md border border-[var(--border-default)] bg-transparent px-2 py-1 text-sm outline-none"
        placeholder={t('relations.search')}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      <div role="listbox" aria-label={t('relations.search')} className="max-h-64 overflow-auto">
        {shown.map((i) => (
          <button
            key={i.id}
            type="button"
            role="option"
            aria-selected={false}
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-[var(--surface-hover)]"
            onClick={() => onPick(i)}
          >
            <StatusIcon status={catalog.status(i.status)} category={i.status_category} />
            <span className="shrink-0 text-xs text-[var(--text-tertiary)]">{i.identifier}</span>
            <span className="min-w-0 flex-1 truncate">{i.title}</span>
          </button>
        ))}
        {shown.length === 0 && <div className="px-2 py-1.5 text-sm text-[var(--text-tertiary)]">{t('picker.empty')}</div>}
      </div>
    </div>
  );
}
