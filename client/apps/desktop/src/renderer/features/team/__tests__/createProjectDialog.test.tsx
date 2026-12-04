// @vitest-environment jsdom
// 新建项目弹窗的描述：和项目详情同一个富文本编辑器，粘贴文件先放上传占位，没传完不能创建。
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn(), upload: vi.fn() }));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
}));
vi.mock('../api', async (orig) => ({ ...((await orig()) as object), teamApi: api }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() } }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));

import { IssueCatalogProvider } from '../issues/catalog';
import { CreateProjectDialog } from '../projects/CreateProjectDialog';
import { teamQueryClient } from '../query/client';
import { simulateMenuExitAnimation } from '@/components/ui/__tests__/menuExitAnimation';

type Ed = HTMLElement & { editor: { commands: { focus: (at: string) => void; insertContent: (t: string) => void }; getText: () => string } };

const rect = { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) };
for (const proto of [Range.prototype, Element.prototype] as unknown as Record<string, unknown>[]) {
  proto.getClientRects = () => [];
  proto.getBoundingClientRect = () => rect;
}

beforeEach(() => {
  teamQueryClient.clear();
  for (const fn of Object.values(api)) fn.mockReset();
  api.get.mockResolvedValue({ issues: [] });
  api.post.mockResolvedValue({ id: 'p9' });
});
afterEach(cleanup);

const create = () => screen.getByRole('button', { name: 'action.create' }) as HTMLButtonElement;
const open = () =>
  render(
    <IssueCatalogProvider spaceId="s1">
      <CreateProjectDialog open onOpenChange={() => {}} spaceId="s1"
        actors={[{ type: 'member', id: 'alice', name: 'Alice' }]} onCreated={() => {}} />
    </IssueCatalogProvider>,
  );
const paste = (target: Element, files: File[]) => {
  const event = new Event('paste', { bubbles: true, cancelable: true }) as Event & { clipboardData: unknown };
  event.clipboardData = { files, types: ['Files'], getData: () => '' };
  act(() => {
    target.dispatchEvent(event);
  });
};

describe('CreateProjectDialog description', () => {
  it('is the rich editor: what is typed in it goes into the created project as Markdown', async () => {
    open();
    fireEvent.change(screen.getByLabelText('field.title'), { target: { value: 'Chip' } });
    const ed = (await screen.findByLabelText('field.description')) as Ed;
    act(() => {
      ed.editor.commands.focus('end');
      ed.editor.commands.insertContent('<ul><li>one</li><li>two</li></ul>');
    });
    fireEvent.click(create());
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/spaces/s1/projects', expect.objectContaining({ description: '- one\n- two' })));
  });

  it('描述里打 @ 选中任务候选，变成任务提及，创建后带进项目描述', async () => {
    api.get.mockImplementation(async (path: string) => (path.includes('/issues') ? { issues: [{ id: 'i9', title: 'Other task', identifier: 'ACM-9', status: 'todo', project_id: null }] } : { issues: [] }));
    open();
    fireEvent.change(screen.getByLabelText('field.title'), { target: { value: 'Chip' } });
    const ed = (await screen.findByLabelText('field.description')) as Ed;
    act(() => {
      ed.editor.commands.focus('end');
      ed.editor.commands.insertContent('条目二 @Other');
    });
    fireEvent.mouseDown(await screen.findByRole('option', { name: /Other task/ }));
    fireEvent.click(create());
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/spaces/s1/projects', expect.objectContaining({ description: expect.stringContaining('mention://issue/i9') })));
  });
});

describe('CreateProjectDialog submit', () => {
  it('opens the lead picker after More exits and lets the user reopen it after Escape', async () => {
    const animate = simulateMenuExitAnimation();
    open();
    const more = screen.getByRole('button', { name: 'create.moreProperties' });
    const selectLeadFromMore = async (keyboard: boolean) => {
      if (keyboard) fireEvent.keyDown(more, { key: 'Enter' });
      else fireEvent.pointerDown(more, { button: 0, ctrlKey: false });
      const menu = await screen.findByRole('menu');
      animate(menu, 'start');
      const item = within(menu).getByRole('menuitem', { name: 'field.lead' });
      if (keyboard) fireEvent.keyDown(item, { key: 'Enter' });
      else fireEvent.click(item);
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
      expect(menu.isConnected).toBe(true);
      expect(menu.getAttribute('data-state')).toBe('closed');
      expect(screen.queryByPlaceholderText('picker.search')).toBeNull();
      fireEvent.pointerMove(item, { pointerType: 'mouse' });
      animate(menu, 'end');
      const search = await screen.findByPlaceholderText('picker.search');
      expect(document.activeElement).toBe(search);
      return search;
    };

    const search = await selectLeadFromMore(false);
    fireEvent.keyDown(search, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByPlaceholderText('picker.search')).toBeNull());
    const reopened = await selectLeadFromMore(true);
    fireEvent.change(reopened, { target: { value: 'Alice' } });
    fireEvent.keyDown(reopened, { key: 'Enter' });
    fireEvent.change(screen.getByLabelText('field.title'), { target: { value: 'Chip' } });
    fireEvent.click(create());
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/spaces/s1/projects',
      expect.objectContaining({ lead_type: 'member', lead_id: 'alice' })));
  });

  it.each(['startDate', 'dueDate'])('opens the %s calendar after More exits', async (field) => {
    const animate = simulateMenuExitAnimation();
    open();
    fireEvent.pointerDown(screen.getByRole('button', { name: 'create.moreProperties' }), { button: 0, ctrlKey: false });
    const menu = await screen.findByRole('menu');
    animate(menu, 'start');
    fireEvent.click(within(menu).getByRole('menuitem', { name: `field.${field}` }));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(menu.isConnected).toBe(true);
    expect(document.querySelector('[data-date-picker]')).toBeNull();
    animate(menu, 'end');
    await waitFor(() => expect(document.querySelector('[data-date-picker]')).toBeTruthy());
  });

  it('searches and toggles people for a private project while keeping the creator selected', async () => {
    api.get.mockImplementation(async (path: string) => {
      if (path === '/team/v1/me') return { id: 'creator' };
      if (path.endsWith('/members')) return [
        { user_id: 'creator', username: 'creator', display_name: 'Creator', kind: 'user' },
        { user_id: 'person', username: 'alice', display_name: 'Alice', kind: 'user' },
        { user_id: 'second', username: 'bob', display_name: 'Bob', kind: 'user' },
        { user_id: 'employee', username: 'bot', display_name: 'Bot', kind: 'ai' },
      ];
      return { issues: [] };
    });
    open();
    fireEvent.change(screen.getByLabelText('field.title'), { target: { value: 'Chip' } });
    fireEvent.click(screen.getByRole('button', { name: 'access.label' }));
    expect(screen.getByRole('radio', { name: 'access.workspace', checked: true })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'access.addMember' })).toBeNull();
    fireEvent.click(await screen.findByRole('radio', { name: 'access.private' }));
    const members = screen.getByRole('button', { name: 'access.addMember' });
    const memberList = within(await screen.findByRole('list'));
    expect(within(memberList.getByText('Creator').closest('li')!).queryByRole('button')).toBeNull();
    fireEvent.click(members);
    // jsdom 的零尺寸会让 Floating UI 隐藏选人列表，真实可点击性在桌面走查验证。
    const options = within(await screen.findByRole('listbox', { hidden: true }));
    const creator = (await options.findByText('Creator')).closest('button');
    expect(creator?.disabled).toBe(true);
    expect(creator?.getAttribute('aria-selected')).toBe('true');
    expect(options.queryByText('Bot')).toBeNull();
    const search = screen.getByPlaceholderText('picker.search');
    fireEvent.change(search, { target: { value: 'ali' } });
    expect(options.queryByText('Bob')).toBeNull();
    const alice = options.getByText('Alice');
    expect(alice.closest('button')?.querySelector('[data-avatar]')).toBeTruthy();
    fireEvent.keyDown(search, { key: 'Enter' });
    fireEvent.change(search, { target: { value: '' } });
    fireEvent.click(options.getByText('Bob'));
    expect(memberList.getByText('Bob')).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(within(memberList.getByText('Bob').closest('li')!).getByRole('button', { name: 'access.removeMember' }));
    expect(memberList.getByText('Alice')).toBeTruthy();
    expect(memberList.queryByText('Bob')).toBeNull();
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(create());
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/spaces/s1/projects',
      expect.objectContaining({ visibility: 'private', member_ids: ['person'] })));
  });

  it('名称为空：创建按钮 aria-disabled，点一下把焦点送回名称框、不建项目；填了名称就恢复', () => {
    open();
    const title = screen.getByLabelText('field.title') as HTMLInputElement;
    expect(create().getAttribute('aria-disabled')).toBe('true');
    title.blur();
    fireEvent.click(create());
    expect(document.activeElement).toBe(title);
    expect(api.post).not.toHaveBeenCalled();
    fireEvent.change(title, { target: { value: 'Chip' } });
    expect(create().getAttribute('aria-disabled')).toBeNull();
  });

  it('标题框里按一次 Ctrl+Enter 只建一个项目（标题框和弹窗都接到这次按键）', async () => {
    let resolve!: (v: unknown) => void;
    api.post.mockReturnValue(new Promise((r) => (resolve = r)));
    open();
    const title = screen.getByLabelText('field.title');
    fireEvent.change(title, { target: { value: 'Chip' } });
    fireEvent.keyDown(title, { key: 'Enter', ctrlKey: true });
    await act(async () => resolve({ id: 'p9' }));
    expect(api.post).toHaveBeenCalledTimes(1);
  });
});

describe('CreateProjectDialog with a local folder', () => {
  it('本机文件夹还在上传时「创建」不可点，传完才能建，建出来的共享文件夹带着这份内容', async () => {
    let finish!: (v: unknown) => void;
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      platform: 'linux',
      showOpenDirectoryDialog: vi.fn(async () => ({ canceled: false, path: '/work/chip' })),
      team: { uploadFolder: vi.fn(() => new Promise((r) => (finish = r))) },
    };
    open();
    fireEvent.change(screen.getByLabelText('field.title'), { target: { value: 'Chip' } });
    fireEvent.pointerDown(screen.getByRole('button', { name: 'create.moreProperties' }), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'resource.add' }));
    fireEvent.click(await screen.findByText('resource.pickFolder'));
    await waitFor(() => expect(create().disabled).toBe(true));
    await act(async () => finish({ blob: { id: 'tblob_1', filename: 'chip.zip' }, skippedDirs: [] }));
    await waitFor(() => expect(create().disabled).toBe(false));
    fireEvent.click(create());
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/spaces/s1/projects', expect.objectContaining({
      resources: [expect.objectContaining({ ref: expect.objectContaining({ source: 'shared', blob_id: 'tblob_1' }) })],
    })));
  });
});
