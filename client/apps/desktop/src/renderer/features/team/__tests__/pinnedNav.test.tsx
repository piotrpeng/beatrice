// @vitest-environment jsdom
// 侧栏置顶任务：右键精简菜单（参考 Multica #9749）、状态圈就地改状态（参考 Multica #9756）
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { teamQueryClient } from '../query/client';
import { issueDetailOptions } from '../query/issueDetail';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn() }));
const confirm = vi.hoisted(() => vi.fn(async () => true));

vi.mock('react-virtuoso', () => import('../../../../test/vitest/react-virtuoso-stub'));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'zh-CN' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm }),
  useOptionalConfirmDialog: () => ({ confirm }),
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/components/sidebar/SortableList', () => ({
  SortableList: ({ items, renderItem }: { items: unknown[]; renderItem: (item: never) => React.ReactNode }) => (
    <>{items.map((item) => <div key={(item as { id: string }).id}>{renderItem(item as never)}</div>)}</>
  ),
}));
vi.mock('../events', () => ({ useTeamEvents: () => {} }));
vi.mock('../nav', async (orig) => ({ ...(await orig<typeof import('../nav')>()), useTeamSpaceId: () => 's1' }));
vi.mock('../api', async (orig) => ({ ...(await orig<typeof import('../api')>()), teamApi: api }));

import { SpaceCatalogProvider } from '../issues/catalog';
import { PinnedList, type TeamPinItem } from '../PinnedNav';

const STATUSES = [
  { id: 'st1', key: 'todo', name: 'Todo', description: '', category: 'unstarted', color: '', icon: '', is_system: true, position: 0, archived_at: null },
  { id: 'st2', key: 'done', name: 'Done', description: '', category: 'done', color: '', icon: '', is_system: true, position: 1, archived_at: null },
];
const ISSUE = {
  id: 'i1', space_id: 's1', number: 1, identifier: 'ACC-1', title: 'acc- 置顶任务', description: '', status: 'todo', status_category: 'unstarted',
  status_name: 'Todo', priority: 'none', assignee_type: null, assignee_id: null, creator_type: 'member', creator_id: 'u1', parent_id: null,
  stage: null, project_id: null, position: 0, start_date: null, due_date: null, properties: {}, labels: [], revision: 1,
  last_activity_at: '', created_at: '', updated_at: '',
};
const PIN: TeamPinItem = { id: 'p1', item_type: 'issue', item_id: 'i1', title: 'ACC-1 acc- 置顶任务', status: 'todo', status_category: 'unstarted', status_color: '' };
const RUN = { id: 'r1', space_id: 's1', employee_id: 'e1', employee_name: 'Eve', kind: 'task', issue_id: 'i1', status: 'running', trigger_source: 'assign', trigger_comment_id: null, trigger_summary: null, attempt: 1, failure_reason: null, error: null, cancelled_by_type: null, cancelled_by_id: null, cancelled_by_name: '', created_at: '2026-10-01T00:00:00Z', started_at: '2026-10-01T00:00:00Z', completed_at: null };

let runs: unknown[] = [];

function serve(extra: Record<string, unknown> = {}) {
  const routes: Record<string, unknown> = {
    '/team/v1/spaces/s1/statuses': STATUSES,
    '/team/v1/spaces/s1/labels': [],
    '/team/v1/spaces/s1/properties': [],
    '/team/v1/spaces/s1/members': [],
    '/team/v1/spaces/s1/employees?include_archived=true': [],
    '/team/v1/spaces/s1/squads': [],
    '/team/v1/spaces/s1/squads?include_archived=true': [],
    '/team/v1/spaces/s1/projects': [],
    '/team/v1/spaces/s1/workflows': [],
    '/team/v1/spaces/s1/assignee-frequency': [],
    '/team/v1/spaces/s1/pins': [PIN],
    '/team/v1/spaces/s1/runs?status=active&limit=500': [],
    '/team/v1/issues/i1': ISSUE,
    '/team/v1/issues/i1/runs': runs,
    '/team/v1/issues/i1/children': { issues: [] },
    ...extra,
  };
  api.get.mockImplementation(async (path: string) => {
    if (path in routes) return routes[path];
    if (path.startsWith('/team/v1/issues/i1/')) return [];
    throw new Error(`unexpected ${path}`);
  });
}

function renderPins(pins: TeamPinItem[] = [PIN]) {
  return render(
    <MemoryRouter initialEntries={['/team/s1/issues']}>
      <SpaceCatalogProvider>
        <PinnedList spaceId="s1" pins={pins} onReorder={() => {}} onUnpin={() => {}} />
      </SpaceCatalogProvider>
    </MemoryRouter>,
  );
}

/** 右键置顶行，等菜单出来 */
async function openMenu() {
  fireEvent.contextMenu(screen.getByRole('link', { name: /acc- 置顶任务/ }));
  return within(await screen.findByTestId('team-context-menu', {}, { timeout: 10_000 })).getAllByRole('menuitem');
}

// 菜单文件是动态加载的（侧栏不背它）；测试里冷加载很慢，先预热，免得用例超时
beforeAll(async () => {
  await import('../PinIssueMenu');
}, 120_000);

beforeEach(() => {
  teamQueryClient.clear();
  for (const fn of Object.values(api)) fn.mockReset();
  confirm.mockReset().mockResolvedValue(true);
  api.post.mockResolvedValue({});
  api.patch.mockResolvedValue(ISSUE);
  runs = [];
  serve();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('shows the squad once and keeps the separate employee on a pinned issue', async () => {
  const squad = { id: 'sq1', name: 'Review', leader_id: 'e1', avatar: '' };
  serve({
    '/team/v1/spaces/s1/squads': [squad],
    '/team/v1/spaces/s1/squads?include_archived=true': [squad],
    '/team/v1/spaces/s1/runs?status=active&limit=500': [
      { ...RUN, usage_squad_id: 'sq1' },
      { ...RUN, id: 'r2', employee_id: 'e2', employee_name: 'Ava', usage_squad_id: 'sq1' },
      { ...RUN, id: 'r3' },
      { ...RUN, id: 'r4', status: 'queued', employee_id: 'e3', employee_name: 'Queued only' },
    ],
  });
  renderPins();
  const stack = await screen.findByRole('img', { name: 'agentActivity.running · Review、Eve' });
  expect(stack.querySelectorAll('[data-avatar="squad"]')).toHaveLength(1);
  expect(stack.querySelectorAll('[data-avatar="employee"]')).toHaveLength(1);
  expect(stack.closest('a')?.classList.contains('pr-8')).toBe(true);
});

it('shows queued activity half opaque when there are no running executions', async () => {
  serve({ '/team/v1/spaces/s1/runs?status=active&limit=500': [{ ...RUN, status: 'queued' }] });
  renderPins();
  const stack = await screen.findByRole('img', { name: 'agentActivity.queued · Eve' });
  expect(stack.classList.contains('opacity-50')).toBe(true);
});

describe('侧栏置顶任务的右键菜单（#9749）', () => {
  it('精简菜单：头部编号和标题，状态 / 优先级 / 负责人，打开、取消置顶、复制编号；没有编辑类项', async () => {
    renderPins();
    const items = (await openMenu()).map((el) => el.textContent?.trim());
    expect(screen.getByText('ACC-1')).toBeTruthy();
    expect(items).toEqual([
      expect.stringContaining('field.status'),
      expect.stringContaining('field.priority'),
      expect.stringContaining('field.assignee'),
      'detail.openInWindow',
      'detail.unpin',
      'menu.copyIdentifier',
      'menu.copyTitleLink',
    ]);
    expect(screen.queryByText('menu.rename')).toBeNull();
    expect(screen.queryByText('detail.delete')).toBeNull();
  });

  it('复制编号写进剪贴板并提示', async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    renderPins();
    const items = await openMenu();
    fireEvent.click(items.find((el) => el.textContent?.includes('menu.copyIdentifier'))!);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('ACC-1'));
  });

  it('运行中的 agent 每次运行一条「停止」，确认后调取消接口', async () => {
    runs = [RUN];
    serve();
    renderPins();
    const items = await openMenu();
    fireEvent.click(items.find((el) => el.textContent?.includes('menu.stopAgentRun'))!);
    await waitFor(() => expect(confirm).toHaveBeenCalled());
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/runs/r1/cancel'));
  });

  it('没有运行中的任务时不出现停止项', async () => {
    renderPins();
    const items = await openMenu();
    expect(items.some((el) => el.textContent?.includes('menu.stopAgentRun'))).toBe(false);
  });
});

describe('侧栏置顶任务的状态圈（#9756）', () => {
  it('点状态圈直接在原地弹出状态列表，选一个就写服务端，不打开任务', async () => {
    renderPins();
    fireEvent.click(screen.getByRole('button', { name: 'field.status' }));
    await waitFor(() => expect(api.get).toHaveBeenCalledWith('/team/v1/issues/i1', expect.any(AbortSignal)));
    // 系统状态的名字走 statusName.<key>（测试里 t 原样返回 key）
    const option = await screen.findByText('statusName.done');
    fireEvent.click(option);
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/issues/i1', expect.objectContaining({ status: 'done' })));
    expect(api.get).not.toHaveBeenCalledWith('/team/v1/issues/i1/runs');
  });
});

const PROJECT_PIN = (n: number): TeamPinItem => ({ id: `pp${n}`, item_type: 'project', item_id: `proj${n}`, title: `acc- 项目${n}`, status: '', status_category: null, status_color: '' });

function LocProbe() {
  return <div data-testid="loc">{useLocation().pathname}</div>;
}

function renderPinsWith(pins: TeamPinItem[], onUnpin: (id: string) => void = () => {}) {
  return render(
    <MemoryRouter initialEntries={['/team/s1/issues']}>
      <SpaceCatalogProvider>
        <PinnedList spaceId="s1" pins={pins} onReorder={() => {}} onUnpin={onUnpin} />
        <LocProbe />
      </SpaceCatalogProvider>
    </MemoryRouter>,
  );
}

describe('侧栏置顶超过 5 个', () => {
  it('只显示前 5 个，「再显示 1 项…」展开到 6 个、「收起」再收回 5 个，每行前面有图标', async () => {
    const pins = Array.from({ length: 6 }, (_, i) => PROJECT_PIN(i + 1));
    renderPinsWith(pins);
    const more = screen.getByRole('button', { name: 'nav.showMorePins' });
    expect(more.getAttribute('aria-expanded')).toBe('false');
    expect(screen.getAllByRole('link', { name: /acc- 项目/ })).toHaveLength(5);
    expect(screen.queryByRole('link', { name: 'acc- 项目6' })).toBeNull();
    expect(screen.getAllByRole('link', { name: /acc- 项目/ })[0].querySelector('svg')).not.toBeNull();
    fireEvent.click(more);
    await waitFor(() => expect(screen.getAllByRole('link', { name: /acc- 项目/ })).toHaveLength(6));
    expect(screen.getByRole('button', { name: 'nav.showFewerPins' }).getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'nav.showFewerPins' }));
    await waitFor(() => expect(screen.getAllByRole('link', { name: /acc- 项目/ })).toHaveLength(5));
  });
});

describe('侧栏置顶行的取消置顶与状态圈', () => {
  it('项目行的 ✕ 取消置顶：点了只触发取消，不跳进项目；任务行前面是状态圈', async () => {
    const onUnpin = vi.fn();
    renderPinsWith([PROJECT_PIN(1), PIN], onUnpin);
    const projectLink = screen.getByRole('link', { name: 'acc- 项目1' });
    const unpin = within(projectLink.parentElement!).getByRole('button', { name: 'nav.unpin' });
    fireEvent.click(unpin);
    expect(onUnpin).toHaveBeenCalledWith('pp1');
    expect(onUnpin).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('loc').textContent).toBe('/team/s1/issues');
    expect(screen.getByRole('button', { name: 'field.status' })).toBeTruthy();
  });
});

describe('侧栏置顶的选中态与状态圈', () => {
  const VIEW = (id: string, title: string): TeamPinItem => ({ id: `pv-${id}`, item_type: 'view', item_id: id, title, status: '', status_category: null, status_color: '' });

  it('几个置顶视图只差 ?view=：只有当前这个是选中，普通任务列表时一个都不选中', () => {
    const pins = [VIEW('v1', 'acc- 视图一'), VIEW('v2', 'acc- 视图二')];
    const at = (url: string) =>
      render(
        <MemoryRouter initialEntries={[url]}>
          <SpaceCatalogProvider>
            <PinnedList spaceId="s1" pins={pins} onReorder={() => {}} onUnpin={() => {}} />
          </SpaceCatalogProvider>
        </MemoryRouter>,
      );
    const current = () => screen.getAllByRole('link').filter((a) => a.getAttribute('aria-current') === 'page').map((a) => a.textContent);
    at('/team/s1/issues?view=v2');
    expect(current()).toEqual(['acc- 视图二']);
    cleanup();
    at('/team/s1/issues');
    expect(current()).toEqual([]);
    cleanup();
    at('/team/s1/issues/i1');
    expect(current()).toEqual([]);
  });

  it('任务详情已经在缓存里：没点状态圈就不弹出状态列表', async () => {
    await teamQueryClient.prefetchQuery({ ...issueDetailOptions('i1') });
    renderPins();
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByText('statusName.done')).toBeNull();
  });
});
