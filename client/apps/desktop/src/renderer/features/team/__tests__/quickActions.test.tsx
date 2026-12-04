// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn() }));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));
const confirm = vi.hoisted(() => vi.fn(async () => true));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => (o && 'name' in o ? `${k}:${String(o.name)}` : k),
    i18n: { language: 'zh-CN' },
  }),
}));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'awb:bob' } }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm }) }));
vi.mock('@/lib/toast', () => ({ toast }));
vi.mock('../events', () => ({ useTeamEvents: () => {} }));
vi.mock('../issues/catalog', async (orig) => ({
  ...(await orig<typeof import('../issues/catalog')>()),
  useIssueCatalog: () => ({ actorName: () => '', actorAvatar: () => undefined }),
}));
vi.mock('../nav', async (orig) => ({ ...(await orig<typeof import('../nav')>()), useTeamSpaceId: () => 's1' }));
vi.mock('../api', async (orig) => ({ ...(await orig<typeof import('../api')>()), teamApi: api }));
vi.mock('../issues/mentions', () => ({ TeamMarkdown: ({ content }: { content: string }) => <div data-testid="md">{content}</div> }));

import { TeamApiError } from '../api';
import { IssueCatalogProvider } from '../issues/catalog';
import { teamQueryClient } from '../query/client';
import { QuickActionsSettings } from '../pages/settings/QuickActionsSettings';
import { QuickActionCommentCard, splitQuickActionContent } from '../quick-actions/QuickActionCommentCard';
import { QuickActionsSection } from '../quick-actions/QuickActionsSection';
import { detectSlash, useQuickActionSlash } from '../quick-actions/useQuickActionSlash';

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const qa = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id, space_id: 's1', name, description: '', target_type: 'employee', target_id: 'e1', prompt: 'Please review.',
  visibility: 'public', status: 'active', use_count: 0, last_used_at: null, created_by: 'u-alice',
  created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-01T00:00:00Z', target_name: 'Reviewer', target_avatar: '',
  target_public: true, target_missing: false, ...extra,
});

function serve(role: string, actions: unknown[]) {
  api.get.mockImplementation(async (path: string) => {
    if (path === '/team/v1/spaces/s1') return { id: 's1', name: 'Chip', role };
    if (path === '/team/v1/spaces/s1/members') return [
      { user_id: 'u-alice', username: 'alice', role: 'owner' }, { user_id: 'u-bob', username: 'bob', role },
    ];
    if (path.startsWith('/team/v1/spaces/s1/quick-actions')) return [...actions];  // 新数组，react-query 才会认作变了
    if (path.startsWith('/team/v1/spaces/s1/employees')) return [
      { id: 'e1', name: 'Reviewer', access: 'space', can_invoke: true, archived_at: null },
      { id: 'e2', name: 'Mine', access: 'private', can_invoke: true, archived_at: null },
    ];
    if (path.startsWith('/team/v1/spaces/s1/squads')) return [];
    if (/\/team\/v1\/spaces\/s1\/(statuses|labels|properties|projects|assignee-frequency)$/.test(path)) return [];
    throw new Error(`unexpected ${path}`);
  });
}

beforeEach(() => {
  teamQueryClient.clear();
  Element.prototype.scrollIntoView ??= () => {};
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  for (const fn of [...Object.values(api), ...Object.values(toast), confirm]) fn.mockReset();
  confirm.mockResolvedValue(true);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('QuickActionsSettings', () => {
  it('lists actions and lets a member create a private one', async () => {
    serve('member', [qa('q1', 'Review'), qa('q2', 'Old', { status: 'archived', use_count: 3 })]);
    api.post.mockResolvedValue(qa('q3', 'Mine'));
    render(<QuickActionsSettings />);
    expect(await screen.findByText('Review')).toBeTruthy();
    expect(screen.getByText('table.archived')).toBeTruthy();
    // 团队操作成员管不了：没有行菜单
    expect(screen.queryByRole('button', { name: 'table.actions:Review' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /page.new/ }));
    fireEvent.change(await screen.findByLabelText('dialog.name'), { target: { value: 'Mine' } });
    fireEvent.click(screen.getByRole('button', { name: 'dialog.target' }));
    fireEvent.click(await screen.findByRole('option', { name: 'Mine' }));
    fireEvent.change(screen.getByLabelText('dialog.prompt'), { target: { value: 'Use {{issue.title}}' } });
    expect(screen.getByText('dialog.templateToken')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('dialog.prompt'), { target: { value: 'Summarise progress.' } });
    fireEvent.click(screen.getByRole('button', { name: 'dialog.create' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/spaces/s1/quick-actions', {
      name: 'Mine', description: '', visibility: 'private', target_type: 'employee', target_id: 'e2',
      prompt: 'Summarise progress.',
    }));
  });
});

describe('QuickActionsSettings 管理员建团队操作', () => {
  function openRowMenu(trigger: HTMLElement) {
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: 'mouse' });
    if (trigger.getAttribute('aria-expanded') !== 'true') fireEvent.keyDown(trigger, { key: 'Enter' });
  }

  it('建团队操作：带模板变量时「创建」点不了，改掉后按团队 / 数字员工提交', async () => {
    serve('owner', []);
    api.post.mockResolvedValue(qa('q9', 'Ship', { visibility: 'public' }));
    render(<QuickActionsSettings />);
    fireEvent.click(await screen.findByRole('button', { name: /page.new/ }));
    fireEvent.change(await screen.findByLabelText('dialog.name'), { target: { value: 'Ship' } });
    fireEvent.click(screen.getByRole('radio', { name: 'visibility.public' }));
    fireEvent.click(screen.getByRole('radio', { name: 'executor.employee' }));
    fireEvent.click(screen.getByRole('button', { name: 'dialog.target' }));
    fireEvent.click(await screen.findByRole('option', { name: 'Reviewer' }));
    fireEvent.change(screen.getByLabelText('dialog.prompt'), { target: { value: '总结 {{issue.title}}' } });
    expect(screen.getByText('dialog.templateToken')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'dialog.create' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('dialog.prompt'), { target: { value: 'acc：请审查这个任务关联的修改。' } });
    fireEvent.click(screen.getByRole('button', { name: 'dialog.create' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/spaces/s1/quick-actions', expect.objectContaining({
      visibility: 'public', target_type: 'employee', target_id: 'e1',
    })));
  });

  it('团队操作在表格里写着执行者、团队、从未使用；能归档、恢复、删除', async () => {
    const list: Record<string, unknown>[] = [qa('q9', 'Ship', { visibility: 'public', target_name: 'Reviewer' })];
    serve('owner', list);
    api.patch.mockImplementation(async (_p: string, body: Record<string, unknown>) => {
      list[0] = { ...list[0], ...body };
      return list[0];
    });
    api.del.mockImplementation(async () => {
      list.splice(0, list.length);
      return {};
    });
    render(<QuickActionsSettings />);
    const shipRow = () => screen.queryAllByRole('row').find((r) => r.textContent?.includes('Ship'));
    await waitFor(() => expect(shipRow()).toBeTruthy());
    const row = shipRow() as HTMLElement;
    for (const text of ['Reviewer', 'visibility.public', 'table.neverUsed']) expect(row.textContent).toContain(text);

    openRowMenu(screen.getByRole('button', { name: 'table.actions:Ship' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'table.archive' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith(expect.stringContaining('q9'), { status: 'archived' }));
    await waitFor(() => expect(screen.getByText('table.archived')).toBeTruthy());

    openRowMenu(screen.getByRole('button', { name: 'table.actions:Ship' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'table.restore' }));
    await waitFor(() => expect(api.patch).toHaveBeenLastCalledWith(expect.stringContaining('q9'), { status: 'active' }));
    await waitFor(() => expect(screen.queryByText('table.archived')).toBeNull());

    openRowMenu(screen.getByRole('button', { name: 'table.actions:Ship' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'table.delete' }));
    await waitFor(() => expect(api.del).toHaveBeenCalledWith(expect.stringContaining('q9')));
  });
});

describe('QuickActionsSection', () => {
  it('runs on click and reports the trigger outcome', async () => {
    serve('member', [qa('q1', 'Review')]);
    api.post.mockResolvedValue({ id: 'c1', trigger_outcomes: [{ target_type: 'employee', target_id: 'e1', status: 'queued', reason_code: 'queued' }] });
    render(<IssueCatalogProvider spaceId="s1"><QuickActionsSection spaceId="s1" issueId="i1" /></IssueCatalogProvider>);
    fireEvent.click(await screen.findByText('Review'));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/issues/i1/quick-actions/q1/run'));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('run.queued:Reviewer'));
  });

  it('only the running row is disabled; other actions stay clickable', async () => {
    serve('member', [qa('q1', 'Review'), qa('q2', 'Summary')]);
    api.post.mockReturnValue(new Promise(() => {}));
    render(<IssueCatalogProvider spaceId="s1"><QuickActionsSection spaceId="s1" issueId="i1" /></IssueCatalogProvider>);
    fireEvent.click(await screen.findByText('Review'));
    await waitFor(() => expect((screen.getByText('Review').closest('button') as HTMLButtonElement).disabled).toBe(true));
    expect((screen.getByText('Summary').closest('button') as HTMLButtonElement).disabled).toBe(false);
  });

  it('explains a refusal and hides itself when there is nothing to run', async () => {
    serve('member', [qa('q1', 'Review')]);
    api.post.mockRejectedValue(new TeamApiError('no', 'invocation_not_allowed', 403));
    render(<IssueCatalogProvider spaceId="s1"><QuickActionsSection spaceId="s1" issueId="i1" /></IssueCatalogProvider>);
    fireEvent.click(await screen.findByText('Review'));
    expect(await screen.findByText('section.blockedTitle')).toBeTruthy();
    expect(toast.error).not.toHaveBeenCalled();
    cleanup();
    teamQueryClient.clear();
    serve('member', []);
    const { container } = render(<IssueCatalogProvider spaceId="s1"><QuickActionsSection spaceId="s1" issueId="i1" /></IssueCatalogProvider>);
    await waitFor(() => expect(api.get).toHaveBeenCalled());
    expect(container.textContent).toBe('');
  });
});

describe('useQuickActionSlash', () => {
  it('detects /query and inserts the rendered body', async () => {
    expect(detectSlash('hello /rev', 10)).toEqual({ query: 'rev', from: 6, to: 10 });
    expect(detectSlash('/', 1)).toEqual({ query: '', from: 0, to: 1 });
    expect(detectSlash('a/b', 3)).toBeNull();
    expect(detectSlash('/x y', 4)).toBeNull();
    serve('member', [qa('q1', 'Review'), qa('q2', 'Summary'), qa('q3', 'Gone', { status: 'archived' })]);
    api.post.mockResolvedValue({ content: '[@Reviewer](mention://employee/e1)\n\nPlease review.' });
    const { result } = renderHook(() => useQuickActionSlash('s1', 'i1'));
    await waitFor(() => expect(result.current.actions).toHaveLength(3));
    expect(result.current.candidates('rev').map((a) => a.id)).toEqual(['q1']);
    expect(result.current.candidates('').map((a) => a.id)).toEqual(['q1', 'q2']);
    const match = detectSlash('Hi /rev', 7)!;
    let next: { text: string; caret: number } | null = null;
    await act(async () => {
      next = await result.current.pick(result.current.actions[0], 'Hi /rev', match);
    });
    expect(api.post).toHaveBeenCalledWith('/team/v1/issues/i1/quick-actions/q1/render');
    const text = 'Hi [@Reviewer](mention://employee/e1)\n\nPlease review.';
    expect(next).toEqual({ text, caret: text.length });
  });
});

describe('QuickActionCommentCard', () => {
  it('collapses to one line and expands to the full request', () => {
    const content = '[@Reviewer](mention://employee/e1)\n\nPlease review\nthe change.';
    expect(splitQuickActionContent(content)).toEqual({ target: 'Reviewer', prompt: 'Please review\nthe change.' });
    render(<QuickActionCommentCard authorName="Bob" comment={{ content, created_at: '2026-10-01T00:00:00Z', quick_action_id: 'q1' } as never} />);
    expect(screen.getByText('card.usedFor:Reviewer')).toBeTruthy();
    expect(screen.getByText('Please review the change.')).toBeTruthy();
    expect(screen.queryByTestId('md')).toBeNull();
    fireEvent.click(screen.getByRole('button'));
    expect(screen.getByTestId('md').textContent).toBe(content);
  });
});
