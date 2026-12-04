// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, RouterProvider, createMemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn(), upload: vi.fn() }));
const confirm = vi.hoisted(() => vi.fn(async () => true));
const confirmThree = vi.hoisted(() => vi.fn(async () => 'cancel'));
const navigate = vi.hoisted(() => vi.fn());

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'zh-CN' } }),
}));
vi.mock('react-router-dom', async (orig) => ({
  ...(await orig<typeof import('react-router-dom')>()),
  useNavigate: () => navigate,
}));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'awb:alice' } }) }));
vi.mock('../useTeamMe', () => ({ useTeamMe: () => ({ id: 'u-alice', username: 'alice', display_name: 'alice' }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm, confirmThree }) }));
// 真渲染器另有 skillPreview.test.tsx；这里只把 `[label](href)` 交给页面的 renderLink，看它接不接管
vi.mock('@/components/chat/MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content, renderLink }: { content: string; renderLink?: (href: string, children: string) => unknown }) => (
    <div>
      {content}
      {[...content.matchAll(/\[([^\]]+)\]\(([^)]+)\)/g)].map((m) => <span key={m[0]}>{renderLink?.(m[2], m[1]) as never}</span>)}
    </div>
  ),
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../events', () => ({ useTeamEvents: () => {} }));
vi.mock('../nav', async (orig) => ({ ...(await orig<typeof import('../nav')>()), useTeamSpaceId: () => 's1' }));
vi.mock('../api', async (orig) => ({ ...(await orig<typeof import('../api')>()), teamApi: api }));

import { TeamApiError } from '../api';
import { teamQueryClient } from '../query/client';
import { IssueCatalogProvider, SpaceCatalogProvider } from '../issues/catalog';
import { mockViewport } from './virtualViewport';
import { SkillDetailPage } from '../pages/SkillDetailPage';
import { SkillsPage } from '../pages/SkillsPage';
import { CreateSkillDialog } from '../skills/CreateSkillDialog';
import { EmployeeSkillsTab } from '../skills/EmployeeSkillsTab';
import { originSourceUrl, placeholderKey, skillErrorText, skillLinkTarget } from '../skills/skills';

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const SKILL = {
  id: 'sk1', space_id: 's1', name: 'review', description: 'Review code', origin: null, created_by: 'u-alice',
  created_by_name: 'Zoe', created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-02T00:00:00Z',
  employee_count: 2, can_manage: true,
};
const DETAIL = {
  ...SKILL, origin: { type: 'github', source_url: 'https://github.com/a/b' }, content: '# Review',
  files: [{ id: 'f1', path: 'refs/a.md', content: 'A', size: 1 }],
  employees: [{ id: 'e1', name: 'Eve', avatar: '', enabled: true, can_manage: true }],
};

beforeEach(() => {
  teamQueryClient.clear();
  mockViewport();
  Element.prototype.scrollIntoView ??= () => {};
  localStorage.clear();
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  Element.prototype.scrollIntoView ??= () => {};
  for (const fn of Object.values(api)) fn.mockReset();
  confirm.mockClear();
  confirmThree.mockReset();
  navigate.mockClear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('SkillsPage', () => {
  it('lists skills with source and attached count, filters, and opens a row', async () => {
    api.get.mockImplementation(async (path: string) => (path.includes('/employees')
      ? [{ id: 'e1', name: 'Eve', avatar: '', skills: [{ id: 'sk1' }] }, { id: 'e2', name: 'Bob', avatar: '', skills: [] }]
      : [SKILL, { ...SKILL, id: 'sk2', name: 'lint', description: '', employee_count: 0, origin: { type: 'runtime_local' } }]));
    render(<MemoryRouter><IssueCatalogProvider spaceId="s1"><SkillsPage /></IssueCatalogProvider></MemoryRouter>);
    expect(await screen.findByText('review')).toBeTruthy();
    expect(await screen.findByText('Eve')).toBeTruthy();  // 挂了它的数字员工写名字，没挂的写 0
    expect(screen.getByRole('cell', { name: '0' })).toBeTruthy();
    expect(api.get).toHaveBeenCalledWith('/team/v1/spaces/s1/skills');
    expect(screen.getByText('origin.manual')).toBeTruthy();
    expect(screen.getByText('origin.runtime_local')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('search'), { target: { value: 'lin' } });
    expect(screen.queryByText('review')).toBeNull();
    fireEvent.click(screen.getByText('lint'));
    expect(navigate).toHaveBeenCalledWith('/team/s1/skills/sk2');
  });

  const LIST = [
    { ...SKILL, labels: [{ id: 'l1', name: 'infra', color: '#111111' }] },
    { ...SKILL, id: 'sk2', name: 'lint', description: '', employee_count: 0, origin: { type: 'github', source_url: 'x' },
      updated_at: '2026-10-05T00:00:00Z', labels: [] },
  ];
  const STAFF = [
    { id: 'e1', name: 'Eve', avatar: '', engine: 'claude-code', can_manage: true, archived_at: null, skills: [{ id: 'sk1' }] },
    { id: 'e2', name: 'Bob', avatar: '', engine: 'codex', can_manage: true, archived_at: null, skills: [{ id: 'sk1' }, { id: 'sk2' }] },
    { id: 'e3', name: 'Zoe', avatar: '', engine: 'codex', can_manage: false, archived_at: null, skills: [] },
  ];
  const serveList = (skills: unknown[] = LIST) =>
    api.get.mockImplementation(async (path: string) => (path.includes('/employees') ? STAFF : skills));
  const names = () => screen.getAllByRole('row').slice(1).map((r) => within(r).getAllByRole('cell')[1].querySelector('span')?.textContent);

  it('filters by usage / source / employee / label and sorts (Multica skill-list-toolbar)', async () => {
    serveList();
    render(<MemoryRouter><IssueCatalogProvider spaceId="s1"><SkillsPage /></IssueCatalogProvider></MemoryRouter>);
    await screen.findByText('lint');
    // 默认按更新时间倒序
    expect(names()).toEqual(['lint', 'review']);
    fireEvent.click(screen.getByRole('button', { name: 'table.name' }));
    expect(names()).toEqual(['lint', 'review']);
    fireEvent.click(screen.getByRole('button', { name: 'table.name' }));
    expect(names()).toEqual(['review', 'lint']);

    fireEvent.keyDown(screen.getByRole('button', { name: 'list.filter' }), { key: 'Enter' });
    const panel = await screen.findByRole('menu', { name: 'list.filter' });
    expect(within(panel).getAllByRole('menuitem').map((b) => b.getAttribute('aria-label') ?? b.textContent)).toEqual(
      ['filter.usage', 'table.source', 'table.usedBy', 'table.createdBy', 'filter.labels']);
    fireEvent.click(within(panel).getByRole('menuitem', { name: 'filter.usage' }));
    fireEvent.click(await screen.findByRole('option', { name: /filter\.unused/ }));
    await waitFor(() => expect(names()).toEqual(['lint']));
    fireEvent.click(screen.getByRole('button', { name: 'list.clearFilters' }));
    await waitFor(() => expect(names()).toHaveLength(2));
    fireEvent.click(within(panel).getByRole('menuitem', { name: 'filter.labels' }));
    fireEvent.click(await screen.findByRole('option', { name: /infra/ }));
    await waitFor(() => expect(names()).toEqual(['review']));
  });

  it('batch attaches the selected skills to one employee (only the missing ones), skipping fully-attached employees', async () => {
    serveList();
    api.post.mockResolvedValue({});
    render(<MemoryRouter><IssueCatalogProvider spaceId="s1"><SkillsPage /></IssueCatalogProvider></MemoryRouter>);
    await screen.findByText('lint');
    fireEvent.click(screen.getByRole('checkbox', { name: 'table.selectAll' }));
    const trigger = within(screen.getByRole('toolbar')).getByRole('button', { name: 'detail.attachTo' });
    // hideWhenDetached 要量触发器与视口；jsdom 的默认 0×0 会把整张浮层判为不可见。
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue(new DOMRect(40, 40, 160, 32));
    vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(1200);
    vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(1000);
    fireEvent.click(trigger);
    const options = await screen.findAllByRole('option');
    // 只有能管的员工；Bob 两个都挂了不能选
    expect(options.map((o) => o.textContent?.startsWith('Eve') || o.textContent?.startsWith('Bob'))).toEqual([true, true]);
    expect((screen.getByRole('option', { name: /Bob/ }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('option', { name: /Eve/ }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/employees/e1/skills/add', { skill_ids: ['sk2'] }));
  });

  it('batch delete asks once and deletes one by one; disabled when any selected skill is not manageable', async () => {
    serveList([...LIST, { ...SKILL, id: 'sk3', name: 'theirs', can_manage: false, labels: [] }]);
    api.del.mockResolvedValue({});
    render(<MemoryRouter><IssueCatalogProvider spaceId="s1"><SkillsPage /></IssueCatalogProvider></MemoryRouter>);
    await screen.findByText('theirs');
    fireEvent.click(screen.getByRole('checkbox', { name: 'table.selectAll' }));
    const bar = screen.getByRole('toolbar');
    expect((within(bar).getByRole('button', { name: /detail\.delete/ }) as HTMLButtonElement).disabled).toBe(true);
    // 按更新时间倒序：lint、review、theirs
    fireEvent.click(screen.getAllByRole('checkbox', { name: 'table.select' })[2]);
    fireEvent.click(within(bar).getByRole('button', { name: /detail\.delete/ }));
    await waitFor(() => expect(api.del).toHaveBeenCalledTimes(2));
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'batch.deleteTitle', confirmVariant: 'destructive' }));
    expect(api.del.mock.calls.map((c) => c[0]).sort()).toEqual(['/team/v1/skills/sk1', '/team/v1/skills/sk2']);
  });

  it('row menu (hover ⋯ and right-click): attach to an employee and delete this row only, without opening it or touching the selection', async () => {
    serveList([...LIST, { ...SKILL, id: 'sk3', name: 'theirs', can_manage: false, labels: [] }]);
    api.del.mockResolvedValue({});
    api.post.mockResolvedValue({});
    render(<MemoryRouter><IssueCatalogProvider spaceId="s1"><SkillsPage /></IssueCatalogProvider></MemoryRouter>);
    await screen.findByText('theirs');
    // 不能管的那行没有删除
    const menus = screen.getAllByRole('button', { name: 'table.rowMenu' });
    fireEvent.pointerDown(menus[2], { button: 0, ctrlKey: false });
    expect(await screen.findByRole('menuitem', { name: /detail.attachTo/ })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: /detail.delete/ })).toBeNull();
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    // 能管的那行：删除只删这一行
    fireEvent.pointerDown(screen.getAllByRole('button', { name: 'table.rowMenu' })[1], { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole('menuitem', { name: /detail.delete/ }));
    await waitFor(() => expect(api.del).toHaveBeenCalledTimes(1));
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'batch.deleteTitle', confirmVariant: 'destructive' }));
    expect(navigate).not.toHaveBeenCalled();
  });

  it('来源名是外链：点它在系统浏览器打开、不触发整行跳转；不合格的地址只显示文字', async () => {
    const openExternal = vi.fn();
    Object.assign(window, { electronAPI: { openExternal } });
    api.get.mockImplementation(async (path: string) => (path.includes('/employees')
      ? []
      : [{ ...SKILL, origin: { type: 'github', source_url: 'https://github.com/a/b' } },
         { ...SKILL, id: 'sk2', name: 'lint', origin: { type: 'github', source_url: 'https://evil.example/github.com' } }]));
    render(<MemoryRouter><IssueCatalogProvider spaceId="s1"><SkillsPage /></IssueCatalogProvider></MemoryRouter>);
    await screen.findByText('review');
    const links = screen.getAllByRole('link', { name: 'origin.github' });
    expect(links).toHaveLength(1);
    // 键盘焦点才弹提示（指针交互后的焦点不弹，见 Tip / #8631）。
    fireEvent.keyDown(document, { key: 'Tab' });
    fireEvent.focus(links[0]);
    expect((await screen.findByRole('tooltip')).textContent).toBe('https://github.com/a/b');
    fireEvent.blur(links[0]);
    fireEvent.click(links[0]);
    expect(openExternal).toHaveBeenCalledWith('https://github.com/a/b');
    expect(navigate).not.toHaveBeenCalled();
  });

  it('originSourceUrl 只认主机和来源类型对得上的 http(s) 地址', () => {
    expect(originSourceUrl({ type: 'github', source_url: 'https://github.com/a/b' })).toBe('https://github.com/a/b');
    expect(originSourceUrl({ type: 'skills_sh', source_url: 'https://skills.sh/x' })).toBe('https://skills.sh/x');
    expect(originSourceUrl({ type: 'clawhub', source_url: 'https://clawhub.ai/x' })).toBe('https://clawhub.ai/x');
    expect(originSourceUrl({ type: 'github', source_url: 'https://skills.sh/x' })).toBeNull();
    expect(originSourceUrl({ type: 'github', source_url: 'javascript:alert(1)' })).toBeNull();
    expect(originSourceUrl({ type: 'github', source_url: 'not a url' })).toBeNull();
    expect(originSourceUrl({ type: 'runtime_local', source_url: 'https://github.com/a/b' })).toBeNull();
    expect(originSourceUrl(null)).toBeNull();
  });

  it('取失败：显示失败页和重试，不写空状态；重试成功后列出', async () => {
    let fail = true;
    api.get.mockImplementation(async (path: string) => {
      if (path.includes('/employees')) return [];
      if (fail) throw new TeamApiError('node busy', 'x', 500);
      return [SKILL];
    });
    render(<MemoryRouter><IssueCatalogProvider spaceId="s1"><SkillsPage /></IssueCatalogProvider></MemoryRouter>);
    expect(await screen.findByText('loadFailedTitle', {}, { timeout: 4000 })).toBeTruthy();
    expect(screen.queryByText('empty.title')).toBeNull();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'state.retry' }));
    expect(await screen.findByText('review')).toBeTruthy();
  });

  it('Skill 很多时只渲染可视区附近的行，列表高度仍按全部算', async () => {
    const many = Array.from({ length: 300 }, (_, i) => ({ ...SKILL, id: `sk${i}`, name: `skill-${String(i).padStart(3, '0')}` }));
    api.get.mockImplementation(async (path: string) => (path.includes('/employees') ? [] : many));
    render(<MemoryRouter><IssueCatalogProvider spaceId="s1"><SkillsPage /></IssueCatalogProvider></MemoryRouter>);
    await screen.findByText('skill-000');
    const rendered = screen.getAllByRole('row').length;
    expect(rendered).toBeGreaterThan(5);
    expect(rendered).toBeLessThan(60);  // 300 行里只渲染一小截
  });

  it('shows the empty state with a create button', async () => {
    api.get.mockResolvedValue([]);
    render(<MemoryRouter><IssueCatalogProvider spaceId="s1"><SkillsPage /></IssueCatalogProvider></MemoryRouter>);
    expect(await screen.findByText('empty.title')).toBeTruthy();
  });
});

describe('CreateSkillDialog', () => {
  it('creates a skill by hand', async () => {
    const onCreated = vi.fn();
    api.post.mockResolvedValue(DETAIL);
    render(<CreateSkillDialog open onOpenChange={() => {}} spaceId="s1" onCreated={onCreated} />);
    fireEvent.click(screen.getByText('create.manual.title'));
    expect((screen.getByLabelText('fields.content') as HTMLTextAreaElement).value).toBe('create.manual.template');
    fireEvent.change(screen.getByLabelText('fields.name'), { target: { value: ' review ' } });
    fireEvent.change(screen.getByLabelText('fields.content'), { target: { value: '# Do it' } });
    fireEvent.click(screen.getByText('create.manual.submit'));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(DETAIL));
    expect(api.post).toHaveBeenCalledWith('/team/v1/spaces/s1/skills', { name: 'review', description: '', content: '# Do it' });
  });

  it('名称超 128 字不静默截断：照实显示字数，超限给提示并禁用创建', async () => {
    api.post.mockResolvedValue(DETAIL);
    render(<CreateSkillDialog open onOpenChange={() => {}} spaceId="s1" onCreated={() => {}} />);
    fireEvent.click(screen.getByText('create.manual.title'));
    const name = screen.getByLabelText('fields.name') as HTMLInputElement;
    const submit = screen.getByText('create.manual.submit').closest('button') as HTMLButtonElement;
    fireEvent.change(name, { target: { value: 'r'.repeat(129) } });
    expect(name.value).toHaveLength(129);
    expect(name.getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByText('129 / 128')).toBeTruthy();
    expect(screen.getByText('fields.nameTooLong')).toBeTruthy();
    expect(submit.disabled).toBe(true);
    fireEvent.click(submit);
    expect(api.post).not.toHaveBeenCalled();
    fireEvent.change(name, { target: { value: 'r'.repeat(128) } });
    expect(screen.queryByText('fields.nameTooLong')).toBeNull();
    expect(submit.disabled).toBe(false);
  });

  it('puts a taken name under the name field and explains why Create is off', async () => {
    api.post.mockRejectedValueOnce(new TeamApiError('taken', 'team_skill_name_taken', 409, {}));
    render(<CreateSkillDialog open onOpenChange={() => {}} spaceId="s1" onCreated={() => {}} />);
    fireEvent.click(screen.getByText('create.manual.title'));
    const name = screen.getByLabelText('fields.name');
    fireEvent.change(name, { target: { value: 'review' } });
    fireEvent.click(screen.getByText('create.manual.submit'));
    await waitFor(() => expect(name.getAttribute('aria-invalid')).toBe('true'));
    expect(screen.getByText('errors.team_skill_name_taken').id).toBe(name.getAttribute('aria-describedby'));
    fireEvent.change(name, { target: { value: 'review-2' } });  // 改名就清掉
    expect(name.getAttribute('aria-invalid')).toBeNull();

    expect(screen.queryByText('create.manual.contentRequired')).toBeNull();
    fireEvent.change(screen.getByLabelText('fields.content'), { target: { value: '  ' } });
    expect(screen.getByText('create.manual.contentRequired')).toBeTruthy();
    expect((screen.getByText('create.manual.submit').closest('button') as HTMLButtonElement).disabled).toBe(true);
  });

  it('offers overwrite / rename / skip on a name conflict and retries with the choice', async () => {
    const onCreated = vi.fn();
    api.post
      .mockRejectedValueOnce(new TeamApiError('taken', 'team_skill_name_taken', 409,
        { existing_skill: { id: 'sk1', name: 'review', can_overwrite: false } }))
      .mockResolvedValueOnce({ status: 'created', skill: { ...DETAIL, name: 'review-2' } });
    render(<CreateSkillDialog open onOpenChange={() => {}} spaceId="s1" onCreated={onCreated} />);
    fireEvent.click(screen.getByText('create.url.title'));
    fireEvent.change(screen.getByLabelText('create.url.label'), { target: { value: 'https://skills.sh/a/b/review' } });
    fireEvent.click(screen.getByText('create.url.submit'));
    expect(await screen.findByText('import.conflict')).toBeTruthy();
    expect(screen.queryByText('import.overwrite')).toBeNull();  // 不是创建者不给覆盖
    fireEvent.click(screen.getByText('import.rename'));
    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    expect(api.post).toHaveBeenLastCalledWith('/team/v1/spaces/s1/skills/import',
      { url: 'https://skills.sh/a/b/review', on_conflict: 'rename' });
  });

  it('imports a local folder zipped by main', async () => {
    const onCreated = vi.fn();
    const uploadFolder = vi.fn(async () => ({ blob: { id: 'tblob_1', filename: 'my-skill.zip' }, skippedDirs: [] }));
    vi.stubGlobal('electronAPI', {
      showOpenDirectoryDialog: vi.fn(async () => ({ canceled: false, paths: ['C:\\work\\my-skill'] })),
      team: { uploadFolder },
    });
    api.post.mockResolvedValue({ status: 'created', skill: DETAIL });
    render(<CreateSkillDialog open onOpenChange={() => {}} spaceId="s1" onCreated={onCreated} />);
    fireEvent.click(screen.getByText('create.local.title'));
    fireEvent.click(screen.getByText('create.local.chooseFolder'));
    expect(await screen.findByText('my-skill')).toBeTruthy();
    expect(uploadFolder).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('create.local.submit'));
    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    expect(uploadFolder).toHaveBeenCalledWith('s1', 'C:\\work\\my-skill');
    expect(api.post).toHaveBeenCalledWith('/team/v1/spaces/s1/skills/import', { blob_id: 'tblob_1', on_conflict: 'fail' });
  });

  it('copies several skills from this computer, with select-all and one choice for all name conflicts', async () => {
    const onCreated = vi.fn();
    const onOpenChange = vi.fn();
    const uploadFolder = vi.fn(async (_space: string, folder: string) => ({ blob: { id: `blob-${folder}` }, skippedDirs: [] }));
    vi.stubGlobal('electronAPI', {
      awb: { listLocalPackages: vi.fn(async () => [
        { name: 'alpha', description: 'A', path: 'a', source: '~/.agents/skills' },
        { name: 'beta', description: '', path: 'b', source: '~/.claude/skills' },
        { name: 'gamma', description: '', path: 'c', source: 'Codex skills' },
      ]) },
      team: { uploadFolder },
    });
    const taken = (name: string) => new TeamApiError('taken', 'team_skill_name_taken', 409,
      { existing_skill: { id: `old-${name}`, name, can_overwrite: true } });
    api.post
      .mockResolvedValueOnce({ status: 'created', skill: { ...DETAIL, name: 'alpha' } })
      .mockRejectedValueOnce(taken('beta'))
      .mockRejectedValueOnce(taken('gamma'))
      .mockResolvedValueOnce({ status: 'updated', skill: { ...DETAIL, name: 'beta' } })
      .mockResolvedValueOnce({ status: 'updated', skill: { ...DETAIL, name: 'gamma' } });
    render(<CreateSkillDialog open onOpenChange={onOpenChange} spaceId="s1" onCreated={onCreated} />);
    fireEvent.click(screen.getByText('create.machine.title'));
    await screen.findByText('alpha');
    fireEvent.click(screen.getByText('copy.selectAll'));
    expect(screen.getAllByRole('checkbox').every((c) => (c as HTMLInputElement).checked)).toBe(true);
    fireEvent.click(screen.getByText('copy.submitMany'));
    expect(await screen.findByText('copy.conflict')).toBeTruthy();
    fireEvent.click(screen.getByText('copy.overwriteAll'));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(onCreated).not.toHaveBeenCalled();  // 一次复制了好几个就留在列表页
    expect(uploadFolder).toHaveBeenCalledTimes(3);  // 覆盖时复用已上传的 blob
    expect(api.post).toHaveBeenLastCalledWith('/team/v1/spaces/s1/skills/import', { blob_id: 'blob-c', on_conflict: 'overwrite' });
  });

  it('skips all conflicts at once and keeps going with the rest', async () => {
    const onOpenChange = vi.fn();
    vi.stubGlobal('electronAPI', {
      awb: { listLocalPackages: vi.fn(async () => [
        { name: 'alpha', description: '', path: 'a', source: '~/.agents/skills' },
        { name: 'beta', description: '', path: 'b', source: '~/.agents/skills' },
      ]) },
      team: { uploadFolder: vi.fn(async () => ({ blob: { id: 'blob' }, skippedDirs: [] })) },
    });
    api.post
      .mockRejectedValueOnce(new TeamApiError('taken', 'team_skill_name_taken', 409,
        { existing_skill: { id: 'x', name: 'alpha', can_overwrite: false } }))
      .mockResolvedValueOnce({ status: 'created', skill: { ...DETAIL, name: 'beta' } });
    render(<CreateSkillDialog open onOpenChange={onOpenChange} spaceId="s1" onCreated={() => {}} />);
    fireEvent.click(screen.getByText('create.machine.title'));
    fireEvent.click(await screen.findByText('alpha'));
    fireEvent.click(screen.getByText('beta'));
    fireEvent.click(screen.getByText('copy.submitMany'));
    expect(await screen.findByText('copy.overwriteHint')).toBeTruthy();
    expect(screen.queryByText('copy.overwriteAll')).toBeNull();  // 有不是自己建的就不给全部覆盖
    fireEvent.click(screen.getByText('copy.skipAll'));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(api.post).toHaveBeenCalledTimes(2);
  });

  it('copies from a workspace of an employee I own', async () => {
    const onCreated = vi.fn();
    api.get.mockImplementation(async (path: string) => {
      if (path === '/team/v1/spaces/s1') return { id: 's1', role: 'member' };
      if (path === '/team/v1/spaces/s1/members') return [{ user_id: 'u-alice', username: 'alice' }];
      if (path === '/team/v1/spaces/s1/employees?include_archived=true') return [
        { id: 'e1', name: 'Mine', owner_id: 'u-alice' }, { id: 'e2', name: 'Theirs', owner_id: 'u-bob' }];
      if (path === '/team/v1/employees/e1/local-skills') return [
        { name: 'notes', description: 'N', provider: 'claude', path: '.claude/skills/notes' }];
      throw new Error(`unexpected ${path}`);
    });
    api.post.mockResolvedValue({ status: 'created', skill: DETAIL });
    render(<IssueCatalogProvider spaceId="s1"><CreateSkillDialog open onOpenChange={() => {}} spaceId="s1" onCreated={onCreated} /></IssueCatalogProvider>);
    fireEvent.click(screen.getByText('create.employee.title'));
    fireEvent.click(await screen.findByRole('button', { name: 'create.employee.employee' }));
    const mine = await screen.findByRole('option', { name: 'Mine' });
    expect(screen.queryByRole('option', { name: 'Theirs' })).toBeNull();
    fireEvent.click(mine);
    await screen.findByText('notes');
    fireEvent.click(screen.getByText('notes'));
    fireEvent.click(screen.getByText('create.employee.submit'));
    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    expect(api.post).toHaveBeenCalledWith('/team/v1/spaces/s1/skills/import-local',
      { employee_id: 'e1', path: '.claude/skills/notes', on_conflict: 'fail' });
  });

  it('copies from my Solo without picking anyone', async () => {
    const onCreated = vi.fn();
    api.get.mockImplementation(async (path: string) => {
      if (path === '/team/v1/me/local-skills') return [
        { name: 'notes', description: 'N', provider: 'agents', path: '.agents/skills/notes' }];
      throw new Error(`unexpected ${path}`);
    });
    api.post.mockResolvedValue({ status: 'created', skill: DETAIL });
    render(<IssueCatalogProvider spaceId="s1"><CreateSkillDialog open onOpenChange={() => {}} spaceId="s1" onCreated={onCreated} /></IssueCatalogProvider>);
    fireEvent.click(screen.getByText('create.solo.title'));
    fireEvent.click(await screen.findByText('notes'));
    fireEvent.click(screen.getByText('create.solo.submit'));
    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    expect(api.post).toHaveBeenCalledWith('/team/v1/spaces/s1/skills/import-local',
      { mine: true, path: '.agents/skills/notes', on_conflict: 'fail' });
  });
});

describe('SkillDetailPage', () => {
  function renderDetail() {
    // 详情页用 useBlocker 拦「有没保存的修改就离开」，要数据路由
    const router = createMemoryRouter(
      [{ path: '/team/:spaceId/skills/:skillId', element: <SpaceCatalogProvider><SkillDetailPage /></SpaceCatalogProvider> }, { path: '*', element: <p>left</p> }],
      { initialEntries: ['/team/s1/skills/sk1'] },
    );
    render(<RouterProvider router={router} />);
    return router;
  }

  it('edits SKILL.md and a supporting file, and toggles an attached employee', async () => {
    api.get.mockImplementation(async (path: string) => (path === '/team/v1/skills/sk1' ? DETAIL : []));
    api.put.mockResolvedValue({ ...DETAIL, content: '# v2' });
    renderDetail();
    await screen.findByRole('radio', { name: 'detail.raw' });
    fireEvent.click(screen.getByRole('radio', { name: 'detail.raw' }));
    const editor = await screen.findByLabelText('SKILL.md');
    fireEvent.change(editor, { target: { value: '# v2' } });
    fireEvent.click(screen.getAllByText('detail.save')[0]);
    await waitFor(() => expect(api.put).toHaveBeenCalledWith('/team/v1/skills/sk1', { content: '# v2' }));

    fireEvent.click(screen.getByText('refs'));  // 目录收起再展开
    expect(screen.queryByTitle('refs/a.md')).toBeNull();
    fireEvent.click(screen.getByText('refs'));
    fireEvent.click(screen.getByTitle('refs/a.md'));
    fireEvent.click(await screen.findByRole('radio', { name: 'detail.raw' }));
    fireEvent.change(await screen.findByLabelText('refs/a.md'), { target: { value: 'B' } });
    fireEvent.click(screen.getAllByText('detail.save')[0]);
    await waitFor(() => expect(api.put).toHaveBeenCalledWith('/team/v1/skills/sk1/files', { path: 'refs/a.md', content: 'B' }));

    fireEvent.click(screen.getByRole('switch', { name: 'detail.enabledFor' }));
    await waitFor(() => expect(api.put).toHaveBeenCalledWith('/team/v1/employees/e1/skills/sk1/enabled', { enabled: false }));
    expect(screen.getByText('detail.refresh')).toBeTruthy();  // GitHub 来源可从来源更新
  });

  it('shows rendered Markdown first and guards unsaved edits on file switch and leaving', async () => {
    api.get.mockImplementation(async (path: string) => (path === '/team/v1/skills/sk1' ? DETAIL : []));
    api.put.mockResolvedValue({});
    const router = renderDetail();
    expect(await screen.findByText('# Review')).toBeTruthy();  // 默认是预览
    expect(screen.queryByLabelText('SKILL.md')).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: 'detail.raw' }));
    fireEvent.change(screen.getByLabelText('SKILL.md'), { target: { value: '# Draft' } });
    expect(screen.getByTitle('detail.unsaved')).toBeTruthy();  // 文件名后的 ●

    // 切文件：选「继续编辑」（次按钮 / Esc）留在原处，草稿还在
    confirmThree.mockResolvedValueOnce('cancel');
    fireEvent.click(screen.getByTitle('refs/a.md'));
    await waitFor(() => expect(confirmThree).toHaveBeenCalledTimes(1));
    expect(confirmThree).toHaveBeenCalledWith(expect.objectContaining({
      confirmText: 'unsaved.save', cancelText: 'unsaved.keep', tertiaryText: 'unsaved.discard', tertiaryTone: 'danger',
    }));
    expect((screen.getByLabelText('SKILL.md') as HTMLTextAreaElement).value).toBe('# Draft');
    expect(api.put).not.toHaveBeenCalled();

    // 离开页面：选「放弃修改」就走
    confirmThree.mockResolvedValueOnce('tertiary');
    await act(() => router.navigate('/elsewhere'));
    expect(await screen.findByText('left')).toBeTruthy();
  });

  it('saves the open file with Ctrl+S', async () => {
    api.get.mockImplementation(async (path: string) => (path === '/team/v1/skills/sk1' ? DETAIL : []));
    api.put.mockResolvedValue({ ...DETAIL, content: '# v3' });
    renderDetail();
    fireEvent.click(await screen.findByRole('radio', { name: 'detail.raw' }));
    fireEvent.change(screen.getByLabelText('SKILL.md'), { target: { value: '# v3' } });
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    await waitFor(() => expect(api.put).toHaveBeenCalledWith('/team/v1/skills/sk1', { content: '# v3' }));
    expect(await screen.findByRole('status')).toBeTruthy();  // 保存按钮旁的「✓ 已保存」
  });

  it('file tree row menu: edit opens the raw editor, rename patches the path, delete asks first; SKILL.md only has edit', async () => {
    let detail = { ...DETAIL, version: 3 };
    api.get.mockImplementation(async (path: string) => (path === '/team/v1/skills/sk1' ? detail : []));
    api.patch.mockImplementation(async () => {
      detail = { ...detail, version: 4, files: [{ ...detail.files[0], path: 'refs/b.md' }] };
      return { id: 'f1', path: 'refs/b.md', version: 4 };
    });
    api.del.mockResolvedValue({});
    renderDetail();
    const first = await screen.findAllByRole('button', { name: 'tree.actions' });
    fireEvent.pointerDown(first[0], { button: 0, ctrlKey: false });
    expect(await screen.findByRole('menuitem', { name: /tree.edit/ })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: /tree.rename/ })).toBeNull();
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });

    const triggers = await screen.findAllByRole('button', { name: 'tree.actions' });
    const fileMenu = triggers[triggers.length - 1];
    fireEvent.pointerDown(fileMenu, { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole('menuitem', { name: /tree.rename/ }));
    const input = await screen.findByLabelText('tree.renameLabel');
    fireEvent.change(input, { target: { value: 'refs/a.md/../x' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(await screen.findByText('tree.errInvalid')).toBeTruthy();
    expect(api.patch).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: 'refs/b.md' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/skills/sk1/files/f1', { path: 'refs/b.md', expected_version: 3 }));
    expect(await screen.findByTitle('refs/b.md')).toBeTruthy();

    const again = await screen.findAllByRole('button', { name: 'tree.actions' });
    fireEvent.pointerDown(again[again.length - 1], { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole('menuitem', { name: /tree.delete/ }));
    await waitFor(() => expect(api.del).toHaveBeenCalledWith('/team/v1/skills/sk1/files/f1?expected_version=4'));
  });

  it('is read-only for members who cannot manage it', async () => {
    api.get.mockImplementation(async (path: string) => (path === '/team/v1/skills/sk1'
      ? { ...DETAIL, can_manage: false, origin: null } : []));
    renderDetail();
    expect(await screen.findByText('# Review')).toBeTruthy();
    expect(screen.queryByText('detail.save')).toBeNull();
    expect(screen.queryByRole('button', { name: 'detail.delete' })).toBeNull();
    expect(screen.queryByText('detail.refresh')).toBeNull();
    expect(screen.getByText('Review code')).toBeTruthy();  // 描述照样显示，只是点不了
    expect(screen.queryByRole('button', { name: 'review' })).toBeNull();
  });

  it('saves and leaves from the unsaved-changes prompt', async () => {
    api.get.mockImplementation(async (path: string) => (path === '/team/v1/skills/sk1' ? DETAIL : []));
    api.put.mockResolvedValue({ ...DETAIL, content: '# Draft' });
    renderDetail();
    fireEvent.click(await screen.findByRole('radio', { name: 'detail.raw' }));
    fireEvent.change(screen.getByLabelText('SKILL.md'), { target: { value: '# Draft' } });
    confirmThree.mockResolvedValueOnce('confirm');  // 主按钮「保存并离开」
    fireEvent.click(screen.getByTitle('refs/a.md'));
    await waitFor(() => expect(api.put).toHaveBeenCalledWith('/team/v1/skills/sk1', { content: '# Draft' }));
    expect(await screen.findByText('A')).toBeTruthy();  // 存好后切到了支持文件
  });

  it('「保存并离开」后紧接着新建文件，带的是保存后的版本号，不会撞版本冲突', async () => {
    api.get.mockImplementation(async (path: string) => (path === '/team/v1/skills/sk1' ? { ...DETAIL, version: 3 } : []));
    api.put.mockImplementation(async (path: string) =>
      path === '/team/v1/skills/sk1' ? { ...DETAIL, version: 4, content: '# Draft' } : { version: 5 });
    renderDetail();
    fireEvent.click(await screen.findByRole('radio', { name: 'detail.raw' }));
    fireEvent.change(screen.getByLabelText('SKILL.md'), { target: { value: '# Draft' } });
    confirmThree.mockResolvedValueOnce('confirm');
    fireEvent.click(screen.getByRole('button', { name: 'detail.newFile' }));
    const input = screen.getByLabelText('detail.newFile', { selector: 'input' });
    fireEvent.change(input, { target: { value: 'notes.md' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(api.put).toHaveBeenCalledWith('/team/v1/skills/sk1/files', { path: 'notes.md', content: '', expected_version: 4 }));
  });

  it('renames and describes in place from the header, without fields in the side panel', async () => {
    const bare = { ...DETAIL, description: '' };
    api.get.mockImplementation(async (path: string) => (path === '/team/v1/skills/sk1' ? bare : []));
    api.put.mockImplementation(async (_path: string, body: Record<string, string>) => ({ ...bare, ...body }));
    renderDetail();
    const title = await screen.findByRole('button', { name: 'review' });
    expect(screen.queryByLabelText('fields.name')).toBeNull();  // 属性栏不再有常驻的名称 / 描述框
    expect(screen.queryByLabelText('fields.description')).toBeNull();

    fireEvent.click(title);
    const input = screen.getByLabelText('fields.name');
    fireEvent.change(input, { target: { value: ' review-v2 ' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(api.put).toHaveBeenCalledWith('/team/v1/skills/sk1', { name: 'review-v2', description: '' }));
    expect(await screen.findByRole('button', { name: 'review-v2' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'detail.addDescription' }));  // 空描述显示灰字「添加描述」
    const desc = screen.getByLabelText('fields.description');
    fireEvent.change(desc, { target: { value: 'Checks PRs' } });
    fireEvent.keyDown(desc, { key: 'Enter' });
    await waitFor(() => expect(api.put).toHaveBeenLastCalledWith('/team/v1/skills/sk1', { name: 'review-v2', description: 'Checks PRs' }));

    fireEvent.click(screen.getByRole('button', { name: 'review-v2' }));
    fireEvent.keyDown(screen.getByLabelText('fields.name'), { key: 'Escape' });  // Esc 放弃
    expect(api.put).toHaveBeenCalledTimes(2);
  });

  it('properties panel: version opens history, files counted, attach from the employee list, detach hides until hover', async () => {
    api.get.mockImplementation(async (path: string) => {
      if (path === '/team/v1/skills/sk1') return DETAIL;
      if (path === '/team/v1/spaces/s1/employees?include_archived=true') return [
        { id: 'e1', name: 'Eve', avatar: '', engine: 'claude', can_manage: true },
        { id: 'e2', name: 'Max', avatar: '', engine: 'codex', can_manage: true },
      ];
      return [];
    });
    api.post.mockResolvedValue({});
    api.del.mockResolvedValue({});
    renderDetail();
    const props = await screen.findByRole('region', { name: 'detail.properties' });
    // 标题区不再有元信息和「挂到数字员工」，挂载只在员工列表上
    expect(screen.queryByRole('button', { name: 'detail.attachTo' })).toBeNull();
    expect(within(props).getByText('detail.fileCount')).toBeTruthy();
    fireEvent.click(within(props).getByRole('button', { name: /history\.version/ }));
    expect(await screen.findByRole('list', { name: 'history.list' })).toBeTruthy();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });

    const list = screen.getByRole('region', { name: 'detail.employees' });
    fireEvent.click(within(list).getByRole('button', { name: 'detail.attach' }));
    expect(screen.queryByRole('option', { name: 'Eve' })).toBeNull();
    fireEvent.click(screen.getByRole('option', { name: 'Max' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/employees/e2/skills/add', { skill_ids: ['sk1'] }));
    // 开关旁不再写「启用」；卸载按钮平时透明，悬停这一行才出现
    expect(within(list).queryByText('detail.enabled')).toBeNull();
    const detach = within(list).getByRole('button', { name: 'detail.detach' });
    expect(detach.closest('span.opacity-0')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'detail.delete' }));
    await waitFor(() => expect(api.del).toHaveBeenCalledWith('/team/v1/skills/sk1'));
  });

  it('shows Save only in the raw view with changes, and placeholders follow the file type', async () => {
    const detail = { ...DETAIL, files: [...DETAIL.files, { id: 'f2', path: 'scripts/run.sh', content: '', size: 0 }] };
    api.get.mockImplementation(async (path: string) => (path === '/team/v1/skills/sk1' ? detail : []));
    renderDetail();
    await screen.findByText('# Review');
    expect(screen.queryByText('detail.save')).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: 'detail.raw' }));
    expect(screen.queryByText('detail.save')).toBeNull();  // 没改动不显示
    fireEvent.change(screen.getByLabelText('SKILL.md'), { target: { value: '# Edited' } });
    expect(screen.getByText('detail.save')).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: 'detail.preview' }));
    expect(screen.queryByText('detail.save')).toBeNull();  // 预览里不显示

    confirmThree.mockResolvedValueOnce('tertiary');
    fireEvent.click(screen.getByTitle('scripts/run.sh'));
    expect(await screen.findByPlaceholderText('detail.placeholder.script')).toBeTruthy();
  });

  it('opens a supporting file from a relative link in the SKILL.md preview', async () => {
    api.get.mockImplementation(async (path: string) => (path === '/team/v1/skills/sk1'
      ? { ...DETAIL, content: 'See [the refs](./refs/a.md#top) and [out](../x.md).' } : []));
    renderDetail();
    fireEvent.click(await screen.findByRole('button', { name: 'the refs' }));
    expect(await screen.findByText('A')).toBeTruthy();
    expect(screen.getByTitle('refs/a.md').getAttribute('aria-current')).toBe('true');  // 文件树里选中了它
    expect(screen.queryByRole('button', { name: 'out' })).toBeNull();
  });
});

describe('skill helpers', () => {
  it('resolves relative Markdown links to files of the skill', () => {
    const paths = ['SKILL.md', 'tests.md', 'refs/a.md', 'refs/api x.md'];
    expect(skillLinkTarget('tests.md', 'SKILL.md', paths)).toBe('tests.md');
    expect(skillLinkTarget('./refs/a.md#x', 'SKILL.md', paths)).toBe('refs/a.md');
    expect(skillLinkTarget('api%20x.md', 'refs/a.md', paths)).toBe('refs/api x.md');
    expect(skillLinkTarget('../tests.md', 'refs/a.md', paths)).toBe('tests.md');
    expect(skillLinkTarget('../tests.md', 'SKILL.md', paths)).toBeNull();  // 越出根目录
    expect(skillLinkTarget('missing.md', 'SKILL.md', paths)).toBeNull();
    expect(skillLinkTarget('https://e.com/tests.md', 'SKILL.md', paths)).toBeNull();
    expect(skillLinkTarget('/tests.md', 'SKILL.md', paths)).toBeNull();
    expect(skillLinkTarget('#tests', 'SKILL.md', paths)).toBeNull();
  });

  it('picks the editor placeholder by file type', () => {
    expect(placeholderKey('SKILL.md')).toBe('detail.placeholder.skill');
    expect(placeholderKey('references/api.md')).toBe('detail.placeholder.doc');
    expect(placeholderKey('scripts/check.sh')).toBe('detail.placeholder.script');
    expect(placeholderKey('agents/openai.yaml')).toBe('detail.placeholder.file');
  });
});

describe('EmployeeSkillsTab', () => {
  it('lists attached skills, toggles, detaches and adds', async () => {
    const attached = [{ id: 'sk1', name: 'review', description: 'Review code', enabled: true, origin: null }];
    api.get.mockImplementation(async (path: string) => (path === '/team/v1/employees/e1/skills'
      ? attached : path.endsWith('/local-skills') ? [] : [SKILL, { ...SKILL, id: 'sk2', name: 'lint' }]));
    api.put.mockResolvedValue([{ ...attached[0], enabled: false }]);
    api.post.mockResolvedValue([...attached, { id: 'sk2', name: 'lint', description: '', enabled: true, origin: null }]);
    api.del.mockResolvedValue([]);
    render(<MemoryRouter><EmployeeSkillsTab spaceId="s1" employeeId="e1" employeeName="Eve" canManage /></MemoryRouter>);
    expect(await screen.findByText('review')).toBeTruthy();
    fireEvent.click(screen.getByRole('switch', { name: 'employeeTab.enabled' }));
    await waitFor(() => expect(api.put).toHaveBeenCalledWith('/team/v1/employees/e1/skills/sk1/enabled', { enabled: false }));

    fireEvent.click(screen.getByText('employeeTab.add'));
    await screen.findByText('lint');
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByText('employeeTab.addSubmit'));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/employees/e1/skills/add', { skill_ids: ['sk2'] }));

    fireEvent.click(screen.getAllByRole('button', { name: 'employeeTab.remove' })[0]);
    await waitFor(() => expect(api.del).toHaveBeenCalledWith('/team/v1/employees/e1/skills/sk1'));
  });

  it('添加 Skill 弹窗里能搜：按名称、说明筛，没有命中时给提示，已勾选的不丢', async () => {
    api.get.mockImplementation(async (path: string) => (path === '/team/v1/employees/e1/skills' ? []
      : path.endsWith('/local-skills') ? []
        : [SKILL, { ...SKILL, id: 'sk2', name: 'lint', description: 'Style checks' }, { ...SKILL, id: 'sk3', name: '代码审查', description: '' }]));
    render(<MemoryRouter><EmployeeSkillsTab spaceId="s1" employeeId="e1" employeeName="Eve" canManage /></MemoryRouter>);
    fireEvent.click(await screen.findByText('employeeTab.add'));
    await screen.findByText('lint');
    const box = screen.getByPlaceholderText('employeeTab.search');
    fireEvent.click(screen.getAllByRole('checkbox')[1]);
    fireEvent.change(box, { target: { value: 'style' } });
    expect(screen.getByText('lint')).toBeTruthy();
    expect(screen.queryByText('review')).toBeNull();
    fireEvent.change(box, { target: { value: 'daima' } });
    expect(screen.getByText('代码审查')).toBeTruthy();
    expect(screen.queryByText('lint')).toBeNull();
    fireEvent.change(box, { target: { value: 'zzz' } });
    expect(screen.getByText('employeeTab.noMatch')).toBeTruthy();
    fireEvent.change(box, { target: { value: '' } });
    expect((screen.getAllByRole('checkbox')[1] as HTMLInputElement).checked).toBe(true);
  });

  it('「新建 Skill」就地建一个、存进团队空间并直接挂上；关掉新建弹窗回到挂 Skill 弹窗；全挂完时给出虚线提示', async () => {
    api.get.mockImplementation(async (path: string) => (path === '/team/v1/employees/e1/skills' ? []
      : path.endsWith('/local-skills') ? [] : []));
    api.post.mockImplementation(async (path: string) => (path === '/team/v1/spaces/s1/skills'
      ? { ...DETAIL, id: 'new1', name: 'fresh' }
      : [{ id: 'new1', name: 'fresh', description: '', enabled: true, origin: null }]));
    const { toast } = await import('@/lib/toast');
    render(<MemoryRouter><EmployeeSkillsTab spaceId="s1" employeeId="e1" employeeName="Eve" canManage /></MemoryRouter>);
    fireEvent.click(await screen.findByText('employeeTab.add'));
    const picker = await screen.findByRole('dialog', { name: 'employeeTab.addTitle' });
    expect(await within(picker).findByText('employeeTab.noneLeft')).toBeTruthy();

    fireEvent.click(within(picker).getByRole('button', { name: 'new' }));
    fireEvent.click(await screen.findByRole('button', { name: 'create.close' }));
    expect(await screen.findByRole('dialog', { name: 'employeeTab.addTitle' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'new' }));
    fireEvent.click(await screen.findByText('create.manual.title'));
    fireEvent.change(screen.getByLabelText('fields.name'), { target: { value: 'fresh' } });
    fireEvent.change(screen.getByLabelText('fields.content'), { target: { value: '# acc' } });
    fireEvent.click(screen.getByText('create.manual.submit'));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/employees/e1/skills/add', { skill_ids: ['new1'] }));
    expect(await screen.findByText('fresh')).toBeTruthy();
    expect(toast.success).toHaveBeenCalledWith('employeeTab.createdAttached');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('hides edit controls without manage rights', async () => {
    api.get.mockImplementation(async (path: string) => (path.endsWith('/local-skills') ? []
      : [{ id: 'sk1', name: 'review', description: '', enabled: true, origin: null }]));
    render(<MemoryRouter><EmployeeSkillsTab spaceId="s1" employeeId="e1" employeeName="Eve" canManage={false} /></MemoryRouter>);
    expect(await screen.findByText('review')).toBeTruthy();
    expect(screen.queryByText('employeeTab.add')).toBeNull();
    expect((screen.getByRole('switch') as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('Skill labels, bulk update and workspace skills', () => {
  it('selects skills and updates the refreshable ones from source one by one', async () => {
    const gh = { type: 'github', source_url: 'https://github.com/a/b' };
    api.get.mockResolvedValue([
      { ...SKILL, id: 'a', name: 'alpha', origin: gh, labels: [{ id: 'l1', name: 'infra', color: '#111111' }] },
      { ...SKILL, id: 'b', name: 'beta', origin: gh, labels: [] },
      { ...SKILL, id: 'c', name: 'gamma', origin: null, labels: [] },
    ]);
    api.post.mockImplementation(async (path: string) => {
      if (path.includes('/b/')) throw new TeamApiError('upstream', 'team_skill_import_fetch_failed', 502);
      return {};
    });
    render(<MemoryRouter><IssueCatalogProvider spaceId="s1"><SkillsPage /></IssueCatalogProvider></MemoryRouter>);
    expect(await screen.findByText('infra')).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox', { name: 'table.selectAll' }));
    expect(screen.getByRole('toolbar', { name: 'list.selected' })).toBeTruthy();
    fireEvent.click(screen.getByText('batch.update'));
    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(2));
    expect(api.post.mock.calls.map((c) => c[0])).toEqual(['/team/v1/skills/a/refresh', '/team/v1/skills/b/refresh']);
    expect(confirm).toHaveBeenCalled();
    // 有失败时保留选择，方便重试
    expect(screen.getByRole('toolbar')).toBeTruthy();
  });

  it('attaches and removes skill labels on the detail page', async () => {
    api.get.mockImplementation(async (path: string) => {
      if (path === '/team/v1/skills/sk1') return { ...DETAIL, labels: [{ id: 'l1', name: 'infra', color: '#111111' }] };
      if (path.includes('/labels?resource_type=skill')) return [{ id: 'l1', name: 'infra', color: '#111111' }];
      return [];
    });
    api.del.mockResolvedValue([]);
    render(<RouterProvider router={createMemoryRouter(
      [{ path: '/team/:spaceId/skills/:skillId', element: <SpaceCatalogProvider><SkillDetailPage /></SpaceCatalogProvider> }], { initialEntries: ['/team/s1/skills/sk1'] })} />);
    fireEvent.click(await screen.findByRole('button', { name: 'labels.remove' }));
    await waitFor(() => expect(api.del).toHaveBeenCalledWith('/team/v1/skills/sk1/labels/l1'));
  });

  it('lists team-space and self-installed skills in one list; self-installed ones can only be turned off', async () => {
    api.get.mockImplementation(async (path: string) => (path.endsWith('/local-skills')
      ? [{ name: 'notes', description: '', provider: 'claude', path: '.claude/skills/notes', disabled: false }]
      : path.endsWith('/e1/skills') ? [{ id: 'sk1', name: 'review', description: '', enabled: true, origin: null }] : []));
    api.put.mockResolvedValue({ disabled_runtime_skills: ['notes'] });
    render(<MemoryRouter><EmployeeSkillsTab spaceId="s1" employeeId="e1" employeeName="Eve" canManage /></MemoryRouter>);
    const local = (await screen.findByText('.claude/skills/notes')).closest('li') as HTMLElement;
    const team = (await screen.findByText('review')).closest('li') as HTMLElement;
    expect(local.parentElement).toBe(team.parentElement);
    expect(within(team).getByText('employeeTab.fromSpace')).toBeTruthy();
    expect(within(local).getByText('employeeTab.selfInstalled')).toBeTruthy();
    expect(within(local).queryByRole('button', { name: /employeeTab.remove/ })).toBeNull();
    fireEvent.click(screen.getByRole('switch', { name: 'employeeTab.localEnabled' }));
    await waitFor(() => expect(api.put).toHaveBeenCalledWith('/team/v1/employees/e1/runtime-skills/enabled',
      { name: 'notes', enabled: false }));
  });
});

describe('skillErrorText', () => {
  // 照 Multica #9823：超限的服务端原因（多少个、上限多少）要展示出来，不只剩固定文案
  const failure = (message: string, code: string) => new Error(`{"team":true,"message":${JSON.stringify(message)},"code":"${code}","status":413}`);
  const t = ((key: string) => key) as unknown as Parameters<typeof skillErrorText>[0];

  it('appends the server reason to the file-count cap copy', () => {
    const text = skillErrorText(t, failure('import cap exceeded: import bundle would contain 513 files, exceeding the 512 file limit', 'team_skill_too_large'));
    expect(text).toBe('errors.team_skill_too_large import cap exceeded: import bundle would contain 513 files, exceeding the 512 file limit');
  });

  it('keeps the fixed copy when the server gives no reason', () => {
    expect(skillErrorText(t, failure('', 'team_skill_name_taken'))).toBe('errors.team_skill_name_taken');
  });
});

describe('skill file tree conflicts and edit focus（桌面用例搬入）', () => {
  function renderFiles() {
    const router = createMemoryRouter(
      [{ path: '/team/:spaceId/skills/:skillId', element: <SpaceCatalogProvider><SkillDetailPage /></SpaceCatalogProvider> }, { path: '*', element: <p>left</p> }],
      { initialEntries: ['/team/s1/skills/sk1'] },
    );
    render(<RouterProvider router={router} />);
    return router;
  }

  it('改成已有的文件名：提示「已经有同名文件了」，不发请求；「编辑」把光标放进原文框', async () => {
    const detail = { ...DETAIL, version: 3, files: [{ id: 'f1', path: 'refs/a.md', content: 'AAA', size: 3 }, { id: 'f2', path: 'b.md', content: 'BBB', size: 3 }] };
    api.get.mockImplementation(async (path: string) => (path === '/team/v1/skills/sk1' ? detail : []));
    renderFiles();
    const triggers = await screen.findAllByRole('button', { name: 'tree.actions' });
    fireEvent.pointerDown(triggers[triggers.length - 2], { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole('menuitem', { name: /tree.rename/ }));
    const input = await screen.findByLabelText('tree.renameLabel');
    fireEvent.change(input, { target: { value: 'b.md' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(await screen.findByText('tree.errExists')).toBeTruthy();
    expect(api.patch).not.toHaveBeenCalled();

    const again = await screen.findAllByRole('button', { name: 'tree.actions' });
    fireEvent.pointerDown(again[again.length - 1], { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole('menuitem', { name: /tree.edit/ }));
    await waitFor(() => expect(document.activeElement?.tagName).toBe('TEXTAREA'));
  });
});
