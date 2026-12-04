/**
 * 任务侧栏「SVN 提交」区（ADR-0039，Multica 没有）：SVN 项目上各次运行提交的版本（版本号、谁、提交说明第一行），
 * 以及每名员工最近一次运行后工作副本里还没提交的文件数（只在它自己那份里，别人看不到）。
 * 数据取自任务的运行列表（`issueDetailKeys.runs`，运行事件由实时层失效重取），不是 SVN 项目的任务整块不显示。
 */
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useIssueCatalog } from '../issues/catalog';
import { SidebarSectionHeader } from '../issues/detail/SidebarSectionHeader';
import type { SvnRevision, TeamRun } from '../issues/types';
import { teamQueryClient } from '../query/client';
import { issueRunsOptions } from '../query/issueDetail';

export interface SvnCommit extends SvnRevision {
  url: string;
  employeeId: string;
}

/** 各次运行的提交按地址 + 版本号去重，新的在前；每名员工取最近一次运行留下的未提交文件 */
export function svnSummary(runs: TeamRun[]): { commits: SvnCommit[]; uncommitted: { employeeId: string; files: string[] }[] } {
  const commits = new Map<string, SvnCommit>();
  const latest = new Map<string, { at: string; files: string[] }>();
  for (const run of runs) {
    const svn = run.svn;
    if (!svn || svn.error !== undefined) continue;
    for (const r of svn.revisions) commits.set(`${svn.url}@${r.revision}`, { ...r, url: svn.url, employeeId: run.employee_id });
    const at = run.completed_at ?? run.created_at ?? '';
    const prev = latest.get(run.employee_id);
    if (!prev || at > prev.at) latest.set(run.employee_id, { at, files: svn.uncommitted });
  }
  return {
    commits: [...commits.values()].sort((a, b) => b.revision - a.revision),
    uncommitted: [...latest].filter(([, v]) => v.files.length > 0).map(([employeeId, v]) => ({ employeeId, files: v.files })),
  };
}

export function SvnCommitsSection({ issueId }: { issueId: string }) {
  const { t } = useTranslation('teamVcs');
  const catalog = useIssueCatalog();
  const { data: runs = [] } = useQuery(issueRunsOptions(issueId), teamQueryClient);
  const [open, setOpen] = useState(true);
  if (!runs.some((r) => r.svn)) return null;
  const { commits, uncommitted } = svnSummary(runs);
  return (
    <section aria-label={t('svn.title')} data-testid="svn-commits">
      <SidebarSectionHeader
        title={t('svn.title')}
        count={commits.length > 0 ? commits.length : undefined}
        open={open}
        onToggle={() => setOpen((v) => !v)}
      />
      {open && (
        <div className="flex flex-col gap-1 pl-2">
          {commits.length === 0 && uncommitted.length === 0 && <p className="text-xs text-[var(--text-secondary)]">{t('svn.empty')}</p>}
          {commits.length > 0 && (
            <ul className="flex flex-col gap-0.5">
              {commits.map((c) => (
                <li key={`${c.url}@${c.revision}`} className="flex min-w-0 items-baseline gap-1.5 text-xs" title={c.message}>
                  <span className="shrink-0 font-mono text-[var(--text-primary)]">r{c.revision}</span>
                  <span className="min-w-0 flex-1 truncate text-[var(--text-secondary)]">{c.message.split('\n')[0]}</span>
                  <span className="shrink-0 text-[var(--text-tertiary)]">{catalog.actorName('employee', c.employeeId) || c.author}</span>
                </li>
              ))}
            </ul>
          )}
          {uncommitted.map((u) => (
            <p key={u.employeeId} className="text-xs text-[var(--warning-fg)]" title={u.files.join('\n')} data-svn="uncommitted">
              {t('svn.uncommitted', { name: catalog.actorName('employee', u.employeeId), count: u.files.length })}
            </p>
          ))}
        </div>
      )}
    </section>
  );
}
