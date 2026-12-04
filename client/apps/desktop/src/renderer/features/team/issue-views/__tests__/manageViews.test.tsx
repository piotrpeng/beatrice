// @vitest-environment jsdom
// 管理视图：抓手拖动排序，保存被拖视图夹在新邻居之间的 position；别人共享的视图不能拖；失败回到原顺序。
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useId, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn(), patch: vi.fn(), del: vi.fn() }));
const toastError = vi.hoisted(() => vi.fn());
const dragEnds = vi.hoisted(() => new Map<string, (e: unknown) => void>());

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => (o && 'name' in o ? `${k}:${String(o.name)}` : k),
    i18n: { language: 'zh-CN' },
  }),
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: toastError } }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useOptionalConfirmDialog: () => ({ confirm: vi.fn() }) }));
vi.mock('@dnd-kit/core', async (orig) => ({
  ...((await orig()) as object),
  DndContext: ({ children, onDragEnd }: { children: ReactNode; onDragEnd: (e: unknown) => void }) => {
    dragEnds.set(useId(), onDragEnd);
    return <>{children}</>;
  },
}));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: api }));
vi.mock('../../issues/catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({ me: { user_id: 'u1', role: 'member' } }),
}));

import { ManageViewsDialog, type SavedView } from '../SavedViews';

const view = (id: string, position: number, over: Partial<SavedView> = {}): SavedView => ({
  id, space_id: 's1', user_id: 'u1', name: id, shared: false, config: {}, position, revision: 3, ...over,
});
const VIEWS = [view('a', 1), view('b', 2), view('c', 3), view('x', 4, { user_id: 'u2', shared: true })];

const mount = () =>
  render(<ManageViewsDialog spaceId="s1" open onOpenChange={() => {}} views={VIEWS} pinOf={() => undefined} onDeleted={() => {}} />);
const dragOnto = (id: string, over: string) => act(() => dragEnds.forEach((end) => end({ active: { id }, over: { id: over } })));
const order = () => screen.getAllByRole('listitem').map((el) => el.getAttribute('data-view-id'));

beforeEach(() => {
  dragEnds.clear();
  toastError.mockClear();
  api.patch.mockReset().mockResolvedValue({});
});
afterEach(cleanup);

describe('管理视图拖动排序', () => {
  it('拖到后面：只 PATCH 被拖的视图，position 夹在新邻居之间，带 expected_revision', async () => {
    mount();
    dragOnto('a', 'b');
    expect(order().slice(0, 3)).toEqual(['b', 'a', 'c']);
    await waitFor(() => expect(api.patch).toHaveBeenCalledTimes(1));
    const [url, body] = api.patch.mock.calls[0];
    expect(url).toBe('/team/v1/issue-views/a');
    expect(body.expected_revision).toBe(3);
    expect(body.position).toBeGreaterThan(2);
    expect(body.position).toBeLessThan(3);
  });

  it('拖到最前：position 比第一个更小', async () => {
    mount();
    dragOnto('c', 'a');
    expect(order().slice(0, 3)).toEqual(['c', 'a', 'b']);
    await waitFor(() => expect(api.patch).toHaveBeenCalled());
    expect(api.patch.mock.calls[0][1].position).toBeLessThan(1);
  });

  it('别人共享、自己管不了的视图没有抓手，也拖不动', () => {
    mount();
    expect(screen.getAllByRole('button', { name: /^reorder:/ })).toHaveLength(3);
    dragOnto('x', 'a');
    expect(api.patch).not.toHaveBeenCalled();
    expect(order()).toEqual(['a', 'b', 'c', 'x']);
  });

  it('保存失败：回到原顺序并提示', async () => {
    api.patch.mockRejectedValue(new Error('boom'));
    mount();
    dragOnto('a', 'c');
    await waitFor(() => expect(toastError).toHaveBeenCalled());
    expect(order()).toEqual(['a', 'b', 'c', 'x']);
  });
});

describe('管理视图：改名和共享接连改', () => {
  it('改名失焦后马上勾「共享」：第二个请求等第一个回来、用它返回的新版本号，不撞「已被他人修改」', async () => {
    let first!: (v: unknown) => void;
    api.patch
      .mockImplementationOnce(() => new Promise((r) => (first = r)))
      .mockImplementationOnce(async () => ({ ...view('a', 1), revision: 5, shared: true }));
    mount();
    const name = screen.getAllByRole('textbox')[0];
    act(() => {
      (name as HTMLInputElement).focus();
    });
    fireEvent.change(name, { target: { value: 'a2' } });
    fireEvent.blur(name);
    fireEvent.click(screen.getAllByRole('checkbox', { name: 'shareWithTeam' })[0]);
    await waitFor(() => expect(api.patch).toHaveBeenCalledTimes(1)); // 共享在排队，没抢着发
    await act(async () => first({ ...view('a', 1), name: 'a2', revision: 4 }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledTimes(2));
    expect(api.patch.mock.calls[0][1]).toMatchObject({ name: 'a2', expected_revision: 3 });
    expect(api.patch.mock.calls[1][1]).toMatchObject({ shared: true, expected_revision: 4 });
  });
});
