// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => vi.fn());

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => (o ? `${k}|${Object.values(o).join('|')}` : k),
    i18n: { language: 'en' },
  }),
}));
vi.mock('react-router-dom', async (orig) => ({ ...(await orig<typeof import('react-router-dom')>()), useNavigate: () => nav }));
vi.mock('../../api', async (orig) => ({ ...(await orig<typeof import('../../api')>()), teamApi: {} }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../catalog', async (orig) => ({
  ...(await orig<typeof import('../catalog')>()),
  useIssueCatalog: () => ({
    actorAvatar: () => undefined,
    members: [],
    employees: [],
    squads: [],
    status: () => undefined,
    actorName: (t: string, id: string) => (t === 'member' && id === 'u2' ? 'Bob' : ''),
  }),
}));

import { BlockedOnLine, UnblockDialog } from '../detail/BlockedOn';
import type { TeamIssue } from '../types';
import { isBlocked, promptsUnblock, unblockPayload, unblockText } from '../unblock';

const t = (k: string, o?: Record<string, unknown>) => (o ? `${k}|${Object.values(o).join('|')}` : k);
const issue = (over: Partial<TeamIssue> = {}) =>
  ({ id: 'i1', space_id: 's1', identifier: 'ACM-1', title: 'T', status: 'blocked', revision: 1, ...over }) as TeamIssue;

afterEach(() => {
  cleanup();
  nav.mockReset();
});

describe('unblock helpers', () => {
  it('only the built-in blocked status prompts, and only when entering it', () => {
    expect(isBlocked('blocked')).toBe(true);
    expect(isBlocked('in_progress')).toBe(false);
    expect(promptsUnblock('todo', 'blocked')).toBe(true);
    expect(promptsUnblock('blocked', 'blocked')).toBe(false);
    expect(promptsUnblock('todo', undefined)).toBe(false);
  });

  it('describes who / what or the waited issue', () => {
    expect(unblockText(t, null)).toBe('');
    expect(unblockText(t, { owner_type: 'member', owner_id: 'u2', owner_name: 'Bob', ask: '给密码' })).toBe('blocked.onOwner|Bob|给密码');
    expect(unblockText(t, { issues: [{ issue_id: 'i9', identifier: 'ACM-9', title: 'API', status: 'todo' }] })).toBe('blocked.onIssue|ACM-9');
  });

  it('builds the PATCH payload only when both who and what are filled', () => {
    expect(unblockPayload({ type: 'member', id: 'u2' }, '  给密码 ')).toEqual({ owner_type: 'member', owner_id: 'u2', ask: '给密码' });
    expect(unblockPayload({ type: 'employee', id: 'e1' }, '')).toBeNull();
    expect(unblockPayload({ type: null, id: null }, 'x')).toBeNull();
    expect(unblockPayload({ type: 'squad', id: 'q1' }, 'x')).toBeNull();
  });
});

describe('BlockedOnLine', () => {
  it('shows who and what under the title', () => {
    render(
      <MemoryRouter>
        <BlockedOnLine issue={issue({ unblock: { owner_type: 'member', owner_id: 'u2', owner_name: 'Bob', ask: '给密码' } })} />
      </MemoryRouter>,
    );
    expect(screen.getByText('blocked.onOwner|Bob|给密码')).toBeTruthy();
  });

  it('links to the waited issue', () => {
    render(
      <MemoryRouter>
        <BlockedOnLine issue={issue({ unblock: { issues: [{ issue_id: 'i9', identifier: 'ACM-9', title: 'API', status: 'todo' }] } })} />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole('button'));
    expect(nav).toHaveBeenCalledWith(expect.stringContaining('issues/i9'));
  });

  it('shows the waited issue title after its number', () => {
    render(
      <MemoryRouter>
        <BlockedOnLine issue={issue({ unblock: { issues: [{ issue_id: 'i9', identifier: 'ACM-9', title: 'API', status: 'todo' }] } })} />
      </MemoryRouter>,
    );
    expect(screen.getByRole('button').textContent).toContain('API');
  });

  it('is hidden when not blocked or not specified', () => {
    const { container } = render(
      <MemoryRouter>
        <BlockedOnLine issue={issue({ status: 'todo', unblock: { issues: [{ issue_id: 'i9', identifier: 'ACM-9', title: 'API', status: 'todo' }] } })} />
        <BlockedOnLine issue={issue({ unblock: null })} />
      </MemoryRouter>,
    );
    expect(container.querySelector('[data-blocked-on]')).toBeNull();
  });
});

describe('UnblockDialog', () => {
  it('confirms the filled who / what, skip sends null', () => {
    const onConfirm = vi.fn();
    const u = issue({ unblock: { owner_type: 'member', owner_id: 'u2', owner_name: 'Bob', ask: '给密码' } });
    render(<UnblockDialog issue={u} open onOpenChange={() => {}} onConfirm={onConfirm} />);
    fireEvent.change(screen.getByLabelText('blocked.ask'), { target: { value: '给预发环境的密码' } });
    fireEvent.click(screen.getByText('blocked.confirm'));
    expect(onConfirm).toHaveBeenCalledWith({ owner_type: 'member', owner_id: 'u2', ask: '给预发环境的密码' });
    fireEvent.click(screen.getByText('blocked.clear'));
    expect(onConfirm).toHaveBeenLastCalledWith(null);
  });

  it('cannot confirm until both are filled', () => {
    render(<UnblockDialog issue={issue({ status: 'todo' })} open onOpenChange={() => {}} onConfirm={() => {}} />);
    expect((screen.getByText('blocked.confirm').closest('button') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('blocked.ask'), { target: { value: 'x' } });
    expect(screen.getByText('blocked.partial')).toBeTruthy();
    expect(screen.getByText('blocked.skip')).toBeTruthy();
  });
});
