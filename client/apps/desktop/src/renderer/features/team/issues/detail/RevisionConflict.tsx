/**
 * 标题 / 描述的并发修改（照 Multica RevisionConflictCompare + title_base）：
 * - saveTextField：只有这一字段在你开始改之后被别人改过才算冲突；服务端只因别的字段变了报 revision 冲突时，
 *   取最新的任务、带新 revision 重发，不打扰人
 * - RevisionConflictCompare：冲突时左右两栏逐行对比「服务端最新版本 / 你的本地版本」，各栏下面一个按钮二选一
 */
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';

import { decodeTeamError, teamApi } from '../../api';
import { lineDiff } from '../../employees/revisions';
import type { TeamIssue } from '../types';

export type TextField = 'title' | 'description';

/**
 * 把 `field` 存成 `value`。`base` 是你开始改时这一字段在服务端的值；`issue` 是手上最新的任务。
 * 返回服务端最新的任务；`conflict` 为真表示别人在这期间改过这一字段，没有保存，交给对比视图。
 */
export async function saveTextField(
  issue: TeamIssue,
  field: TextField,
  value: string,
  base: string,
): Promise<{ issue: TeamIssue; conflict: boolean }> {
  let cur = issue;
  for (let attempt = 0; ; attempt++) {
    const server = cur[field] ?? '';
    if (server === value) return { issue: cur, conflict: false };
    if (server !== base) return { issue: cur, conflict: true };
    try {
      const saved = await teamApi.patch<TeamIssue>(`/team/v1/issues/${cur.id}`, { [field]: value, expected_revision: cur.revision });
      return { issue: saved, conflict: false };
    } catch (e) {
      if (attempt >= 2 || decodeTeamError(e).code !== 'team_issue_revision_conflict') throw e;
      cur = await teamApi.get<TeamIssue>(`/team/v1/issues/${cur.id}`);
    }
  }
}

interface Cell {
  text: string;
  changed: boolean;
}

/** 对比表的行：相同的行两边并排；一段改动里删掉的行放左边、加上的行放右边，逐行对齐，短的一边留空 */
export function revisionConflictRows(server: string, local: string): { server?: Cell; local?: Cell }[] {
  const rows: { server?: Cell; local?: Cell }[] = [];
  let removed: string[] = [];
  let added: string[] = [];
  const flush = () => {
    for (let i = 0; i < Math.max(removed.length, added.length); i++) {
      rows.push({
        server: removed[i] === undefined ? undefined : { text: removed[i], changed: true },
        local: added[i] === undefined ? undefined : { text: added[i], changed: true },
      });
    }
    removed = [];
    added = [];
  };
  for (const line of lineDiff(server, local)) {
    if (line.kind === 'del') removed.push(line.text);
    else if (line.kind === 'add') added.push(line.text);
    else {
      flush();
      rows.push({ server: { text: line.text, changed: false }, local: { text: line.text, changed: false } });
    }
  }
  flush();
  return rows;
}

function DiffCell({ side, cell }: { side: 'server' | 'local'; cell?: Cell }) {
  const changed = cell?.changed === true;
  return (
    <div
      data-diff-kind={changed ? (side === 'server' ? 'remove' : 'add') : 'context'}
      className={cn(
        'grid min-w-0 grid-cols-[1.25rem_minmax(0,1fr)] px-2 py-1 font-mono text-xs leading-relaxed',
        !cell && 'bg-[var(--surface-chip)]',
        changed && side === 'server' && 'bg-[var(--error-bg)] text-[var(--error-fg)]',
        changed && side === 'local' && 'bg-[var(--diff-add-bg)] text-[var(--diff-add-fg)]',
      )}
    >
      <span className="select-none text-center opacity-70">{changed ? (side === 'server' ? '−' : '+') : ''}</span>
      <span className="min-w-0 whitespace-pre-wrap break-words">{cell ? cell.text || ' ' : ''}</span>
    </div>
  );
}

export function RevisionConflictCompare({
  field,
  serverValue,
  localValue,
  onUseServer,
  onKeepLocal,
  className,
}: {
  field: TextField;
  serverValue: string;
  localValue: string;
  onUseServer: () => void;
  onKeepLocal: () => void;
  className?: string;
}) {
  const { t } = useTranslation('teamIssues');
  const rows = revisionConflictRows(serverValue, localValue);
  const button = (label: string, onClick: () => void): ReactNode => (
    <button
      type="button"
      className="h-7 rounded-md border border-[var(--border-default)] px-2 text-xs hover:bg-[var(--surface-hover)]"
      onClick={onClick}
    >
      {label}
    </button>
  );
  return (
    <div
      role="alert"
      data-revision-conflict={field}
      className={cn('rounded-md border border-[var(--warning-fg)] bg-[var(--warning-bg-soft)] p-3 text-xs', className)}
    >
      <div className="font-medium">{t(field === 'title' ? 'revision.compareTitle' : 'revision.compareDescription')}</div>
      <div className="mt-2 overflow-hidden rounded-md border border-[var(--border-default)] bg-[var(--surface-elevated)]">
        <div className="grid grid-cols-2 border-b border-[var(--border-default)] font-medium text-[var(--text-secondary)]">
          <div className="min-w-0 px-3 py-1.5">{t('revision.serverVersion')}</div>
          <div className="min-w-0 border-l border-[var(--border-default)] px-3 py-1.5">{t('revision.localVersion')}</div>
        </div>
        <div className="max-h-80 overflow-y-auto overscroll-contain">
          {rows.map((row, i) => (
            <div key={i} className="grid grid-cols-2 border-b border-[var(--border-default)] last:border-b-0">
              <DiffCell side="server" cell={row.server} />
              <div className="min-w-0 border-l border-[var(--border-default)]">
                <DiffCell side="local" cell={row.local} />
              </div>
            </div>
          ))}
        </div>
        {/* 每个按钮在自己那一栏下面（照 Multica #7624：共用一行时「保留我的版本」像在服务端那栏下面） */}
        <div className="grid grid-cols-2 border-t border-[var(--border-default)]">
          <div className="min-w-0 px-3 py-2">{button(t('revision.useServer'), onUseServer)}</div>
          <div className="min-w-0 border-l border-[var(--border-default)] px-3 py-2">{button(t('revision.keepLocal'), onKeepLocal)}</div>
        </div>
      </div>
    </div>
  );
}
