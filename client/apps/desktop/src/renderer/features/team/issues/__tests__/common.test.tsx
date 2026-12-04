// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string, o?: Record<string, unknown>) => (o?.name ? `${k}:${o.name}` : k) }),
}));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { post: vi.fn() } }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('../catalog', async (orig) => {
  const real = (await orig()) as Record<string, unknown>;
  return {
    ...real,
    useIssueCatalog: () => ({
      spaceId: 's1',
      statuses: [],
      labels: [],
      properties: [],
      members: [{ user_id: 'u1', role: 'owner', username: 'alice', display_name: 'Alice' }],
      employees: [
        { id: 'e1', name: 'Eve', avatar: '', owner_id: 'u1', archived_at: null, can_invoke: true },
        { id: 'e2', name: 'Private Bot', avatar: '', owner_id: 'u2', archived_at: null, can_invoke: false },
      ],
      squads: [
        { id: 'sq1', name: 'Core', leader_id: 'e1' },
        { id: 'sq2', name: 'Locked', leader_id: 'e2' },
      ],
      projects: [],
      frequency: new Map([['employee:e2', 3], ['squad:sq2', 1]]),
      loaded: true,
      me: { user_id: 'u1' },
      refresh: () => {},
      status: () => undefined,
      actorName: (t: string, id: string) => (({ 'employee:e1': 'Eve', 'member:u1': 'Alice' }) as Record<string, string>)[`${t}:${id}`] ?? '',
      actorAvatar: () => undefined,
      squadMemberPreview: (id: string) => id === 'sq1' ? [
        { member_type: 'employee', member_id: 'e1', name: 'Eve' },
        { member_type: 'member', member_id: 'u1', name: 'Alice' },
      ] : undefined,
    }),
  };
});

import { AssigneePicker } from '../pickers';
import { needsRunConfirm } from '../runConfirm';
import { issueQuery } from '../useIssues';

afterEach(cleanup);

describe('needsRunConfirm', () => {
  const cat = (k: string) => (({ done: 'done', cancelled: 'closed', backlog: 'unstarted', todo: 'unstarted' }) as const)[k as 'done'];
  const base = { status: 'todo', assignee_type: null, assignee_id: null };

  it('asks when assigning to an employee or squad outside backlog', () => {
    expect(needsRunConfirm(base, { ...base, assignee_type: 'employee', assignee_id: 'e1' }, cat)).toBe(true);
    expect(needsRunConfirm(base, { ...base, assignee_type: 'squad', assignee_id: 's1' }, cat)).toBe(true);
    expect(needsRunConfirm(null, { status: 'done', assignee_type: 'employee', assignee_id: 'e1' }, cat)).toBe(true);
  });

  it('does not ask for members, backlog, or unchanged assignee', () => {
    expect(needsRunConfirm(base, { ...base, assignee_type: 'member', assignee_id: 'u1' }, cat)).toBe(false);
    expect(needsRunConfirm(base, { status: 'backlog', assignee_type: 'employee', assignee_id: 'e1' }, cat)).toBe(false);
    const assigned = { status: 'todo', assignee_type: 'employee', assignee_id: 'e1' };
    expect(needsRunConfirm(assigned, { ...assigned, status: 'in_progress' }, cat)).toBe(false);
  });

  it('asks when leaving backlog to a non-terminal status with an agent assignee', () => {
    const parked = { status: 'backlog', assignee_type: 'employee', assignee_id: 'e1' };
    expect(needsRunConfirm(parked, { ...parked, status: 'todo' }, cat)).toBe(true);
    expect(needsRunConfirm(parked, { ...parked, status: 'done' }, cat)).toBe(false);
    expect(needsRunConfirm(parked, { ...parked, status: 'cancelled' }, cat)).toBe(false);
  });
});

describe('issueQuery', () => {
  it('joins lists and skips empties', () => {
    expect(issueQuery({ status: ['todo', 'done'], assignee: ['none'], q: '  ', sort: 'priority' }, 'created')).toBe(
      '?scope=created&status=todo%2Cdone&assignee=none&sort=priority&limit=500',
    );
    expect(issueQuery({ project_status: ['planned', 'paused'] })).toContain('project_status=planned%2Cpaused');
  });
});

describe('AssigneePicker', () => {
  it('lists members, employees and squads and disables what the viewer cannot invoke', () => {
    const onChange = vi.fn();
    render(<AssigneePicker type={null} id={null} onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: 'field.assignee' }));
    const blocked = screen.getByRole('option', { name: /Private Bot/ });
    expect(blocked).toHaveProperty('disabled', true);
    // 小队按 leader 的调用权限
    expect(screen.getByRole('option', { name: /Locked/ })).toHaveProperty('disabled', true);
    const core = screen.getByRole('option', { name: /Core/ });
    expect(core).toHaveProperty('disabled', false);
    expect(core.querySelectorAll('[data-avatar-collage] [data-avatar]')).toHaveLength(2);
    fireEvent.click(screen.getByRole('option', { name: /Eve/ }));
    expect(onChange).toHaveBeenCalledWith('employee', 'e1');
  });

  it('ranks only selectable actors from this member and space by manual picks', () => {
    localStorage.setItem('team.assigneePicks:u1:s1', JSON.stringify([
      ...Array(2).fill('employee:e1'), ...Array(4).fill('squad:sq1'), ...Array(80).fill('employee:e2'),
    ]));
    localStorage.setItem('team.assigneePicks:u2:s1', JSON.stringify(Array(100).fill('member:u1')));
    try {
      render(<AssigneePicker type={null} id={null} onChange={vi.fn()} />);
      fireEvent.click(screen.getByRole('button', { name: 'field.assignee' }));
      const names = screen.getAllByRole('option').map((o) => o.textContent);
      expect(names[0]).toBe('assignee.none');
      expect(names[1]).toContain('Core');
      expect(names[2]).toContain('Eve');
      expect(screen.getByRole('option', { name: /Private Bot/ })).toHaveProperty('disabled', true);
      expect(names.findIndex((n) => n?.includes('Alice'))).toBeGreaterThan(2);
    } finally {
      localStorage.removeItem('team.assigneePicks:u1:s1');
      localStorage.removeItem('team.assigneePicks:u2:s1');
    }
  });
});
