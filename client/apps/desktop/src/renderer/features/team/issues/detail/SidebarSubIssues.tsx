import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { teamPath } from '../../nav';
import { useIssueCatalog } from '../catalog';
import { StatusIcon } from '../icons';
import { useStatusLabel } from '../pickers';
import type { ChildrenResult, TeamIssue } from '../types';
import { SidebarSectionHeader } from './SidebarSectionHeader';

const PREVIEW_LIMIT = 10;
const isFinished = (issue: TeamIssue) => issue.status_category === 'done' || issue.status_category === 'closed';

export function SidebarSubIssues({ data }: { data: ChildrenResult }) {
  const { t } = useTranslation('teamIssues');
  const catalog = useIssueCatalog();
  const getStatusLabel = useStatusLabel();
  const [open, setOpen] = useState(true);
  const [expanded, setExpanded] = useState(false);
  if (!data.issues.length) return null;
  const total = data.issues.length;
  const closed = data.issues.filter((child) => child.status_category === 'done').length;
  const byId = new Map(data.issues.map((child) => [child.id, child]));
  const ordered = data.groups.flatMap((group) => group.issue_ids.flatMap((id) => byId.get(id) ?? []));
  const shown = total > PREVIEW_LIMIT
    ? [...ordered.filter((child) => !isFinished(child)), ...ordered.filter(isFinished)]
    : ordered;
  return (
    <section aria-label={t('sidebar.subIssues')}>
      <SidebarSectionHeader title={t('detail.subIssues')} open={open} onToggle={() => setOpen(!open)}
        trailing={
          <span role="progressbar" aria-label={t('sidebar.subIssues')} aria-valuemin={0}
            aria-valuemax={total} aria-valuenow={closed} className="tabular-nums text-[var(--text-tertiary)]">
            {closed}/{total}
          </span>
        } />
      {open && (
        <ul className="ml-2">
          {(expanded ? shown : shown.slice(0, PREVIEW_LIMIT)).map((child) => {
            const status = catalog.status(child.status);
            const statusLabel = getStatusLabel(status, child.status);
            return (
              <li key={child.id}>
                <Link to={teamPath(child.space_id, 'issues/' + encodeURIComponent(child.id))}
                  aria-label={[child.identifier, child.title, statusLabel].join(' ')}
                  className="flex min-w-0 items-center gap-2 rounded px-2 py-1.5 text-12 hover:bg-[var(--surface-hover)]">
                  <StatusIcon status={status} category={child.status_category} className="size-3.5 shrink-0" />
                  <span className="shrink-0 text-[var(--text-tertiary)]">{child.identifier}</span>
                  <span className="min-w-0 truncate" title={child.title}>{child.title}</span>
                </Link>
              </li>
            );
          })}
          {total > PREVIEW_LIMIT && (
            <li>
              <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
                className="rounded px-2 py-1.5 text-12 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]">
                {expanded ? t('sidebar.showLess') : t('sidebar.showMore', { count: total - PREVIEW_LIMIT })}
              </button>
            </li>
          )}
        </ul>
      )}
    </section>
  );
}
