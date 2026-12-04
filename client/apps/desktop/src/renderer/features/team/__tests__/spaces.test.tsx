// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, MemoryRouter, RouterProvider } from 'react-router-dom';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Tooltip } from '@/components/ui/tooltip';

import { teamQueryClient } from '../query/client';
const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn() }));
const confirm = vi.hoisted(() => vi.fn(async () => true));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'zh-CN' } }),
}));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'awb:alice' } }) }));
vi.mock('../useTeamMe', () => ({ useTeamMe: () => ({ id: 'u-alice', username: 'alice', display_name: 'alice' }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm }) }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../events', () => ({ useTeamEvents: () => {} }));
vi.mock('../nav', () => ({ useTeamSpaceId: () => 's1' }));
vi.mock('../api', async (orig) => ({ ...(await orig<typeof import('../api')>()), teamApi: api }));

import { TeamApiError } from '../api';
import { IssueCatalogProvider } from '../issues/catalog';
import { GeneralSettings } from '../pages/settings/GeneralSettings';
import { LabelsSettings } from '../pages/settings/LabelsSettings';
import { MembersSettings } from '../pages/settings/MembersSettings';
import { SettingsActionsSlot } from '../pages/settings/SettingsLayout';
import { PropertiesSettings } from '../pages/settings/PropertiesSettings';
import { SpaceFields, useSpaceDraft } from '../spaces/SpaceFields';
import { nameToSlug, normalizePrefix, prefixFromSlug, slugDropsChars } from '../spaces/spaceForm';

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const SPACE = {
  id: 's1', name: 'Chip', slug: 'chip', description: '', context: '', icon: '', issue_prefix: 'CHIP', settings: {},
};
const member = (username: string, role: string) => ({
  space_id: 's1', user_id: `u-${username}`, username, display_name: username.toUpperCase(), role, kind: 'human',
  created_at: '2026-10-01T00:00:00Z',
});

function serve(role: string, members = [member('alice', role)], candidates: unknown[] = [], shareLinks: unknown[] = []) {
  api.get.mockImplementation(async (path: string) => {
    if (path === '/team/v1/spaces/s1') return { ...SPACE, role };
    if (path === '/team/v1/spaces/s1/share-links') return shareLinks;
    if (path === '/team/v1/spaces/s1/members') return members;
    if (path.startsWith('/team/v1/spaces/s1/candidates')) return candidates;
    throw new Error(`unexpected ${path}`);
  });
}

/** 成员页连同页头操作的挂载点（设置页页头右侧）一起渲染 */
function renderMembers() {
  function Host() {
    const [slot, setSlot] = useState<HTMLDivElement | null>(null);
    return (
      <Tooltip.Provider>
        <div ref={setSlot} />
        <SettingsActionsSlot.Provider value={slot}>
          <IssueCatalogProvider spaceId="s1"><MembersSettings /></IssueCatalogProvider>
        </SettingsActionsSlot.Provider>
      </Tooltip.Provider>
    );
  }
  return render(<Host />);
}

function openMenu(name: string) {
  const trigger = screen.getByRole('button', { name });
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: 'mouse' });
  if (trigger.getAttribute('aria-expanded') !== 'true') fireEvent.keyDown(trigger, { key: 'Enter' });
}

beforeEach(() => {
  teamQueryClient.clear();
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  Element.prototype.scrollIntoView ??= () => {};
  for (const fn of Object.values(api)) fn.mockReset();
  confirm.mockClear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('space form rules', () => {
  it('derives slug and prefix like the server', () => {
    expect(nameToSlug('  Acme Eng!! 2 ')).toBe('acme-eng-2');
    // 中文名转拼音（整段转，多音字看上下文），日韩名称不转
    expect(nameToSlug('芯片组')).toBe('xinpianzu');
    expect(nameToSlug('长沙组')).toBe('changshazu');
    expect(nameToSlug('芯片 Team')).toBe('xinpian-team');
    expect(nameToSlug('東京チーム')).toBe('');
    expect(nameToSlug('東京支社', 'ja')).toBe('');
    expect(nameToSlug('東京支社', 'zh-CN')).toBe('dongjingzhishe');
    expect(slugDropsChars('芯片 Team', 'zh-CN')).toBe(false);
    expect(slugDropsChars('チーム Team', 'zh-CN')).toBe(true);
    expect(prefixFromSlug('front-end')).toBe('FRON');
    expect(normalizePrefix('ab-c123456789x')).toBe('ABC1234567');
  });
});

/** 新建团队空间页里的空间字段 + 一个「创建」按钮 */
function SpaceForm({ onCreated = () => {} }: { onCreated?: (space: unknown) => void }) {
  const draft = useSpaceDraft();
  return (
    <>
      <SpaceFields draft={draft} />
      {draft.formError && <p>{draft.formError}</p>}
      <button type="button" disabled={!draft.valid} onClick={() => void draft.create().then((s) => s && onCreated(s))}>
        create
      </button>
    </>
  );
}

describe('SpaceFields', () => {
  it('fills slug and prefix from the name and creates the space', async () => {
    const onCreated = vi.fn();
    api.post.mockResolvedValue({ id: 'new', name: 'Acme Eng', slug: 'acme-eng', role: 'owner' });
    render(<SpaceForm onCreated={onCreated} />);
    expect(screen.getByText('create.addressAuto')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('create.name'), { target: { value: 'Acme Eng' } });
    // URL 和前缀平时收成名称下面一行，点「修改」才展开
    expect(screen.getByText('create.address')).toBeTruthy();
    expect(screen.queryByLabelText('create.slug')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'create.editAddress' }));
    expect(screen.getByLabelText('create.slug')).toHaveProperty('value', 'acme-eng');
    expect(screen.getByLabelText('create.prefix')).toHaveProperty('value', 'ACME');
    fireEvent.change(screen.getByLabelText('create.prefix'), { target: { value: 'ae-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'create' }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ id: 'new' })));
    expect(api.post).toHaveBeenCalledWith('/team/v1/spaces', { name: 'Acme Eng', slug: 'acme-eng', issue_prefix: 'AE1' });
  });

  it('opens the URL field to show the slug error from the server', async () => {
    api.post.mockRejectedValue(new TeamApiError('taken', 'team_slug_taken', 409));
    render(<SpaceForm />);
    fireEvent.change(screen.getByLabelText('create.name'), { target: { value: 'Acme' } });
    fireEvent.click(screen.getByRole('button', { name: 'create' }));
    expect(await screen.findByText('errors.team_slug_taken')).toBeTruthy();
  });

  it('turns a Chinese name into pinyin for the URL and only asks to check it when characters were dropped, until the URL is edited', () => {
    render(<SpaceForm />);
    fireEvent.change(screen.getByLabelText('create.name'), { target: { value: 'Acme' } });
    expect(screen.queryByText('create.slugNeedsReview')).toBeNull();
    fireEvent.change(screen.getByLabelText('create.name'), { target: { value: '芯片 Space' } });
    expect(screen.queryByLabelText('create.slug')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'create.editAddress' }));
    expect(screen.getByLabelText('create.slug')).toHaveProperty('value', 'xinpian-space');
    expect(screen.queryByText('create.slugNeedsReview')).toBeNull();
    // 丢了字符：提醒确认 URL，改过之后提示消失、输入框留着
    fireEvent.change(screen.getByLabelText('create.name'), { target: { value: 'チーム Space' } });
    expect(screen.getByLabelText('create.slug')).toHaveProperty('value', 'space');
    expect(screen.getByText('create.slugNeedsReview')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('create.slug'), { target: { value: 'chip-space' } });
    expect(screen.queryByText('create.slugNeedsReview')).toBeNull();
    expect(screen.getByLabelText('create.slug')).toHaveProperty('value', 'chip-space');
  });

  it('opens the URL field by itself when characters were dropped and keeps it open after editing', () => {
    render(<SpaceForm />);
    fireEvent.change(screen.getByLabelText('create.name'), { target: { value: 'チーム Space' } });
    expect(screen.getByText('create.slugNeedsReview')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('create.slug'), { target: { value: 'chip-space' } });
    expect(screen.queryByText('create.slugNeedsReview')).toBeNull();
    expect(screen.getByLabelText('create.slug')).toHaveProperty('value', 'chip-space');
  });

  it('rejects a malformed slug before submitting', () => {
    render(<SpaceForm />);
    fireEvent.change(screen.getByLabelText('create.name'), { target: { value: 'Acme' } });
    fireEvent.click(screen.getByRole('button', { name: 'create.editAddress' }));
    fireEvent.change(screen.getByLabelText('create.slug'), { target: { value: 'bad--slug' } });
    expect(screen.getByText('errors.team_slug_invalid')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'create' })).toHaveProperty('disabled', true);
  });
});

describe('GeneralSettings', () => {
  const renderIt = () => {
    const router = createMemoryRouter([
      { path: '/', element: <GeneralSettings /> },
      { path: '/elsewhere', element: <p>elsewhere</p> },
      { path: '/cc-agent', element: <p>solo</p> },
    ]);
    render(<RouterProvider router={router} />);
    return router;
  };

  it('is read-only for a member and hides delete', async () => {
    serve('member');
    renderIt();
    expect(await screen.findByLabelText('general.name')).toHaveProperty('disabled', true);
    expect(screen.queryByRole('button', { name: 'general.deleteButton' })).toBeNull();
    expect(screen.getByRole('button', { name: 'general.leaveButton' })).toHaveProperty('disabled', false);
  });

  it('a sole owner cannot leave', async () => {
    serve('owner');
    renderIt();
    expect(await screen.findByText('general.leaveSoleOwner')).toBeTruthy();
    const leave = screen.getByRole('button', { name: 'general.leaveButton' });
    expect(leave).toHaveProperty('disabled', true);
    // 灰底灰字，悬停写原因
    expect(leave.className).toContain('[--button-face-bg:var(--surface-chip)]');
    // 禁用的按钮收不到悬停，提示挂在外层的 span 上
    fireEvent.focus(leave.parentElement!);
    expect((await screen.findByRole('tooltip')).textContent).toBe('general.leaveSoleOwner');
  });

  it('the prefix is read-only and changes only after confirming in the dialog', async () => {
    serve('owner');
    let prefix = 'CHIP';
    const base = api.get.getMockImplementation()!;
    api.get.mockImplementation(async (path: string) =>
      path === '/team/v1/spaces/s1' ? { ...SPACE, role: 'owner', issue_prefix: prefix } : base(path));
    api.patch.mockImplementation(async (_path: string, body: { issue_prefix?: string }) => {
      if (body.issue_prefix) prefix = body.issue_prefix;
      return {};
    });
    renderIt();
    // 平时只读：页面上没有前缀输入框
    expect(await screen.findByText('CHIP')).toBeTruthy();
    expect(screen.queryByLabelText('general.prefixNew')).toBeNull();
    // 正在敲的名称（还没离开输入框）不会被改前缀后的刷新冲掉
    fireEvent.change(screen.getByLabelText('general.name'), { target: { value: 'Chip 2' } });

    fireEvent.click(screen.getByRole('button', { name: 'general.prefixChange' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('general.prefixDialogDesc')).toBeTruthy();
    expect(within(dialog).getByText('general.prefixWarning')).toBeTruthy();
    const input = within(dialog).getByLabelText('general.prefixNew') as HTMLInputElement;
    // 没改不能确认
    expect(within(dialog).getByRole('button', { name: 'general.prefixConfirm' })).toHaveProperty('disabled', true);
    fireEvent.change(input, { target: { value: 'ne-w' } });
    expect(input.value).toBe('NEW');
    expect(within(dialog).getByText('CHIP-123')).toBeTruthy();
    expect(within(dialog).getByText('NEW-123')).toBeTruthy();
    expect(api.patch).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole('button', { name: 'general.prefixConfirm' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/spaces/s1', { issue_prefix: 'NEW' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(await screen.findByText('NEW')).toBeTruthy();
    expect((screen.getByLabelText('general.name') as HTMLInputElement).value).toBe('Chip 2');
  });

  it('cancelling the prefix dialog changes nothing; a member gets no change button', async () => {
    serve('owner');
    renderIt();
    fireEvent.click(await screen.findByRole('button', { name: 'general.prefixChange' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('general.prefixNew'), { target: { value: 'zz' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'common.cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.patch).not.toHaveBeenCalled();
    cleanup();
    teamQueryClient.clear(); // 缓存不随卸载丢：换成成员身份重新进入
    serve('member');
    renderIt();
    expect(await screen.findByText('CHIP')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'general.prefixChange' })).toBeNull();
  });

  it('copies the read-only URL slug', async () => {
    serve('member');
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    renderIt();
    fireEvent.click(await screen.findByRole('button', { name: 'general.copySlug' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('chip'));
  });

  it('copying the slug says so, and a failed copy says that instead', async () => {
    serve('member');
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    const { toast } = await import('@/lib/toast');
    renderIt();
    fireEvent.click(await screen.findByRole('button', { name: 'general.copySlug' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('general.slugCopied'));
    writeText.mockRejectedValueOnce(new Error('denied'));
    fireEvent.click(screen.getByRole('button', { name: 'general.copySlug' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('general.copyFailed'));
  });

  it('picks an emoji icon from the avatar popover and saves it right away', async () => {
    serve('owner');
    api.patch.mockResolvedValue({});
    renderIt();
    expect(await screen.findByLabelText('general.name')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'general.save' })).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'avatar.change' }));
    fireEvent.click(await screen.findByRole('button', { name: '🚀' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/spaces/s1', { icon: '🚀' }));
  });

  it('saves a field when leaving it, sends only what changed, and does nothing if it did not change', async () => {
    serve('owner');
    api.patch.mockResolvedValue({});
    renderIt();
    const description = await screen.findByLabelText('general.description');
    fireEvent.blur(description);
    expect(api.patch).not.toHaveBeenCalled();
    fireEvent.change(description, { target: { value: 'what we do' } });
    expect(api.patch).not.toHaveBeenCalled(); // 敲的过程中不存
    fireEvent.blur(description);
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/spaces/s1', { description: 'what we do' }));
    fireEvent.change(screen.getByLabelText('general.context'), { target: { value: 'ctx' } });
    fireEvent.blur(screen.getByLabelText('general.context'));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/spaces/s1', { context: 'ctx' }));
  });

  it('Enter in the name saves it trimmed; an emptied name goes back to the original instead of saving', async () => {
    serve('owner');
    api.patch.mockResolvedValue({});
    renderIt();
    const name = (await screen.findByLabelText('general.name')) as HTMLInputElement;
    name.focus();
    fireEvent.change(name, { target: { value: '  Chip 2 ' } });
    fireEvent.keyDown(name, { key: 'Enter' });
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/spaces/s1', { name: 'Chip 2' }));
    api.patch.mockClear();
    fireEvent.change(name, { target: { value: '   ' } });
    fireEvent.blur(name);
    await waitFor(() => expect(name.value).toBe('Chip'));
    expect(api.patch).not.toHaveBeenCalled();
  });

  it('a failed save puts the field back to the server value', async () => {
    serve('owner');
    api.patch.mockRejectedValue(new Error('boom'));
    renderIt();
    const description = (await screen.findByLabelText('general.description')) as HTMLTextAreaElement;
    fireEvent.change(description, { target: { value: 'lost' } });
    fireEvent.blur(description);
    await waitFor(() => expect(api.patch).toHaveBeenCalled());
    await waitFor(() => expect(description.value).toBe(''));
  });

  it('delete asks for the name to be typed', async () => {
    serve('owner', [member('alice', 'owner'), member('bob', 'owner')]);
    api.del.mockResolvedValue({});
    renderIt();
    fireEvent.click(await screen.findByRole('button', { name: 'general.deleteButton' }));
    await waitFor(() => expect(api.del).toHaveBeenCalledWith('/team/v1/spaces/s1'));
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({
      requireTypedConfirmation: expect.objectContaining({ expected: 'Chip' }),
    }));
  });
});

describe('MembersSettings', () => {
  it('admin manages members but not owners or themselves', async () => {
    serve('admin', [member('owner1', 'owner'), member('alice', 'admin'), member('bob', 'member')]);
    api.patch.mockResolvedValue({});
    renderMembers();
    expect(await screen.findByText('BOB')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'members.actions' })).toBeTruthy();
    // 只有 bob 那行有菜单：owner 归 owner 管，自己那行不给
    expect(screen.getAllByRole('button', { name: 'members.actions' })).toHaveLength(1);
    expect(screen.getByText('members.you')).toBeTruthy();
    openMenu('members.actions');
    // 每个角色一项：图标 + 名字 + 说明，当前角色（成员）打勾；admin 菜单里没有「所有者」
    const items = (await screen.findAllByRole('menuitem')).map((el) => el.textContent);
    expect(items).toEqual(['roles.adminmembers.roleDesc.admin', 'roles.membermembers.roleDesc.member', 'roles.guestmembers.roleDesc.guest', 'members.remove']);
    expect(screen.getByText('members.changeRole')).toBeTruthy();
    fireEvent.click(screen.getAllByRole('menuitem')[1]);
    expect(api.patch).not.toHaveBeenCalled(); // 点当前角色只收起菜单
    openMenu('members.actions');
    fireEvent.click((await screen.findAllByRole('menuitem'))[0]);
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/spaces/s1/members/u-bob', { role: 'admin' }));
  });

  it('滚到底后接着显示下一页候选人', async () => {
    serve('owner', undefined, [member('bob', 'member')]);
    const firstPage = api.get.getMockImplementation()!;
    api.get.mockImplementation(async (path: string) => {
      if (path.endsWith('after=bob')) return [member('cara', 'member')];
      if (path.endsWith('after=cara')) return [];
      return firstPage(path);
    });
    renderMembers();
    fireEvent.click(await screen.findByRole('button', { name: 'members.addTitle' }));
    const dialog = within(await screen.findByRole('dialog'));
    await dialog.findByText('BOB');
    fireEvent.scroll(dialog.getByRole('list'));
    expect(await dialog.findByText('CARA')).toBeTruthy();
    expect(dialog.getByText('BOB')).toBeTruthy();
    Object.defineProperty(dialog.getByRole('list'), 'clientHeight', { value: 256 });
    api.post.mockResolvedValue({});
    fireEvent.click(dialog.getAllByRole('button', { name: 'members.add' })[0]);
    await waitFor(() => expect(api.get).toHaveBeenCalledWith('/team/v1/spaces/s1/candidates?q=&after=cara'));
  });

  it('adds users from the dialog behind the header button and keeps it open', async () => {
    serve('owner', [member('alice', 'owner')], [
      { user_id: 'u-carol', username: 'carol', display_name: 'Carol' },
      { user_id: 'u-dave', username: 'dave', display_name: 'Dave' },
    ]);
    api.post.mockResolvedValue({});
    renderMembers();
    fireEvent.click(await screen.findByRole('button', { name: 'members.addTitle' }));
    const dialog = await screen.findByRole('dialog', { name: 'members.addTitle' });
    fireEvent.click(within(dialog).getAllByRole('button', { name: 'members.add' })[0]);
    await waitFor(() => expect(api.post).toHaveBeenCalledWith(
      '/team/v1/spaces/s1/members', { user_id: 'u-carol', role: 'member' }));
    // 加完弹窗还开着，接着加
    expect(screen.getByRole('dialog', { name: 'members.addTitle' })).toBe(dialog);
    expect(within(dialog).getByText('Dave')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'members.done' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('owner copies, regenerates and revokes the share link on its tab', async () => {
    const link = { id: 'tsl_1', code: 'c'.repeat(24), url: 'http://cp/team/join?code=' + 'c'.repeat(24), role: 'member',
      expires_at: null, use_count: 2, created_at: '2026-11-01T00:00:00Z' };
    serve('owner', [member('alice', 'owner')], [], [link]);
    api.post.mockResolvedValue({});
    api.del.mockResolvedValue({});
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    renderMembers();
    fireEvent.click(await screen.findByRole('tab', { name: /shareLinks\.title/ }));
    expect(await screen.findByText(link.url)).toBeTruthy();
    expect(screen.getByText('roles.member · shareLinks.uses · shareLinks.neverExpires')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'shareLinks.copy' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(link.url));
    // 已有链接时是「重新生成」，弹窗里说明旧链接会失效；默认成员、7 天
    fireEvent.click(screen.getByRole('button', { name: 'shareLinks.regenerate' }));
    const dialog = await screen.findByRole('dialog', { name: 'shareLinks.regenerateTitle' });
    expect(within(dialog).getByText('shareLinks.regenerateDesc')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'shareLinks.generate' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/spaces/s1/share-links', { role: 'member', expires_in: 168 }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'shareLinks.revoke' }));
    await waitFor(() => expect(api.del).toHaveBeenCalledWith('/team/v1/spaces/s1/share-links/tsl_1'));
  });

  it('without a link the tab says so and offers to generate one', async () => {
    serve('admin', [member('alice', 'admin')]);
    renderMembers();
    fireEvent.click(await screen.findByRole('tab', { name: /shareLinks\.title/ }));
    expect(await screen.findByText('shareLinks.empty')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'shareLinks.create' }));
    const dialog = await screen.findByRole('dialog', { name: 'shareLinks.createTitle' });
    expect(within(dialog).queryByText('shareLinks.regenerateDesc')).toBeNull();
  });

  it('a plain member does not see share links', async () => {
    serve('member', [member('owner1', 'owner'), member('alice', 'member')]);
    renderMembers();
    expect(await screen.findByText('ALICE')).toBeTruthy();
    expect(screen.queryByRole('tab', { name: /shareLinks\.title/ })).toBeNull();
    expect(api.get).not.toHaveBeenCalledWith('/team/v1/spaces/s1/share-links');
  });

  it('filters the roster by name or username', async () => {
    serve('member', [member('owner1', 'owner'), member('alice', 'member'), member('bob', 'member')]);
    renderMembers();
    expect(await screen.findByText('BOB')).toBeTruthy();
    const search = screen.getByLabelText('members.filterPlaceholder');
    fireEvent.change(search, { target: { value: ' Bo ' } });
    expect(screen.queryByText('OWNER1')).toBeNull();
    expect(screen.getByText('BOB')).toBeTruthy();
    fireEvent.change(search, { target: { value: 'nobody' } });
    expect(screen.getByText('members.noMatches')).toBeTruthy();
    expect(screen.getByRole('tab', { name: /members\.tab/ })).toBeTruthy();
    // 清空搜索，名册回来
    fireEvent.change(search, { target: { value: '' } });
    expect(await screen.findByText('OWNER1')).toBeTruthy();
    expect(screen.queryByText('members.noMatches')).toBeNull();
  });

  it('a member sees the roster read-only', async () => {
    serve('member', [member('owner1', 'owner'), member('alice', 'member')]);
    renderMembers();
    expect(await screen.findByText('ALICE')).toBeTruthy();
    expect(screen.queryByText(/@alice/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'members.addTitle' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'members.actions' })).toBeNull();
  });
});

describe('LabelsSettings', () => {
  const issueLabels = [{ id: 'l1', name: 'bug', color: '#ef4444', description: '缺陷', updated_at: '2026-10-01T00:00:00Z' }];
  const skillLabels = [{ id: 'l2', name: 'infra', color: '#3b82f6', description: '', updated_at: '2026-10-01T00:00:00Z' }];
  beforeEach(() => {
    api.get.mockImplementation(async (path: string) => {
      if (path === '/team/v1/spaces/s1/labels?resource_type=issue') return issueLabels;
      if (path === '/team/v1/spaces/s1/labels?resource_type=skill') return skillLabels;
      throw new Error(`unexpected ${path}`);
    });
  });

  it('lists issue labels, switches to skill labels, and creates one in the current list', async () => {
    api.post.mockResolvedValue({});
    render(<MemoryRouter><LabelsSettings /></MemoryRouter>);
    expect(await screen.findByText('bug')).toBeTruthy();
    expect(screen.queryByText('infra')).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: /labels.scopes.skill/ }));
    expect(await screen.findByText('infra')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'labels.new' }));
    fireEvent.change(await screen.findByLabelText('labels.name'), { target: { value: ' ops ' } });
    fireEvent.click(screen.getByRole('button', { name: '#22c55e' }));
    fireEvent.click(screen.getByRole('button', { name: 'labels.create' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/spaces/s1/labels',
      { name: 'ops', description: '', color: '#22c55e', resource_type: 'skill' }));
  });

  it('opens the Skill label tab from the template install result', async () => {
    render(<MemoryRouter initialEntries={['/settings?space=s1&team=labels&resource_type=skill']}><LabelsSettings /></MemoryRouter>);
    expect(await screen.findByText('infra')).toBeTruthy();
    expect(screen.getByRole('tab', { name: /labels.scopes.skill/ }).getAttribute('aria-selected')).toBe('true');
  });

  it('renames and deletes a label from the row menu', async () => {
    api.patch.mockResolvedValue({});
    api.del.mockResolvedValue({});
    render(<MemoryRouter><LabelsSettings /></MemoryRouter>);
    await screen.findByText('bug');
    openMenu('labels.actions');
    fireEvent.click(await screen.findByRole('menuitem', { name: 'labels.edit' }));
    const name = await screen.findByLabelText('labels.name');
    expect(name).toHaveProperty('value', 'bug');
    fireEvent.change(name, { target: { value: 'defect' } });
    fireEvent.click(screen.getByRole('button', { name: 'labels.save' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/labels/l1',
      { name: 'defect', description: '缺陷', color: '#ef4444' }));

    openMenu('labels.actions');
    fireEvent.click(await screen.findByRole('menuitem', { name: 'labels.delete' }));
    await waitFor(() => expect(api.del).toHaveBeenCalledWith('/team/v1/labels/l1'));
    expect(confirm).toHaveBeenCalled();
  });

  it('right-clicking a label row opens the same menu as 「…」', async () => {
    render(<MemoryRouter><LabelsSettings /></MemoryRouter>);
    fireEvent.contextMenu(await screen.findByText('bug'), { clientX: 5, clientY: 5 });
    expect((await screen.findAllByRole('menuitem')).map((n) => n.textContent)).toEqual(['labels.edit', 'labels.delete']);
  });
});

describe('PropertiesSettings', () => {
  const props = [
    { id: 'p1', space_id: 's1', name: 'Severity', type: 'select', description: '', position: 1, archived_at: null,
      config: { options: [{ id: 'o1', name: 'High', color: '#ef4444' }] } },
    { id: 'p2', space_id: 's1', name: 'Old', type: 'text', description: '', position: 2, archived_at: '2026-10-01T00:00:00Z', config: {} },
  ];
  const serveProps = (role: string) => api.get.mockImplementation(async (path: string) => {
    if (path === '/team/v1/spaces/s1') return { ...SPACE, role };
    if (path === '/team/v1/spaces/s1/members') return [member('alice', role)];
    if (path === '/team/v1/spaces/s1/properties?include_archived=true') return props;
    throw new Error(`unexpected ${path}`);
  });

  it('an admin creates a select property with options; archived ones show on demand', async () => {
    serveProps('admin');
    api.post.mockResolvedValue({});
    render(<PropertiesSettings />);
    expect(await screen.findByText('Severity')).toBeTruthy();
    expect(screen.getByText('High')).toBeTruthy();
    expect(screen.queryByText('Old')).toBeNull();
    fireEvent.click(screen.getByRole('switch', { name: 'properties.showArchived' }));
    expect(screen.getByText('Old')).toBeTruthy();

    fireEvent.click(await screen.findByRole('button', { name: 'properties.new' }));
    fireEvent.change(await screen.findByLabelText('properties.name'), { target: { value: 'Env' } });
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'properties.type' }), { key: 'ArrowDown', code: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: 'properties.types.select' }));
    fireEvent.change(screen.getByLabelText('properties.optionName'), { target: { value: 'prod' } });
    fireEvent.click(screen.getByRole('button', { name: 'properties.create' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/spaces/s1/properties', {
      name: 'Env', description: '', type: 'select', config: { options: [{ name: 'prod', color: '#ef4444' }] },
    }));
  });

  it('an admin deletes a property after confirming', async () => {
    serveProps('admin');
    api.del.mockResolvedValue({ id: 'p1', deleted: true });
    render(<PropertiesSettings />);
    expect(await screen.findByText('Severity')).toBeTruthy();
    openMenu('properties.actions');
    fireEvent.click(await screen.findByRole('menuitem', { name: 'properties.delete' }));
    await waitFor(() => expect(api.del).toHaveBeenCalledWith('/team/v1/properties/p1'));
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'properties.deleteConfirmTitle' }));
  });

  it('a deleted property stays gone, even with 「显示已归档」 switched on', async () => {
    let deleted = false;
    api.get.mockImplementation(async (path: string) => {
      if (path === '/team/v1/spaces/s1') return { ...SPACE, role: 'admin' };
      if (path === '/team/v1/spaces/s1/members') return [member('alice', 'admin')];
      if (path === '/team/v1/spaces/s1/properties?include_archived=true') return deleted ? props.filter((p) => p.id !== 'p1') : props;
      throw new Error(`unexpected ${path}`);
    });
    api.del.mockImplementation(async () => {
      deleted = true;
      return { id: 'p1', deleted: true };
    });
    render(<PropertiesSettings />);
    expect(await screen.findByText('Severity')).toBeTruthy();
    openMenu('properties.actions');
    fireEvent.click(await screen.findByRole('menuitem', { name: 'properties.delete' }));
    await waitFor(() => expect(screen.queryByText('Severity')).toBeNull());
    fireEvent.click(screen.getByRole('switch', { name: 'properties.showArchived' }));
    expect(await screen.findByText('Old')).toBeTruthy();
    expect(screen.queryByText('Severity')).toBeNull();
  });

  it('a member sees the list read-only', async () => {
    serveProps('member');
    render(<PropertiesSettings />);
    expect(await screen.findByText('Severity')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'properties.new' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'properties.actions' })).toBeNull();
  });
});
