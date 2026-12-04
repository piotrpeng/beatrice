// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { simulateMenuExitAnimation } from '@/components/ui/__tests__/menuExitAnimation';

const { post, get, toastSuccess, toastWarning, navigate } = vi.hoisted(() => ({
  post: vi.fn(), get: vi.fn(), toastSuccess: vi.fn(), toastWarning: vi.fn(), navigate: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { post, get, patch: vi.fn() } }));
vi.mock('@/lib/toast', () => ({ toast: { success: toastSuccess, warning: toastWarning, error: vi.fn() } }));
vi.mock('react-router-dom', async (orig) => ({ ...((await orig()) as object), useNavigate: () => navigate }));

vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: () => null }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useOptionalConfirmDialog: () => ({ confirmThree: vi.fn() }) }));
vi.mock('../../useTeamMe', () => ({ useTeamMe: () => ({ id: 'u1', username: 'alice', display_name: 'Alice' }) }));
vi.mock('../../workflows/useIssueStatuses', () => ({
  useIssueStatuses: () => ({ loaded: false, statuses: [], workflow: null, handlerLabel: () => '', handlerLabelFor: () => '' }),
}));
vi.mock('../catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({
    spaceId: 's1',
    statuses: [],
    labels: [{ id: 'l1', name: 'bug', color: '#f00' }],
    properties: [],
    members: [],
    employees: [
      { id: 'e0', name: 'Locked', avatar: '', owner_id: 'u2', archived_at: null, can_invoke: false },
      { id: 'e1', name: 'Eve', avatar: '', owner_id: 'u1', archived_at: null, can_invoke: true },
    ],
    squads: [],
    projects: [],
    loaded: true,
    refresh: () => {},
    status: () => undefined,
    actorName: (_t: string, id: string) => ({ e0: 'Locked', e1: 'Eve' })[id] ?? '',
    actorAvatar: () => undefined,
  }),
}));

import { TeamApiError } from '../../api';
import { CreateIssueDialog } from '../CreateIssueDialog';
import { resetCreateFieldsForTest, setCreateFieldVisible } from '../createFields';

beforeEach(() => {
  post.mockReset();
  get.mockReset();
  get.mockResolvedValue({ issues: [], total: 0 });
  localStorage.clear();
  resetCreateFieldsForTest();
});
afterEach(cleanup);

const names = ['field.status', 'field.priority', 'field.assignee', 'field.project', 'field.labels', 'field.startDate', 'field.dueDate'];
const toolbar = () => names.filter((n) => screen.queryByRole('button', { name: n }));
const openMore = () => {
  const trigger = screen.getByRole('button', { name: 'create.moreFields' });
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: 'mouse' });
  if (trigger.getAttribute('aria-expanded') !== 'true') fireEvent.keyDown(trigger, { key: 'Enter' });
};

describe('new issue dialog toolbar fields', () => {
  it('shows every field and no overflow menu until the user unticks something', () => {
    render(<CreateIssueDialog spaceId="s1" open onOpenChange={() => {}} />);
    expect(toolbar()).toEqual(names);
    expect(screen.queryByRole('button', { name: 'create.moreFields' })).toBeNull();
  });

  it('moves unticked fields into the menu, and picking one puts it back on the toolbar with its picker open', async () => {
    const animate = simulateMenuExitAnimation();
    setCreateFieldVisible('s1', 'manual', 'labels', false);
    setCreateFieldVisible('s1', 'manual', 'start_date', false);
    render(<CreateIssueDialog spaceId="s1" open onOpenChange={() => {}} />);
    expect(toolbar()).not.toContain('field.labels');
    expect(toolbar()).not.toContain('field.startDate');
    openMore();
    const menu = await screen.findByRole('menu');
    animate(menu, 'start');
    expect(await screen.findByRole('menuitem', { name: 'field.labels' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'field.startDate' })).toBeTruthy();
    fireEvent.click(screen.getByRole('menuitem', { name: 'field.labels' }));
    expect(menu.isConnected).toBe(true);
    expect(document.querySelector('[role="listbox"][aria-label="field.labels"]')).toBeNull();
    animate(menu, 'end');
    expect(await screen.findByRole('listbox', { name: 'field.labels' })).toBeTruthy();
    expect(toolbar()).toContain('field.labels');
  });

  it('keeps a hidden field on the toolbar while it holds a value', () => {
    setCreateFieldVisible('s1', 'manual', 'project', false);
    setCreateFieldVisible('s1', 'manual', 'due_date', false);
    render(<CreateIssueDialog spaceId="s1" open onOpenChange={() => {}} defaults={{ due_date: '2026-12-01' }} />);
    expect(toolbar()).toContain('field.dueDate');
    expect(toolbar()).not.toContain('field.project');
  });

  it('configures the employee mode separately and only for project / priority / due date', () => {
    setCreateFieldVisible('s1', 'quick', 'priority', false);
    setCreateFieldVisible('s1', 'manual', 'status', false);
    render(<CreateIssueDialog spaceId="s1" open onOpenChange={() => {}} />);
    expect(toolbar()).not.toContain('field.status');
    fireEvent.click(screen.getByText('quick.toAgent'));
    expect(screen.queryByRole('button', { name: 'field.priority' })).toBeNull();
    expect(screen.getByRole('button', { name: 'field.project' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'field.dueDate' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'create.moreFields' })).toBeTruthy();
  });

  it('remembers the choice per space and ignores junk in storage', () => {
    setCreateFieldVisible('s1', 'manual', 'labels', false);
    resetCreateFieldsForTest();
    expect(JSON.parse(localStorage.getItem('kwork.team.createFields.s1')!).manual).not.toContain('labels');
    localStorage.setItem('kwork.team.createFields.s2', '{"manual":"x","quick":["nope","project"]}');
    render(<CreateIssueDialog spaceId="s2" open onOpenChange={() => {}} />);
    expect(toolbar()).toEqual(names);
    fireEvent.click(screen.getByText('quick.toAgent'));
    expect(screen.queryByRole('button', { name: 'field.dueDate' })).toBeNull();
    expect(screen.getByRole('button', { name: 'field.project' })).toBeTruthy();
  });
});

describe('new issue dialog duplicate title', () => {
  it('keeps the dialog, warns with the existing issue and opens it from the toast', async () => {
    const dup = { id: 'tiss_1', identifier: 'S-1', title: 'Same', status: 'todo' };
    post.mockRejectedValue(new TeamApiError('Active duplicate issue exists', 'active_duplicate_issue', 409, { issue: dup }));
    const onOpenChange = vi.fn();
    const onCreated = vi.fn();
    render(<CreateIssueDialog spaceId="s1" open onOpenChange={onOpenChange} onCreated={onCreated} />);
    fireEvent.change(screen.getByLabelText('field.title'), { target: { value: 'Same' } });
    fireEvent.click(screen.getByRole('button', { name: 'create.submit' }));
    await waitFor(() => expect(toastWarning).toHaveBeenCalledTimes(1));
    const [message, options] = toastWarning.mock.calls[0];
    expect(message).toBe('create.duplicate');
    expect(onCreated).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();
    options.action.onClick();
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(navigate).toHaveBeenCalledWith(expect.stringContaining('issues/tiss_1'));
  });
});
