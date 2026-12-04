// @vitest-environment jsdom
/** Kwork 5 小时额度用完和供应商余额不足分开提示；用完的是叫它干活的人的额度时写清是谁的。 */
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn() }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => (o ? `${k}|${Object.values(o).join('|')}` : k),
    i18n: { language: 'en' },
  }),
}));
vi.mock('../api', async (orig) => ({ ...(await orig<typeof import('../api')>()), teamApi: api }));
vi.mock('../useTeamMe', () => ({ useTeamMe: () => ({ id: 'u_me' }) }));

import { teamQueryClient } from '../query/client';
import { formatResetsAt, parseQuotaPayer, parseQuotaResetsAt } from '../employees/quotaError';
import { RunFailureNotice } from '../issues/detail/RunFailureNotice';

const ISO = '2026-10-26T15:00:00+08:00';
const WINDOW_RAW = `本档 token 额度已用完（1,000 / 1,000），15:00 重置 [quota.window_exhausted resets_at=${ISO}]`;
const PROVIDER_RAW = 'Failed to authenticate. API Error: 403 Insufficient account balance';
const EMP = { id: 'e1', name: 'Eve' };

beforeEach(() => {
  api.get.mockReset();
  teamQueryClient.clear();
});
afterEach(cleanup);

describe('run failure notice', () => {
  it('Kwork 5-hour quota: says when it resets and never suggests switching models or topping up', () => {
    const time = formatResetsAt(parseQuotaResetsAt(WINDOW_RAW), 'en');
    expect(time).toBeTruthy();
    render(
      <MemoryRouter>
        <RunFailureNotice reason="quota.window_exhausted" raw={WINDOW_RAW} employee={EMP} canManage onRetry={() => {}} />
      </MemoryRouter>,
    );
    const card = screen.getByRole('alert');
    expect(card.textContent).toContain(`failure.quota.window_exhausted|${time}`);
    expect(card.textContent).toContain('failureHint.quota.window_exhausted');
    expect(card.textContent).not.toContain('provider_quota_limit');
    expect(card.textContent).not.toContain('fix.openSettings');
    expect(card.getAttribute('data-failure-fix')).toBe('retry');
  });

  it('Kwork 5-hour quota without a reset time says it resets soon', () => {
    render(
      <MemoryRouter>
        <RunFailureNotice reason="quota.window_exhausted" raw="used up [quota.window_exhausted]" employee={EMP} canManage />
      </MemoryRouter>,
    );
    expect(screen.getByRole('alert').textContent).toContain('failure.quota.window_exhausted_soon');
  });

  it('the requester\'s quota: says whose quota ran out — yours or the requester\'s', () => {
    const tail = (payer: string) => `marcus 的本档 token 额度已用完 [quota.window_exhausted resets_at=${ISO} payer=${payer}]`;
    expect(parseQuotaPayer(tail('u_me'))).toBe('u_me');
    expect(parseQuotaResetsAt(tail('u_me'))).toBe(ISO);
    expect(parseQuotaPayer(WINDOW_RAW)).toBeNull();
    const time = formatResetsAt(ISO, 'en');
    for (const [payer, key] of [['u_me', 'payer_self_exhausted'], ['u_other', 'payer_exhausted']]) {
      render(
        <MemoryRouter>
          <RunFailureNotice reason="quota.window_exhausted" raw={tail(payer)} employee={EMP} canManage />
        </MemoryRouter>,
      );
      expect(screen.getByRole('alert').textContent).toContain(`failure.quota.${key}|${time}`);
      cleanup();
    }
  });

  it('provider balance keeps the switch-model / top-up advice', () => {
    render(
      <MemoryRouter>
        <RunFailureNotice reason="agent_error.provider_quota_limit" raw={PROVIDER_RAW} employee={EMP} canManage />
      </MemoryRouter>,
    );
    const card = screen.getByRole('alert');
    expect(card.textContent).toContain('failure.agent_error.provider_quota_limit');
    expect(card.textContent).toContain('failureHint.agent_error.provider_quota_limit');
    expect(card.getAttribute('data-failure-fix')).toBe('settings');
  });

});
