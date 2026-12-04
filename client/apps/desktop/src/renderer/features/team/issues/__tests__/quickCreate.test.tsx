// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { post, get, toastSuccess, upload } = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn(), toastSuccess: vi.fn(), upload: vi.fn() }));

const navigate = vi.hoisted(() => vi.fn());
vi.mock('react-router-dom', async (orig) => ({ ...((await orig()) as object), useNavigate: () => navigate }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { post, get, patch: vi.fn(), upload } }));
vi.mock('@/lib/toast', () => ({ toast: { success: toastSuccess, error: vi.fn() } }));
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
    actorAvatar: () => undefined,
    spaceId: 's1',
    statuses: [],
    labels: [{ id: 'release', name: 'Release', color: '#334455' }],
    properties: [
      { id: 'schedule', name: 'Release cadence', type: 'select', config: { options: [{ id: 'weekly', name: 'Weekly', color: '#334455' }] } },
      { id: 'owner', name: 'Former member', type: 'actor', config: {} },
    ],
    members: [{ user_id: 'u1', display_name: 'Alice', username: 'alice' }],
    employees: [
      { id: 'e0', name: 'Locked', avatar: '', owner_id: 'u2', archived_at: null, can_invoke: false },
      { id: 'e1', name: 'Eve', avatar: '', owner_id: 'u1', archived_at: null, can_invoke: true },
    ],
    squads: [],
    projects: [],
    loaded: true,
    refresh: () => {},
    status: () => undefined,
    actorName: (_t: string, id: string) => ({ u1: 'Alice', e0: 'Locked', e1: 'Eve' })[id] ?? '',
  }),
}));

import { TeamApiError } from '../../api';
import { CreateIssueDialog } from '../CreateIssueDialog';
import type { TeamIssue } from '../types';

const parent = {
  id: 'parent-copy',
  space_id: 's1',
  identifier: 'ACC-12',
  title: 'Parent issue',
  priority: 'high',
  assignee_type: 'member',
  assignee_id: 'u1',
  labels: [{ id: 'release', name: 'Release', color: '#334455' }],
  start_date: '2026-11-24',
  due_date: '2026-11-28',
  properties: { schedule: 'weekly', owner: 'member:removed' },
} as unknown as TeamIssue;

// 编辑器聚焦会量光标位置，jsdom 没有布局
const rect = { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) };
for (const proto of [Range.prototype, Element.prototype] as unknown as Record<string, unknown>[]) {
  proto.getClientRects ??= () => [];
  proto.getBoundingClientRect ??= () => rect;
}

beforeEach(() => {
  post.mockReset();
  get.mockReset();
  toastSuccess.mockReset();
  get.mockResolvedValue({ issues: [], total: 0 });
  upload.mockReset();
  upload.mockImplementation(async (_spaceId: string, body: { filename: string; contentType: string }) => ({
    id: `blob-${body.filename}`, filename: body.filename, content_type: body.contentType, size: 1, url: '', embedded: false,
  }));
  localStorage.clear();
});
afterEach(cleanup);

function toAgentWith(title: string) {
  fireEvent.change(screen.getByLabelText('field.title'), { target: { value: title } });
  fireEvent.click(screen.getByText('quick.toAgent'));
}

describe('create with a digital employee', () => {
  it('copies selected parent fields, preserving manual-only values through a quick-create round trip', async () => {
    post.mockResolvedValue({ run_id: 'r1' });
    render(<CreateIssueDialog spaceId="s1" open onOpenChange={() => {}} copyFromParent={parent}
      defaults={{ parent_id: parent.id, status: 'in_progress' }} />);
    fireEvent.change(screen.getByLabelText('field.title'), { target: { value: 'Write the release checklist' } });
    const copy = screen.getByRole('button', { name: 'create.copyParentFields' });
    fireEvent.click(copy);
    let fields = within(await screen.findByRole('dialog', { name: 'create.copyParentFields' }));
    expect((fields.getByRole('button', { name: 'create.applyParentFields' }) as HTMLButtonElement).disabled).toBe(true);
    expect(fields.getByText('Weekly')).toBeTruthy();
    expect(fields.queryByRole('checkbox', { name: 'Former member' })).toBeNull();
    fireEvent.click(fields.getByRole('checkbox', { name: 'field.labels' }));
    fireEvent.click(fields.getByRole('button', { name: 'action.cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'create.copyParentFields' })).toBeNull());
    fireEvent.click(copy);
    fields = within(await screen.findByRole('dialog', { name: 'create.copyParentFields' }));
    expect((fields.getByRole('checkbox', { name: 'field.labels' }) as HTMLInputElement).checked).toBe(false);
    for (const name of ['field.priority', 'field.labels', 'field.startDate', 'field.dueDate', 'Release cadence']) {
      fireEvent.click(fields.getByRole('checkbox', { name }));
    }
    fireEvent.click(fields.getByRole('button', { name: 'create.applyParentFields' }));
    expect(screen.getByRole('button', { name: 'Release cadence' }).textContent).toContain('Weekly');

    fireEvent.click(screen.getByText('quick.toAgent'));
    expect(screen.queryByRole('button', { name: 'create.copyParentFields' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'field.parent' })).toBeNull();
    expect(screen.getByText('ACC-12')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Release cadence' })).toBeNull();
    fireEvent.click(screen.getByText('quick.toManual'));
    expect((screen.getByLabelText('field.title') as HTMLInputElement).value).toBe('Write the release checklist');
    expect(screen.getByRole('button', { name: 'Release cadence' }).textContent).toContain('Weekly');

    fireEvent.click(screen.getByText('quick.toAgent'));
    fireEvent.click(await screen.findByRole('button', { name: 'quick.submit' }));
    await waitFor(() => expect(post).toHaveBeenCalledWith('/team/v1/spaces/s1/issues/quick-create', expect.objectContaining({
      employee_id: 'e1',
      prompt: 'Write the release checklist',
      parent_issue_id: parent.id,
      priority: 'high',
      due_date: parent.due_date,
    })));
    const quickBody = post.mock.calls.find(([path]) => path.endsWith('/issues/quick-create'))?.[1];
    for (const field of ['label_ids', 'start_date', 'properties', 'status']) expect(quickBody).not.toHaveProperty(field);
  });

  it('keeps the contextual parent assignee on the first manual visit and respects a later clear', async () => {
    localStorage.setItem('kwork.team.createIssueMode', 'agent');
    render(<CreateIssueDialog spaceId="s1" open onOpenChange={() => {}} copyFromParent={parent} defaults={{ parent_id: parent.id }} />);
    expect(screen.getByText('quick.title')).toBeTruthy();
    fireEvent.click(screen.getByText('quick.toManual'));
    const assignee = screen.getByRole('button', { name: 'field.assignee' });
    expect(assignee.textContent).toContain('Alice');
    fireEvent.click(assignee);
    fireEvent.click(await screen.findByRole('option', { name: 'assignee.none' }));
    fireEvent.click(screen.getByText('quick.toAgent'));
    fireEvent.click(screen.getByText('quick.toManual'));
    expect(screen.getByRole('button', { name: 'field.assignee' }).textContent).toContain('assignee.none');
  });

  it('uses the chosen parent and supports copying an empty priority or label list', async () => {
    const spaceId = 's-selected-parent';
    const unassigned = { ...parent, id: 'parent-empty', space_id: spaceId, identifier: 'ACC-13', title: 'Other parent',
      priority: 'none', labels: [], properties: {} };
    get.mockImplementation(async (path: string) => path.endsWith('/issues/parent-empty')
      ? unassigned
      : { issues: [unassigned], total: 1 });
    post.mockResolvedValue({ id: 'new', identifier: 'ACC-14' });
    render(<CreateIssueDialog spaceId={spaceId} open onOpenChange={() => {}} />);
    fireEvent.change(screen.getByLabelText('field.title'), { target: { value: 'Keep my title' } });
    const priority = screen.getByRole('button', { name: 'field.priority' });
    fireEvent.click(priority);
    fireEvent.click(await screen.findByRole('option', { name: 'priority.high' }));
    const labels = screen.getByRole('button', { name: 'field.labels' });
    fireEvent.click(labels);
    fireEvent.click(await screen.findByRole('option', { name: 'Release' }));
    const filledLabels = screen.getByRole('button', { name: 'field.labels' });
    expect(filledLabels.textContent).toContain('Release');
    fireEvent.click(filledLabels);
    fireEvent.click(screen.getByRole('button', { name: 'field.parent' }));
    fireEvent.click(await screen.findByRole('option', { name: 'ACC-13 Other parent' }));
    fireEvent.click(await screen.findByRole('button', { name: 'create.copyParentFields' }));
    const fields = within(await screen.findByRole('dialog', { name: 'create.copyParentFields' }));
    expect(fields.getByText('priority.none')).toBeTruthy();
    expect(fields.getByText('label.none')).toBeTruthy();
    fireEvent.click(fields.getByRole('checkbox', { name: 'field.priority' }));
    fireEvent.click(fields.getByRole('checkbox', { name: 'field.labels' }));
    fireEvent.click(fields.getByRole('button', { name: 'create.applyParentFields' }));
    fireEvent.click(screen.getByRole('button', { name: 'create.submit' }));
    await waitFor(() => expect(post).toHaveBeenCalledWith(`/team/v1/spaces/${spaceId}/issues`, expect.objectContaining({
      title: 'Keep my title', priority: 'none', label_ids: [], parent_id: unassigned.id,
    })));
  });

  it('starts manual, switches with the title carried over, and hands off to the first usable employee', async () => {
    post.mockResolvedValue({ run_id: 'r1' });
    const onOpenChange = vi.fn();
    const onCreated = vi.fn();
    render(<CreateIssueDialog spaceId="s1" open onOpenChange={onOpenChange} onCreated={onCreated} />);
    expect(screen.getByText('create.title')).toBeTruthy();
    toAgentWith('Fix the slow inbox');
    expect(screen.getByText('quick.title')).toBeTruthy();
    expect(screen.queryByLabelText('field.title')).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'quick.submit' }));
    await waitFor(() => expect(post).toHaveBeenCalled());
    const [path, body] = post.mock.calls[0];
    expect(path).toBe('/team/v1/spaces/s1/issues/quick-create');
    expect(body).toMatchObject({ employee_id: 'e1', prompt: 'Fix the slow inbox' });
    expect(body).not.toHaveProperty('priority', 'none');
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith('quick.sent', expect.anything()));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onCreated).not.toHaveBeenCalled();
  });

  it('remembers the last mode, except when opened from a board column', () => {
    const { rerender } = render(<CreateIssueDialog spaceId="s-mode" open onOpenChange={() => {}} />);
    toAgentWith('x');
    rerender(<CreateIssueDialog spaceId="s-mode" open={false} onOpenChange={() => {}} />);
    rerender(<CreateIssueDialog spaceId="s-mode" open onOpenChange={() => {}} />);
    expect(screen.getByText('quick.title')).toBeTruthy();
    rerender(<CreateIssueDialog spaceId="s-mode" open={false} onOpenChange={() => {}} />);
    rerender(<CreateIssueDialog spaceId="s-mode" open onOpenChange={() => {}} defaults={{ status: 'backlog' }} />);
    expect(screen.getByText('create.title')).toBeTruthy();
    // 切回手动：那段话成了描述，模式也记住
    rerender(<CreateIssueDialog spaceId="s-mode" open={false} onOpenChange={() => {}} />);
    rerender(<CreateIssueDialog spaceId="s-mode" open onOpenChange={() => {}} />);
    fireEvent.click(screen.getByText('quick.toManual'));
    expect(screen.getByText('create.title')).toBeTruthy();
    expect(localStorage.getItem('kwork.team.createIssueMode')).toBe('manual');
  });

  it('switching to the employee mode and back never makes that employee the manual assignee', () => {
    const { rerender } = render(<CreateIssueDialog spaceId="s-assignee" open onOpenChange={() => {}} />);
    const assignee = () => screen.getByRole('button', { name: 'field.assignee' }).textContent;
    expect(assignee()).toContain('assignee.none');
    // 数字员工模式默认选上 Eve，切回手动：负责人仍是无
    toAgentWith('x');
    expect(screen.getByRole('button', { name: 'quick.actor' }).textContent).toContain('Eve');
    fireEvent.click(screen.getByText('quick.toManual'));
    expect(assignee()).toContain('assignee.none');
    // 停在数字员工模式关掉，下次打开再切回手动：也不串
    fireEvent.click(screen.getByText('quick.toAgent'));
    rerender(<CreateIssueDialog spaceId="s-assignee" open={false} onOpenChange={() => {}} />);
    rerender(<CreateIssueDialog spaceId="s-assignee" open onOpenChange={() => {}} />);
    fireEvent.click(screen.getByText('quick.toManual'));
    expect(assignee()).toContain('assignee.none');
  });

  it('数字员工模式：回形针选的文件和拖进弹窗的文件都进附件小条，输入框里的字不变', async () => {
    render(<CreateIssueDialog spaceId="s1" open onOpenChange={() => {}} />);
    fireEvent.click(screen.getByText('quick.toAgent'));
    const box = document.querySelector('[aria-label="quick.placeholder"]') as (HTMLElement & { editor?: { view: { state: { tr: { insertText: (t: string) => unknown } }; dispatch: (tr: unknown) => void } } }) | null;
    await waitFor(() => expect(box?.editor).toBeTruthy());
    const view = box!.editor!.view;
    view.dispatch(view.state.tr.insertText('AB'));

    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [new File(['clip'], 'acc-quick-clip.txt', { type: 'text/plain' })] } });
    await screen.findByText('acc-quick-clip.txt');
    fireEvent.drop(screen.getByRole('dialog'), {
      dataTransfer: { files: [new File(['drop'], 'acc-quick-drop.txt', { type: 'text/plain' })], types: ['Files'] },
    });
    await screen.findByText('acc-quick-drop.txt');
    expect(box!.textContent).toBe('AB');
  });

  it('shows why an unavailable employee cannot take it and keeps the dialog open', async () => {
    post.mockRejectedValue(new TeamApiError('offline', 'agent_unavailable', 422));
    const onOpenChange = vi.fn();
    render(<CreateIssueDialog spaceId="s1" open onOpenChange={onOpenChange} />);
    toAgentWith('Do it');
    fireEvent.click(await screen.findByRole('button', { name: 'quick.submit' }));
    expect(await screen.findByText('quick.unavailable')).toBeTruthy();
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });
});
