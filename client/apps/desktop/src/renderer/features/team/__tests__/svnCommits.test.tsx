// @vitest-environment jsdom
// SVN 项目（ADR-0039）：运行详情里这次的提交和未提交文件；任务侧栏汇总各次运行的提交、每名员工最近一次留下的未提交文件
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => (o ? `${k}:${JSON.stringify(o)}` : k),
    i18n: { language: 'zh-CN' },
  }),
}));

import { RunSvn } from '../issues/detail/ExecutionLog';
import type { TeamRun } from '../issues/types';
import { svnSummary } from '../vcs/SvnCommitsSection';

afterEach(cleanup);

const rev = (revision: number, message = `S-1 change ${revision}`) => ({ revision, author: 'a', date: '', message });
const run = (extra: Partial<TeamRun>) =>
  ({ id: 'r', employee_id: 'e1', created_at: '2026-11-09T00:00:00Z', completed_at: null, ...extra }) as TeamRun;

describe('RunSvn', () => {
  it('shows committed revisions, uncommitted files as a warning, a collect failure, and nothing for other projects', () => {
    const { rerender } = render(<RunSvn run={run({ svn: { url: 'u', path: '/p', revisions: [rev(41), rev(43)], uncommitted: [] } })} />);
    expect(screen.getByTestId('run-svn').textContent).toBe('svn.committed:{"revisions":"r41, r43"}');
    const files = ['a.v', 'b.v', 'c.v', 'd.v', 'e.v', 'f.v'];
    rerender(<RunSvn run={run({ svn: { url: 'u', path: '/p', revisions: [], uncommitted: files } })} />);
    expect(screen.getByTestId('run-svn').textContent).toContain('svn.none');
    expect(screen.getByTestId('run-svn').querySelector('[data-svn="uncommitted"]')?.textContent).toBe(
      'svn.uncommitted:{"count":6,"files":"a.v、b.v、c.v、d.v、e.v …"}',
    );
    rerender(<RunSvn run={run({ svn: { url: 'u', error: 'svn: E170013' } })} />);
    expect(screen.getByTestId('run-svn').getAttribute('data-svn')).toBe('failed');
    rerender(<RunSvn run={run({ svn: null })} />);
    expect(screen.queryByTestId('run-svn')).toBeNull();
  });
});

describe('svnSummary', () => {
  it('dedupes revisions newest first and keeps each employee’s latest uncommitted files', () => {
    const got = svnSummary([
      run({ id: 'r1', employee_id: 'e1', completed_at: '2026-11-09T01:00:00Z', svn: { url: 'u', path: '/a', revisions: [rev(41)], uncommitted: ['x.v'] } }),
      run({ id: 'r2', employee_id: 'e1', completed_at: '2026-11-09T02:00:00Z', svn: { url: 'u', path: '/a', revisions: [rev(41), rev(45)], uncommitted: [] } }),
      run({ id: 'r3', employee_id: 'e2', completed_at: '2026-11-09T03:00:00Z', svn: { url: 'u', path: '/b', revisions: [rev(44)], uncommitted: ['tb.sv'] } }),
      run({ id: 'r4', employee_id: 'e2', svn: { url: 'u', error: 'boom' } }),
      run({ id: 'r5', employee_id: 'e3', svn: null }),
    ]);
    expect(got.commits.map((c) => [c.revision, c.employeeId])).toEqual([[45, 'e1'], [44, 'e2'], [41, 'e1']]);
    expect(got.uncommitted).toEqual([{ employeeId: 'e2', files: ['tb.sv'] }]);
  });
});
