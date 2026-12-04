/**
 * 「合并请求」区：员工提的合并请求，显示状态（评估审查中 / 已合并 / 审查没过的理由……）和 GitLab 链接；
 * 下面懒加载各项目的合并保护是否生效（员工能不能绕开平台自己合，取决于 GitLab 上主分支的保护）。
 */
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';

import { teamQueryClient } from '../query/client';
import { goalMergeProtectionOptions } from '../query/pageQueries';
import type { GoalMergeRequest } from './model';

export function MergeProtectionLines({ goalId, spaceId }: { goalId: string; spaceId: string }) {
  const { t } = useTranslation('teamGoals');
  const query = useQuery(goalMergeProtectionOptions(spaceId, goalId, true), teamQueryClient);
  if (query.isLoading) return <p className="mt-1.5 text-xs text-[var(--text-tertiary)]">{t('protection.loading')}</p>;
  if (query.isError) return <p className="mt-1.5 text-xs text-[var(--text-tertiary)]">{t('protection.failed')}</p>;
  return (
    <ul className="mt-1.5 space-y-0.5" aria-label={t('protection.title')}>
      {(query.data ?? []).map((p) => {
        const ok = p.state === 'protected';
        return (
          <li key={p.project_id} className={ok ? 'text-xs text-[var(--text-secondary)]' : 'text-xs text-[var(--error-fg)]'} data-protection-state={p.state}>
            {t('protection.title')} · {p.project_name} · {ok ? t('protection.protected') : t('protection.notEffective', { reason: p.detail || t(`protection.${p.state}`) })}
          </li>
        );
      })}
    </ul>
  );
}

export function MergeRequestItem({ mr }: { mr: GoalMergeRequest }) {
  const { t } = useTranslation('teamGoals');
  return (
    <li className="px-3 py-2" data-mr-id={mr.id} data-mr-state={mr.state}>
      <div className="flex flex-wrap items-center gap-x-2 text-sm">
        <span className="font-medium">{mr.title}</span>
        <span className="text-xs text-[var(--text-secondary)]">{t(`merge.state.${mr.state}`)}</span>
        {mr.mr_url && (
          <a href={mr.mr_url} target="_blank" rel="noreferrer" className="text-xs text-[var(--accent-cta-bg)] hover:underline">
            {t('merge.openGitlab')}
          </a>
        )}
      </div>
      <div className="mt-0.5 text-xs text-[var(--text-secondary)]">
        {[mr.project_name, `${mr.source_branch} → ${mr.target_branch}`, mr.issue_identifier, mr.employee_name].filter(Boolean).join(' · ')}
      </div>
      {mr.state === 'rejected' && mr.reason && (
        <p className="mt-1 whitespace-pre-wrap break-words text-xs text-[var(--text-secondary)]">{t('merge.rejectedReason', { reason: mr.reason })}</p>
      )}
      {mr.state === 'failed' && mr.error && <p className="mt-1 whitespace-pre-wrap break-words text-xs text-[var(--error-fg)]">{mr.error}</p>}
    </li>
  );
}

export function MergeRequests({ items }: { items: GoalMergeRequest[] }) {
  const { t } = useTranslation('teamGoals');
  return (
    <ul className="divide-y divide-[var(--border-default)] overflow-hidden rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)]" aria-label={t('merge.title')}>
      {items.map((mr) => (
        <MergeRequestItem key={mr.id} mr={mr} />
      ))}
    </ul>
  );
}
