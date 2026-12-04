/**
 * 小队详情右栏的「最近工作」：派给这个小队的任务按最近更新排，列前 8 条，点一行进任务详情。
 * 「查看全部」就地换成任务页同一个列表（只有列表视图，负责人定死这个小队），「收起」回到 8 条。
 * 没有任务时一行说明 + 「新建任务」（负责人预填这个小队）；小队已归档时不给新建。
 */
import { useQuery } from '@tanstack/react-query';
import { ListTodo, Plus } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { Button } from '@/components/ui/button';
import { formatRelative } from '@/hooks/useRelativeTime';
import { cn } from '@/lib/utils';

import { SkeletonRows } from '../components/LoadStates';
import { EmptyState } from '../inbox/EmptyState';
import { useIssueCatalog } from '../issues/catalog';
import { CreateIssueDialog, type IssueDraft } from '../issues/CreateIssueDialog';
import { useIssueCreatedToast } from '../issues/createdToast';
import { StatusIcon } from '../issues/icons';
import { IssuesView } from '../issues/IssuesView';
import { teamPath } from '../nav';
import { SQUAD_RECENT_WORK, squadWorkOptions } from '../query/pageQueries';
import { teamQueryClient } from '../query/client';
import type { Squad } from './squadData';

export function SquadRecentWork({ squad }: { squad: Squad }) {
  const { t } = useTranslation('teamSquads');
  const common = useTranslation().t;
  const navigate = useNavigate();
  const catalog = useIssueCatalog();
  const spaceId = squad.space_id;
  const query = useQuery(squadWorkOptions(spaceId, squad.id), teamQueryClient);
  const issues = query.data ?? [];
  const [expanded, setExpanded] = useState(false);
  const [creating, setCreating] = useState<Partial<IssueDraft> | null>(null);
  const onCreated = useIssueCreatedToast(spaceId);
  const fixed = useMemo(() => ({ assignee: [`squad:${squad.id}`] }), [squad.id]);
  const canCreate = !squad.archived_at;
  const create = () => setCreating({ assignee_type: 'squad', assignee_id: squad.id });

  return (
    <section aria-label={t('work.title')} className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <h2 className="min-w-0 flex-1 text-sm font-medium text-[var(--text-primary)]">{t('work.title')}</h2>
        {issues.length > 0 && (
          <Button size="xs" variant="secondary" tone="quiet" compact onClick={() => setExpanded((v) => !v)}>
            {expanded ? t('work.collapse') : t('work.viewAll')}
          </Button>
        )}
      </div>
      {expanded ? (
        <div className="h-[560px] overflow-hidden rounded-lg border border-[var(--settings-theme-card-border)]">
          <IssuesView
            spaceId={spaceId}
            fixed={fixed}
            listOnly
            storageKey={`team.issues.view.${spaceId}.squad`}
            onCreate={(defaults) => setCreating({ ...(defaults as Partial<IssueDraft>), assignee_type: 'squad', assignee_id: squad.id })}
            empty={<EmptyState icon={ListTodo} title={t('work.empty')} />}
          />
        </div>
      ) : query.isPending ? (
        <SkeletonRows rows={3} />
      ) : issues.length === 0 ? (
        <div className="flex flex-wrap items-center gap-3 rounded-lg border border-dashed border-[var(--settings-theme-card-border)] px-4 py-3">
          <p className="min-w-0 flex-1 text-13 text-[var(--text-secondary)]">{t('work.empty')}</p>
          {canCreate && (
            <Button size="sm" variant="secondary" compact onClick={create}>
              <Plus size={14} />
              {t('work.create')}
            </Button>
          )}
        </div>
      ) : (
        <ul className="flex flex-col">
          {issues.slice(0, SQUAD_RECENT_WORK).map((issue) => {
            const updated = Date.parse(issue.updated_at);
            return (
              <li key={issue.id}>
                <button type="button" onClick={() => navigate(teamPath(spaceId, `issues/${issue.id}`))}
                  className={cn('flex w-full min-w-0 items-center gap-2.5 rounded-md px-2 py-2 text-left text-13',
                    'hover:bg-[var(--surface-hover)]')}>
                  <StatusIcon status={catalog.status(issue.status)} category={issue.status_category} />
                  <span className="shrink-0 text-12 text-[var(--text-tertiary)]">{issue.identifier}</span>
                  <span className="min-w-0 flex-1 truncate text-[var(--text-primary)]">{issue.title}</span>
                  {!Number.isNaN(updated) && (
                    <span className="shrink-0 text-12 text-[var(--text-tertiary)]">{formatRelative(updated, Date.now(), common)}</span>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <CreateIssueDialog
        spaceId={spaceId}
        open={creating !== null}
        onOpenChange={(o) => !o && setCreating(null)}
        defaults={creating ?? undefined}
        onCreated={onCreated}
      />
    </section>
  );
}
