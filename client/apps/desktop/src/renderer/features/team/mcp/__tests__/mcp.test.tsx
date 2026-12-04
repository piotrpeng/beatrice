// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn() }));
const space = vi.hoisted(() => ({ role: 'owner' }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string, o?: Record<string, unknown>) => (o?.name ? `${k}:${o.name}` : k), i18n: { language: 'zh-CN' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('../../api', async (orig) => ({ ...(await orig<typeof import('../../api')>()), teamApi: api }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('../../nav', () => ({ useTeamSpaceId: () => 's1' }));
vi.mock('../../spaces/useSpace', () => ({ useSpace: () => ({ space: { id: 's1', role: space.role } }) }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useOptionalConfirmDialog: () => ({ confirm: async () => true }),
  useConfirmDialog: () => ({ confirm: async () => true }),
}));

import type { TeamEmployee } from '../../employees/types';
import { McpSettings } from '../../pages/settings/McpSettings';
import { EmployeeMcpTab } from '../EmployeeMcpTab';
import { configFromForm, formCanExpress, formFromConfig } from '../McpServerDialog';
import { listOwnMcpServers, MCP_NAME_RE, removeOwnMcpServer, upsertOwnMcpServer } from '../mcp';

function emp(over: Partial<TeamEmployee> = {}): TeamEmployee {
  return {
    id: 'e1', space_id: 's1', number: 1, owner_id: 'u1', owner_name: 'Alice', name: 'Reviewer', avatar: '',
    description: '', instructions: '', starters: [], engine: 'claude', model: '', effort: '', access: 'private',
    access_members: [], memory_enabled: true, ssh_enabled: true, docs_enabled: true, host_enabled: true, max_concurrent: 6, system_key: null, custom_args: [], custom_env_count: 0,
    mcp_config: {}, mcp_config_redacted: false, skills: [], archived_at: null, can_manage: true, is_owner: true,
    ...over,
  } as TeamEmployee;
}

function routes(table: Record<string, unknown>) {
  api.get.mockImplementation(async (path: string) => {
    if (!(path in table)) throw new Error(`unexpected GET ${path}`);
    return table[path];
  });
}

const LIB = [
  { id: 'm1', space_id: 's1', name: 'gitlab', transport: 'stdio', employee_count: 0, created_at: '', updated_at: '' },
  { id: 'm2', space_id: 's1', name: 'docs', transport: 'http', employee_count: 2, created_at: '', updated_at: '' },
];

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  space.role = 'owner';
});
afterEach(cleanup);

describe('mcp config model', () => {
  it('reads flat and mcpServers entries, mcpServers wins, and writes back into the same container', () => {
    const doc = { a: { command: 'flat' }, mcpServers: { a: { command: 'nested' }, b: { type: 'sse', url: 'u' } } };
    const list = listOwnMcpServers(doc);
    expect(list.map((s) => [s.name, s.container, s.transport, s.config.command ?? null])).toEqual([
      ['a', 'mcpServers', 'stdio', 'nested'], ['b', 'mcpServers', 'sse', null]]);
    expect(upsertOwnMcpServer(doc, list[1], 'c', { url: 'v' })).toEqual({
      a: { command: 'flat' }, mcpServers: { a: { command: 'nested' }, c: { url: 'v' } } });
    // 没有 mcpServers 的平铺文档：新加的也平铺
    expect(upsertOwnMcpServer({ x: { command: 'y' } }, null, 'z', { command: 'w' })).toEqual({
      x: { command: 'y' }, z: { command: 'w' } });
    expect(upsertOwnMcpServer({ mcpServers: {} }, null, 'z', { command: 'w' })).toEqual({ mcpServers: { z: { command: 'w' } } });
    expect(removeOwnMcpServer(doc, list[0])).toEqual({ a: { command: 'flat' }, mcpServers: { b: { type: 'sse', url: 'u' } } });
  });

  it('the form round-trips what it can express and leaves other entries to JSON', () => {
    const http = { type: 'http', url: 'https://x', headers: { A: '1' }, timeout: 5 };
    expect(configFromForm(formFromConfig(http))).toEqual(http);
    const stdio = { command: 'npx', args: ['a', 'b'], env: { T: 't' } };
    expect(configFromForm(formFromConfig(stdio))).toEqual(stdio);
    expect(formCanExpress({ type: 'sse', url: 'u' })).toBe(false);
    expect(formCanExpress({ type: 'websocket', url: 'u' })).toBe(false);
    expect(formCanExpress({ url: 'u' })).toBe(true);
  });
});

function openMenu(trigger: HTMLElement) {
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: 'mouse' });
  if (trigger.getAttribute('aria-expanded') !== 'true') fireEvent.keyDown(trigger, { key: 'Enter' });
}

const rowOf = (name: string) => screen.getByText(name, { selector: 'div, span' }).closest('li') as HTMLElement;

describe('EmployeeMcpTab', () => {
  const base = (over: Record<string, unknown> = {}) => routes({
    '/team/v1/employees/e1/mcp-servers': [{ ...LIB[0], enabled: false }],
    '/team/v1/spaces/s1/mcp-servers': LIB,
    '/team/v1/employees/e1/local-mcp-servers': [
      { name: 'gitlab', transport: 'stdio', enabled: true }, { name: 'fs', transport: 'stdio', enabled: false },
      { name: 'own', transport: 'http', enabled: true }],
    ...over,
  });

  it('adds an own stdio server from the 「添加」 menu and saves the whole mcp_config', async () => {
    base();
    api.patch.mockImplementation(async (_p: string, body: Partial<TeamEmployee>) => emp(body));
    const onSaved = vi.fn();
    render(<EmployeeMcpTab employee={emp({ mcp_config: { own: { url: 'https://o' } } })} onSaved={onSaved} />);
    openMenu(screen.getByRole('button', { name: /mcp.addMenu/ }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'mcp.addNew' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'mcp.dialog.add' }));
    expect(await within(dialog).findByText('mcp.dialog.nameRequired')).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText('mcp.dialog.name'), { target: { value: 'own' } });
    expect(within(dialog).getByText('mcp.dialog.nameDuplicate')).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText('mcp.dialog.name'), { target: { value: 'files' } });
    fireEvent.change(within(dialog).getByLabelText('mcp.dialog.command'), { target: { value: 'npx' } });
    expect(within(dialog).getByText('mcp.dialog.commandHint')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'mcp.dialog.addEnv' }));
    fireEvent.change(within(dialog).getByLabelText('mcp.dialog.envKey'), { target: { value: 'TOKEN' } });
    fireEvent.change(within(dialog).getByLabelText('mcp.dialog.value'), { target: { value: 's3cret' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'mcp.dialog.add' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/employees/e1', {
      mcp_config: { own: { url: 'https://o' }, files: { command: 'npx', env: { TOKEN: 's3cret' } } } }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(onSaved).toHaveBeenCalled();
  });

  it('添加 Streamable HTTP 服务器：地址和请求头一起存进员工的 mcp_config', async () => {
    base();
    api.patch.mockImplementation(async (_p: string, body: Partial<TeamEmployee>) => emp(body));
    render(<EmployeeMcpTab employee={emp({ mcp_config: {} })} onSaved={vi.fn()} />);
    openMenu(screen.getByRole('button', { name: /mcp.addMenu/ }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'mcp.addNew' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('mcp.dialog.name'), { target: { value: 'remote' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'mcp.transport.http' }));
    fireEvent.change(within(dialog).getByLabelText('mcp.dialog.url'), { target: { value: 'https://example.invalid/mcp' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'mcp.dialog.addHeader' }));
    fireEvent.change(within(dialog).getByLabelText('mcp.dialog.headerKey'), { target: { value: 'X-Acc' } });
    fireEvent.change(within(dialog).getByLabelText('mcp.dialog.value'), { target: { value: 'acc-value' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'mcp.dialog.add' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/employees/e1', {
      mcp_config: { remote: { type: 'http', url: 'https://example.invalid/mcp', headers: { 'X-Acc': 'acc-value' } } } }));
  });

  it('renames inline and opens a non-form entry straight in JSON', async () => {
    base();
    api.patch.mockImplementation(async (_p: string, body: Partial<TeamEmployee>) => emp(body));
    render(<EmployeeMcpTab employee={emp({ mcp_config: { mcpServers: { live: { type: 'sse', url: 'u' } } } })} onSaved={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'mcp.rename live' }));
    fireEvent.change(screen.getByLabelText('mcp.rename'), { target: { value: 'live2' } });
    fireEvent.click(screen.getByRole('button', { name: 'mcp.renameSave' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/employees/e1', {
      mcp_config: { mcpServers: { live2: { type: 'sse', url: 'u' } } } }));
    fireEvent.click(screen.getByRole('button', { name: 'mcp.editConfig live' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('tab', { name: 'mcp.dialog.jsonTab' }).getAttribute('aria-selected')).toBe('true');
    expect((within(dialog).getByRole('tab', { name: 'mcp.dialog.formTab' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('one list: own, team-space and self-installed rows; space rows toggle and remove, self-installed ones are read-only', async () => {
    base();
    api.put.mockResolvedValue([{ ...LIB[0], enabled: true }]);
    api.del.mockResolvedValue([]);
    api.post.mockResolvedValue([{ ...LIB[1], enabled: true }]);
    render(<EmployeeMcpTab employee={emp({ mcp_config: { own: { url: 'https://o' } } })} onSaved={vi.fn()} />);
    const list = screen.getByRole('region', { name: 'tabs.mcp' });
    const toggle = await within(list).findByRole('switch', { name: 'mcp.space.toggle:gitlab' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(within(list).getAllByRole('listitem')).toHaveLength(5); // own、空间 gitlab、工位 gitlab / fs / own
    fireEvent.click(toggle);
    await waitFor(() => expect(api.put).toHaveBeenCalledWith('/team/v1/employees/e1/mcp-servers/m1/enabled', { enabled: true }));
    // gitlab 现在启用了 → 盖掉工位里同名的；own 是自己的 → 也盖掉；fs 在工位里关着
    await waitFor(() => expect(within(list).getAllByText('mcp.overridden')).toHaveLength(2));
    expect(within(rowOf('fs')).getByText('mcp.selfInstalled')).toBeTruthy();
    expect(within(rowOf('fs')).getByText('mcp.localDisabled')).toBeTruthy();
    expect(within(rowOf('fs')).queryByRole('button')).toBeNull();
    expect(within(rowOf('fs')).queryByRole('switch')).toBeNull();
    // 「添加」里只列还没分配的空间条目
    openMenu(screen.getByRole('button', { name: /mcp.addMenu/ }));
    expect(screen.queryByRole('menuitem', { name: /gitlab/ })).toBeNull();
    fireEvent.click(await screen.findByRole('menuitem', { name: /docs/ }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/employees/e1/mcp-servers', { server_id: 'm2' }));
    fireEvent.click(within(list).getByRole('button', { name: 'mcp.space.remove:docs' }));
    await waitFor(() => expect(api.del).toHaveBeenCalledWith('/team/v1/employees/e1/mcp-servers/m2'));
  });

  it('adds one server as JSON from 「添加 → 新建」; there is no whole-document JSON entry', async () => {
    base();
    api.patch.mockImplementation(async (_p: string, body: Partial<TeamEmployee>) => emp(body));
    render(<EmployeeMcpTab employee={emp({ mcp_config: { mcpServers: { own: { url: 'https://o' } } } })} onSaved={vi.fn()} />);
    expect(screen.queryByRole('button', { name: 'mcp.more' })).toBeNull();
    openMenu(screen.getByRole('button', { name: /mcp.addMenu/ }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'mcp.addNew' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('mcp.dialog.name'), { target: { value: 'echo' } });
    fireEvent.click(within(dialog).getByRole('tab', { name: 'mcp.dialog.jsonTab' }));
    fireEvent.change(within(dialog).getByLabelText('mcp.dialog.json'), { target: { value: '{"command":"echo","args":["hi"]}' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'mcp.dialog.add' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/employees/e1', {
      mcp_config: { mcpServers: { own: { url: 'https://o' }, echo: { command: 'echo', args: ['hi'] } } } }));
  });

  it('own 服务器：编辑弹窗里地址和请求头、JSON 页签是同一份；删除后整条从配置里去掉', async () => {
    base();
    api.patch.mockImplementation(async (_p: string, body: Partial<TeamEmployee>) => emp(body));
    render(<EmployeeMcpTab employee={emp({ mcp_config: { mine: { type: 'http', url: 'https://m', headers: { 'X-Acc': 'acc-value' } } } })} onSaved={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'mcp.editConfig mine' }));
    const dialog = await screen.findByRole('dialog');
    expect((within(dialog).getByLabelText('mcp.dialog.url') as HTMLInputElement).value).toBe('https://m');
    expect((within(dialog).getByLabelText('mcp.dialog.headerKey') as HTMLInputElement).value).toBe('X-Acc');
    fireEvent.click(within(dialog).getByRole('tab', { name: 'mcp.dialog.jsonTab' }));
    expect(JSON.parse((dialog.querySelector('textarea') as HTMLTextAreaElement).value).url).toBe('https://m');
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    fireEvent.click(screen.getByRole('button', { name: 'mcp.remove mine' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/employees/e1', { mcp_config: {} }));
  });

  it('shows one dashed empty line when nothing is configured anywhere', async () => {
    base({ '/team/v1/employees/e1/mcp-servers': [], '/team/v1/employees/e1/local-mcp-servers': [] });
    render(<EmployeeMcpTab employee={emp()} onSaved={vi.fn()} />);
    expect(await screen.findByText('mcp.empty')).toBeTruthy();
    expect(screen.queryByRole('list')).toBeNull();
  });

  it('someone who cannot manage it sees only that it is configured and no edit buttons', async () => {
    base();
    render(<EmployeeMcpTab employee={emp({ mcp_config: null, mcp_config_redacted: true, can_manage: false })} onSaved={vi.fn()} />);
    expect(screen.getByText('settings.mcpRedacted')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /mcp.addMenu/ })).toBeNull();
    const spaceRow = (await screen.findByText('mcp.fromSpace')).closest('li') as HTMLElement;
    expect(within(spaceRow).getByText('gitlab')).toBeTruthy();
    expect(within(spaceRow).getByText('mcp.disabled')).toBeTruthy();
    expect(screen.queryByRole('switch')).toBeNull();
  });
});

describe('McpSettings', () => {
  it('lists the library with assignment counts and replaces a config from a blank form', async () => {
    routes({ '/team/v1/spaces/s1/mcp-servers': LIB });
    api.put.mockResolvedValue(LIB[1]);
    render(<McpSettings />);
    expect(await screen.findByText('mcp.library.unassigned')).toBeTruthy();
    expect(screen.getByText('mcp.library.assignedCount')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'mcp.library.replace docs' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByLabelText('mcp.dialog.name')).toBeNull();
    // 只写不回读：从空白开始，按库里的连接方式开 HTTP 表单
    const url = within(dialog).getByLabelText('mcp.dialog.url') as HTMLInputElement;
    expect(url.value).toBe('');
    fireEvent.change(url, { target: { value: 'https://new' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'mcp.dialog.replace' }));
    await waitFor(() => expect(api.put).toHaveBeenCalledWith('/team/v1/spaces/s1/mcp-servers/m2', {
      config: { type: 'http', url: 'https://new' } }));
  });

  it('members only read the library', async () => {
    space.role = 'member';
    routes({ '/team/v1/spaces/s1/mcp-servers': LIB });
    render(<McpSettings />);
    expect(await screen.findByText('gitlab')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'mcp.add' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'mcp.remove gitlab' })).toBeNull();
  });
});

describe('MCP_NAME_RE', () => {
  it('mcpServers 是配置文件的根键，不能当服务器名', () => {
    expect(MCP_NAME_RE.test('mcpServers')).toBe(false);
    expect(MCP_NAME_RE.test('mcpServers2')).toBe(true);
    expect(MCP_NAME_RE.test('my-server_1')).toBe(true);
    expect(MCP_NAME_RE.test('a b')).toBe(false);
  });
});
