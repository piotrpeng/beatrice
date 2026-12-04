// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';


const { info, get } = vi.hoisted(() => ({ info: vi.fn(), get: vi.fn() }));

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k }), initReactI18next: { type: '3rdParty', init: () => {} } }));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { post: vi.fn(), get, patch: vi.fn(), del: vi.fn() } }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/lib/toast', () => ({ toast: { info, success: vi.fn(), warning: vi.fn(), error: vi.fn() } }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));

const STATUSES = [
  { id: '1', key: 'todo', name: 'Todo', category: 'unstarted', color: '#999', position: 1, is_system: true, archived_at: null },
  { id: '2', key: 'in_progress', name: 'In Progress', category: 'started', color: '#f90', position: 2, is_system: true, archived_at: null },
  { id: '3', key: 'done', name: 'Done', category: 'done', color: '#0a0', position: 3, is_system: true, archived_at: null },
];

vi.mock('../../issues/catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({
    spaceId: 's1',
    statuses: STATUSES,
    labels: [],
    properties: [],
    members: [{ user_id: 'u1', role: 'owner', username: 'alice', display_name: 'Alice' }],
    employees: [],
    squads: [],
    projects: [],
    loaded: true,
    me: { user_id: 'u1', role: 'owner', username: 'alice', display_name: 'Alice' },
    refresh: () => {},
    status: (k: string) => STATUSES.find((s) => s.key === k),
    actorName: (t: string, id: string) => (t === 'member' && id === 'u1' ? 'Alice' : ''),
  }),
}));

import { IssueBoardView, IssueListView } from '../../issues/IssueViews';
import type { TeamIssue } from '../../issues/types';
import { IssueScrollParentContext } from '../../issues/virtual';
import { IssueTableView } from '../IssueTableView';
import { DEFAULT_CONFIG } from '../viewConfig';

/** jsdom 没有 ResizeObserver 也没有布局：Virtuoso 只会按 initialItemCount 画前 30 条，足够断言「没有全画」 */
class FakeResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

function issue(id: string, extra: Partial<TeamIssue> = {}): TeamIssue {
  return {
    id,
    space_id: 's1',
    number: 1,
    identifier: `S-${id}`,
    title: `title ${id}`,
    description: '',
    status: 'todo',
    status_category: 'unstarted',
    status_name: 'todo',
    priority: 'none',
    assignee_type: null,
    assignee_id: null,
    creator_type: 'member',
    creator_id: 'u1',
    parent_id: null,
    stage: null,
    project_id: null,
    position: 0,
    start_date: null,
    due_date: null,
    properties: {},
    labels: [],
    revision: 1,
    last_activity_at: '',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...extra,
  } as TeamIssue;
}

const many = (n: number) => Array.from({ length: n }, (_, i) => issue(`t${i}`, { position: i }));
const rendered = (root: ParentNode = document) => root.querySelectorAll('[data-issue-id]').length;

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  get.mockResolvedValue([]);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('列表：一组里的行虚拟滚动', () => {
  const list = (n: number) => <IssueListView issues={many(n)} onOpen={() => {}} />;

  it('滚动容器就绪后只画一屏，完整顺序发布在 data-peek-ids 上给侧边预览用', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    render(<IssueScrollParentContext.Provider value={host}>{list(200)}</IssueScrollParentContext.Provider>);
    expect(rendered()).toBeGreaterThan(0);
    expect(rendered()).toBeLessThan(200);
    const ids = document.querySelector('[data-peek-ids]')?.getAttribute('data-peek-ids')?.split(',');
    expect(ids).toHaveLength(200);
    expect(ids?.[199]).toBe('t199');
    host.remove();
  });

  it('滚动容器还没落地的第一帧先画 30 条种子，不空白', () => {
    render(<IssueScrollParentContext.Provider value={null}>{list(200)}</IssueScrollParentContext.Provider>);
    expect(rendered()).toBe(30);
  });

  it('单独渲染（没有页面的滚动容器）整段直接画出来', () => {
    render(list(200));
    expect(rendered()).toBe(200);
  });
});

describe('看板：超过 30 张的列才虚拟滚动', () => {
  const board = (n: number) => <IssueBoardView issues={many(n)} onOpen={() => {}} onMove={() => {}} reorderable={false} />;

  it('30 张以内整列直接画，不发布 data-peek-ids', () => {
    render(board(30));
    expect(rendered()).toBe(30);
    expect(document.querySelector('[data-peek-column]')?.hasAttribute('data-peek-ids')).toBe(false);
  });

  it('31 张起只画进视野的，完整顺序发布在列容器上', () => {
    render(board(100));
    expect(rendered()).toBeGreaterThan(0);
    expect(rendered()).toBeLessThan(100);
    const ids = document.querySelector('section[data-status="todo"] [data-peek-column]')?.getAttribute('data-peek-ids')?.split(',');
    expect(ids).toHaveLength(100);
  });
});

describe('表格：超过 60 行才虚拟滚动', () => {
  const table = (n: number) => (
    <IssueTableView
      issues={many(n)}
      config={{ ...DEFAULT_CONFIG, columns: ['title', 'status'] }}
      onConfig={() => {}}
      onOpen={() => {}}
      onEdit={() => {}}
      selected={new Set()}
      onSelect={() => {}}
    />
  );

  it('60 行以内整表直接画', () => {
    render(table(60));
    expect(document.querySelectorAll('tbody tr[data-issue-id]')).toHaveLength(60);
  });

  // jsdom 里 offsetHeight 恒为 0，react-virtual 量到的视口高度就是 0：给它 400px（约 11 行 + overscan）
  const offsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
  beforeEach(() => Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 400 }));
  afterEach(() => {
    if (offsetHeight) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', offsetHeight);
  });

  it('超过 60 行只画窗口里的行，上下用占位行撑出总高，完整顺序发布在 tbody 上', () => {
    render(table(300));
    const rows = document.querySelectorAll('tbody tr[data-issue-id]').length;
    expect(rows).toBeGreaterThan(0);
    expect(rows).toBeLessThan(40);
    expect(document.querySelectorAll('tbody tr[aria-hidden]').length).toBeGreaterThan(0);
    expect(document.querySelector('tbody')?.getAttribute('data-peek-ids')?.split(',')).toHaveLength(300);
  });
});
