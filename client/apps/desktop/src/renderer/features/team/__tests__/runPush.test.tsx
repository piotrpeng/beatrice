// @vitest-environment jsdom
// 运行详情里分支推送的结果：推上去写分支和提交，没推上去用警示色写原因，没推（非 Git / 没新提交）不显示
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => (o ? `${k}:${JSON.stringify(o)}` : k),
    i18n: { language: 'zh-CN' },
  }),
}));

import { RunPush, RunSync } from '../issues/detail/ExecutionLog';
import type { TeamRun } from '../issues/types';

afterEach(cleanup);

const run = (extra: Partial<TeamRun>) => ({ id: 'r', branch_name: 'agent/e7/s-1', ...extra }) as TeamRun;

describe('RunPush', () => {
  it('shows the pushed branch, a failed push with its reason, and nothing when not pushed', () => {
    const { rerender } = render(<RunPush run={run({ push: { ok: true, sha: 'abcdef1234567' } })} />);
    expect(screen.getByTestId('run-push').textContent).toBe('push.ok:{"branch":"agent/e7/s-1","sha":"abcdef12"}');
    rerender(<RunPush run={run({ push: { ok: false, error: 'remote: denied' } })} />);
    const failed = screen.getByTestId('run-push');
    expect(failed.getAttribute('data-push')).toBe('failed');
    expect(failed.textContent).toContain('remote: denied');
    expect(failed.textContent).toMatch(/^push\.failed:/);
    // 认证不过：说清是 GitLab 拒了员工的凭证，指去 GITLAB_TOKEN
    rerender(<RunPush run={run({ push: { ok: false, error: 'remote: denied', reason: 'auth' } })} />);
    expect(screen.getByTestId('run-push').textContent).toMatch(/^push\.failedAuth:.*remote: denied/);
    rerender(<RunPush run={run({ push: null })} />);
    expect(screen.queryByTestId('run-push')).toBeNull();
  });
});

describe('RunSync', () => {
  it('says how many files reached the shared folder, merges, copies saved for conflicts and what was not synced', () => {
    const { rerender } = render(<RunSync run={run({ sync: {
      ok: true, applied: 2, merged: 1, copies: [{ path: 'a.md', copy: 'a（Eve 的版本）.md' }],
      skipped: [{ path: 'big.bin', reason: 'too_large' }, { path: 'x', reason: 'error' }],
    } })} />);
    const box = screen.getByTestId('run-sync');
    expect(box.getAttribute('data-sync')).toBe('ok');
    expect(box.textContent).toContain('sync.ok:{"count":3}');
    expect(box.textContent).toContain('sync.merged:{"count":1}');
    expect(box.textContent).toContain('sync.copy:{"path":"a.md","copy":"a（Eve 的版本）.md"}');
    expect(box.textContent).toContain('big.bin');
    expect(box.textContent).not.toContain('"x');
    rerender(<RunSync run={run({ sync: { ok: false, applied: 0, merged: 0, copies: [], skipped: [], error: 'cp down' } })} />);
    expect(screen.getByTestId('run-sync').textContent).toContain('cp down');
    rerender(<RunSync run={run({ sync: null })} />);
    expect(screen.queryByTestId('run-sync')).toBeNull();
  });
});
