// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn() }));
const confirm = vi.hoisted(() => vi.fn(async () => true));
const space = vi.hoisted(() => ({ role: 'owner', myId: 'u1' }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => (o ? `${k}(${Object.values(o).join(',')})` : k),
    i18n: { language: 'en' },
  }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
vi.mock('../issues/catalog', async (orig) => ({
  ...(await orig<typeof import('../issues/catalog')>()),
  useIssueCatalog: () => ({ actorName: () => '', actorAvatar: () => undefined, squadMemberPreview: () => [] }),
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm }) }));
vi.mock('../events', () => ({ useTeamEvents: () => {} }));
// 弹窗外壳借 workflows/parts，它顺带引的任务选择器会拉起整套 i18n，这里不需要
vi.mock('../issues/pickers', () => ({ useStatusLabel: () => (k: string) => k }));
vi.mock('../nav', () => ({ useTeamSpaceId: () => 's1', teamPath: (s: string, p = '') => `/team/${s}/${p}` }));
vi.mock('../api', async (orig) => ({ ...(await orig<typeof import('../api')>()), teamApi: api }));
vi.mock('../spaces/useSpace', () => ({
  useSpace: () => ({ space: { id: 's1', role: space.role, settings: {} }, members: [], myId: space.myId, refresh: vi.fn() }),
}));
// 模型选择器要 Server 目录，这里换成一个点了就选 Codex 的按钮
vi.mock('../employees/EmployeeForm', () => ({
  FormSection: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  EngineModelFields: ({ onChange }: { onChange: (p: { engine?: string; model?: string }) => void }) => (
    <button type="button" onClick={() => onChange({ engine: 'codex', model: 'gpt-x', effort: '' } as never)}>pick-codex</button>
  ),
}));

import { TemplatesSettings } from '../pages/settings/TemplatesSettings';
import { TeamApiError } from '../api';
import { teamQueryClient } from '../query/client';
import { InstallDialog } from '../templates/InstallDialog';
import {
  addMissing,
  applyChoice,
  canWithdraw,
  contentItems,
  defaultChoices,
  emptySelection,
  installItems,
  missingDeps,
  nameProblems,
  normalizeCreated,
  normalizePreview,
  type Choice,
  type PreviewItem,
} from '../templates/model';
import { PublishDialog } from '../templates/PublishDialog';

const item = (over: Partial<PreviewItem>): PreviewItem => ({
  kind: 'employee', key: 'k1', name: 'Ada', conflict: false, existing_id: null, needs: [], ...over, new_name: over.new_name ?? over.name ?? 'Ada',
});

beforeEach(() => {
  teamQueryClient.clear();
  for (const fn of Object.values(api)) fn.mockReset();
  api.get.mockResolvedValue([]);
  api.post.mockResolvedValue({});
  confirm.mockClear();
  space.role = 'owner';
  space.myId = 'u1';
});

afterEach(cleanup);

describe('template model', () => {
  it('reads preview items tolerantly (plural kinds, missing new_name, junk rows)', () => {
    expect(
      normalizePreview([
        { kind: 'employees', key: 'e1', name: 'Ada', conflict: true, new_name: 'Ada 2', engine: 'codex', env_keys: ['TOKEN'] },
        { kind: 'skill', key: 's1', name: 'lint', existing_id: 'sk9' },
        { kind: 'squad', key: 'q1', name: 'Core', needs: ['e1'] },
        { kind: 'unknown', key: 'x' },
        null,
        { kind: 'squad' },
      ]),
    ).toEqual([
      { kind: 'employee', key: 'e1', name: 'Ada', new_name: 'Ada 2', conflict: true, existing_id: null, needs: [], engine: 'codex', env_keys: ['TOKEN'] },
      { kind: 'skill', key: 's1', name: 'lint', new_name: 'lint', conflict: false, existing_id: 'sk9', needs: [] },
      { kind: 'squad', key: 'q1', name: 'Core', new_name: 'Core', conflict: false, existing_id: null, needs: ['e1'] },
    ]);
    expect(normalizePreview(undefined)).toEqual([]);
  });

  it('defaults: a same-named Skill is reused, everything else is created under the suggested name', () => {
    const items = [
      item({ key: 's1', kind: 'skill', name: 'lint', conflict: true, new_name: 'lint (2)', existing_id: 'sk9' }),
      item({ key: 'e1', name: 'Ada', engine: 'codex' }),
      item({ key: 'p1', kind: 'workflow', name: 'Site', conflict: true, new_name: 'Site (2)', existing_id: 'p9' }),
    ];
    expect(defaultChoices(items)).toEqual({
      s1: { action: 'use', id: 'sk9' },
      e1: { action: 'create', name: 'Ada', runtime: { engine: 'codex', model: '', effort: '' }, env: {} },
      p1: { action: 'create', name: 'Site (2)' },
    });
  });

  it('skipping an item skips what cannot work without it; bringing one back brings back what it needs', () => {
    const needs = { q1: ['e1'], a1: ['q1'], g1: ['e2'] };
    const all: Record<string, Choice> = Object.fromEntries(['e1', 'e2', 'q1', 'a1', 'g1'].map((k) => [k, { action: 'create', name: k }]));
    const revive = (k: string): Choice => ({ action: 'create', name: `new ${k}` });
    const skipped = applyChoice(all, needs, 'e1', { action: 'skip' }, revive);
    expect(Object.entries(skipped).filter(([, c]) => c.action === 'skip').map(([k]) => k)).toEqual(['e1', 'q1', 'a1']);
    const back = applyChoice(skipped, needs, 'a1', { action: 'create', name: 'a1' }, revive);
    expect(back.q1).toEqual({ action: 'create', name: 'new q1' });
    expect(back.e1).toEqual({ action: 'create', name: 'new e1' });
    // 复用本地小队，继续使用它自己的队长。
    const used = applyChoice(skipped, needs, 'q1', { action: 'use', id: 'sq9' }, revive);
    expect(used.e1).toEqual({ action: 'skip' });
    expect(used.a1).toEqual({ action: 'skip' });
  });

  it('stops cascading at reused objects in either direction, including a reused Skill restored by default', () => {
    const needs = { employee: ['skill'], skill: ['tag'], squad: ['employee'] };
    const create = (key: string): Choice => ({ action: 'create', name: key });
    const use: Choice = { action: 'use', id: 'local-skill' };
    const initial = { tag: create('tag'), skill: use, employee: create('employee'), squad: create('squad') };
    const skipped = applyChoice(initial, needs, 'tag', { action: 'skip' }, create);
    expect(skipped).toEqual({ ...initial, tag: { action: 'skip' } });
    const withoutSkill = applyChoice(skipped, needs, 'skill', { action: 'skip' }, create);
    expect(Object.values(withoutSkill).every((choice) => choice.action === 'skip')).toBe(true);
    expect(applyChoice(withoutSkill, needs, 'squad', create('squad'), (k) => k === 'skill' ? use : create(k))).toEqual(skipped);
    expect(applyChoice(skipped, needs, 'skill', create('skill'), create)).toEqual({ ...initial, skill: create('skill') });
  });

  it('flags empty, still-taken and duplicate names of created items only', () => {
    const items = [
      item({ key: 'a', name: 'Ada', new_name: 'Ada 2', conflict: true }),
      item({ key: 'b', name: 'Bob', new_name: 'Bob 2', conflict: true }),
      item({ key: 'c', name: 'Cy' }),
      item({ key: 'd', kind: 'skill', name: 'Bob' }),
    ];
    const make = (names: Record<string, string>): Record<string, Choice> =>
      Object.fromEntries(items.map((i) => [i.key, { action: 'create', name: names[i.key] ?? i.new_name }]));
    expect(nameProblems(items, make({}))).toEqual({});
    expect(nameProblems(items, make({ a: '  ' }))).toEqual({ a: 'empty' });
    expect(nameProblems(items, make({ a: ' ada ' }))).toEqual({ a: 'taken' });
    // 和同类的另一项重名才算；不同类（skill 的 Bob）不算
    expect(nameProblems(items, make({ a: 'cy' }))).toEqual({ a: 'duplicate', c: 'duplicate' });
    expect(nameProblems(items, make({ b: 'Bob' }))).toEqual({ b: 'taken' });
    // 不装、用已有的不查名字
    expect(nameProblems(items, { ...make({ a: '' }), a: { action: 'skip' } })).toEqual({});
  });

  it('install items flatten the employee runtime and trim names', () => {
    expect(
      installItems({
        e1: { action: 'create', name: ' Ada ', runtime: { engine: 'codex', model: 'gpt-x', effort: 'low' }, env: { TOKEN: 'v' } },
        s1: { action: 'use', id: 'sk9' },
        p1: { action: 'create', name: 'Site' },
        a1: { action: 'skip' },
      }),
    ).toEqual({
      e1: { action: 'create', name: 'Ada', engine: 'codex', model: 'gpt-x', effort: 'low', env: { TOKEN: 'v' } },
      s1: { action: 'use', id: 'sk9' },
      p1: { action: 'create', name: 'Site' },
      a1: { action: 'skip' },
    });
  });

  it('reads the install result in all three shapes', () => {
    const preview = [item({ key: 'e1', name: 'Ada', new_name: 'Ada 2', conflict: true }), item({ key: 'p1', kind: 'workflow', name: 'Chip' })];
    expect(normalizeCreated([{ kind: 'employee', id: 'u9', name: 'Ada 2' }])).toEqual([{ kind: 'employee', id: 'u9', name: 'Ada 2' }]);
    expect(normalizeCreated({ workflows: [{ id: 'p9', title: 'Chip' }] })).toEqual([{ kind: 'workflow', id: 'p9', name: 'Chip' }]);
    expect(normalizeCreated({ employees: { e1: 'u9' }, workflows: { p1: 'p9' } }, preview, { e1: 'Robert' })).toEqual([
      { kind: 'employee', id: 'u9', name: 'Robert' },
      { kind: 'workflow', id: 'p9', name: 'Chip' },
    ]);
    expect(normalizeCreated(null)).toEqual([]);
  });

  it('keeps projects and goals from published snapshots and installs a nested workflow with its project', () => {
    const projects = [{ key: 'p1', title: 'Site', workflow_key: 'w1' }];
    const goals = [{ key: 'g1', title: 'Launch' }];
    const workflows = [{ key: 'w1', name: 'Review' }];
    expect(contentItems({ projects, goals, workflows })).toEqual([
      { kind: 'project', key: 'p1', name: 'Site' }, { kind: 'goal', key: 'g1', name: 'Launch' },
    ]);
    expect(contentItems({ workflows })).toEqual([{ kind: 'workflow', key: 'w1', name: 'Review' }]);
  });

  it('withdraw is allowed when the server says so, otherwise only for my own templates', () => {
    expect(canWithdraw({ id: 't', name: 'x', published_by: 'u1' }, 'u1')).toBe(true);
    expect(canWithdraw({ id: 't', name: 'x', published_by: 'u2' }, 'u1')).toBe(false);
    expect(canWithdraw({ id: 't', name: 'x', published_by: 'u2', can_withdraw: true }, 'u1')).toBe(true);
    expect(canWithdraw({ id: 't', name: 'x', published_by: 'u1', can_withdraw: false }, 'u1')).toBe(false);
    expect(canWithdraw({ id: 't', name: 'x', published_by: 'u1' }, null)).toBe(false);
  });

  it('lists missing dependencies of checked items and adds them', () => {
    const deps = [
      { kind: 'employee' as const, id: 'e1', name: 'Ada', needs: [{ kind: 'skill' as const, id: 's1', name: 'lint' }, { kind: 'skill' as const, id: 's2', name: 'fmt' }] },
      { kind: 'squad' as const, id: 'q1', name: 'Crew', needs: [{ kind: 'employee' as const, id: 'e2', name: 'Bob' }] },
    ];
    const sel = { ...emptySelection(), employee: ['e1'], skill: ['s2'] };
    const missing = missingDeps(deps, sel);
    expect(missing).toEqual([{ ...deps[0], needs: [{ kind: 'skill', id: 's1', name: 'lint' }] }]);
    expect(missingDeps(deps, addMissing(sel, missing))).toEqual([]);
  });
});

describe('TemplatesSettings', () => {
  const templates = [
    { id: 't1', name: 'Mine', published_by: 'u1', published_by_name: 'Me', source_space_name: 'Chip', summary: { employees: 2 }, install_count: 3 },
    { id: 't2', name: 'Theirs', published_by: 'u2', published_by_name: 'Bob' },
  ];
  const detail = {
    ...templates[0],
    content: { employees: [{ key: 'e1', name: 'Ada' }, { key: 'e2', name: 'Grace' }], skills: [{ key: 's1', name: 'lint' }] },
  };
  const serveLibrary = (list: unknown[] = templates) =>
    api.get.mockImplementation(async (path: string) => (path === '/team/v1/templates' ? list : path === '/team/v1/templates/t1' ? detail : {}));
  const renderPage = () =>
    render(<MemoryRouter initialEntries={['/team/s1/settings?tab=templates']}><TemplatesSettings /></MemoryRouter>);
  const open = async (name: string) => {
    fireEvent.click(await screen.findByRole('button', { name }));
    return within(await screen.findByRole('dialog', { name }));
  };

  it('lists the library and opens a template to see everything in it', async () => {
    serveLibrary();
    renderPage();
    const row = await screen.findByRole('button', { name: 'Mine' });
    expect(row.textContent).toContain('count.employee(2)');
    expect(row.textContent).toContain('card.from(Chip)');
    const drawer = await open('Mine');
    expect(await drawer.findByText('Ada')).toBeTruthy();
    expect(drawer.getByText('Grace')).toBeTruthy();
    expect(within(drawer.getByRole('region', { name: 'kinds.skill' })).getByText('lint')).toBeTruthy();
    expect(api.get).toHaveBeenCalledWith('/team/v1/templates/t1');
  });

  it('shows the template employees on the cover and the assigned employees on the squad avatar', async () => {
    const employees = [
      { key: 'e1', name: 'Ada', avatar: 'preset:steins-gate/kurisu' },
      { key: 'e2', name: 'Grace', avatar: 'preset:steins-gate/mayuri' },
      { key: 'e3', name: 'Lin', avatar: 'preset:steins-gate/okabe' },
      { key: 'e4', name: 'Kim' },
    ];
    api.get.mockImplementation(async (path: string) => {
      if (path === '/team/v1/templates') return templates;
      if (path !== '/team/v1/templates/t1') return {};
      return {
        ...templates[0],
        content: { employees, squads: [
          { key: 'q1', name: 'Core', leader_key: 'e3', members: [{ employee_key: 'e2' }] },
          { key: 'q2', name: 'Special', avatar: '⭐', leader_key: 'e1' },
        ] },
      };
    });
    renderPage();
    const drawer = await open('Mine');
    const section = await drawer.findByRole('region', { name: 'kinds.squad' });
    const presets = (root: Element) => [...root.querySelectorAll('[data-avatar-preset]')]
      .map((el) => el.getAttribute('data-avatar-preset'));
    const cover = screen.getByRole('dialog', { name: 'Mine' }).querySelector('[data-avatar-collage]')!;
    expect(presets(cover)).toEqual(['steins-gate/kurisu', 'steins-gate/mayuri', 'steins-gate/okabe']);
    expect(presets(section.querySelector('[data-avatar-collage]')!)).toEqual(['steins-gate/okabe', 'steins-gate/mayuri']);
    expect(section.querySelector('[data-avatar="squad"]')?.textContent).toBe('⭐');
  });

  it('owner installs from the drawer; withdraw only on own templates', async () => {
    serveLibrary();
    renderPage();
    expect(await screen.findByRole('button', { name: 'publish.open' })).toBeTruthy();
    const mine = await open('Mine');
    expect(mine.getByRole('button', { name: 'library.withdraw' })).toBeTruthy();
    fireEvent.click(mine.getByRole('button', { name: 'library.install' }));
    expect(await screen.findByRole('dialog', { name: 'install.title(Mine)' })).toBeTruthy();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const theirs = await open('Theirs');
    expect(theirs.queryByRole('button', { name: 'library.withdraw' })).toBeNull();
    expect(theirs.getByRole('button', { name: 'library.install' })).toBeTruthy();
  });

  it('plain members only browse: no publish, no install, a hint why', async () => {
    space.role = 'member';
    serveLibrary();
    renderPage();
    const drawer = await open('Mine');
    expect(screen.queryByRole('button', { name: 'publish.open' })).toBeNull();
    expect(drawer.queryByRole('button', { name: 'library.install' })).toBeNull();
    expect(drawer.getByText('detail.memberHint')).toBeTruthy();
  });

  it('withdraw asks first and only calls the API when confirmed', async () => {
    serveLibrary();
    renderPage();
    const drawer = await open('Mine');
    confirm.mockResolvedValueOnce(false);
    fireEvent.click(drawer.getByRole('button', { name: 'library.withdraw' }));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(api.post).not.toHaveBeenCalled();
    fireEvent.click(drawer.getByRole('button', { name: 'library.withdraw' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/templates/t1/withdraw', {}));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Mine' })).toBeNull());
  });

  it('lists installs into this space, flags a newer version and undoes after confirming', async () => {
    const installs = [
      {
        id: 'i1', template_id: 't1', template_name: 'Mine', template_version: 1, latest_version: 2, installed_by_name: 'Me',
        created_at: '2026-11-01T08:00:00Z', status: 'installed',
        items: [{ kind: 'employee', key: 'e1', id: 'u1', name: 'Ada', present: true }, { kind: 'project', key: 'p1', id: 'p1', name: 'Site', present: false }],
      },
      { id: 'i0', template_id: 't2', template_name: 'Theirs', template_version: 1, latest_version: 1, created_at: '2026-10-01T08:00:00Z', status: 'undone', items: [] },
    ];
    api.get.mockImplementation(async (path: string) =>
      path === '/team/v1/templates' ? templates : path === '/team/v1/spaces/s1/template-installs' ? installs : path === '/team/v1/templates/t1' ? detail : {});
    api.post.mockResolvedValue({ removed: [{ kind: 'employee', id: 'u1', name: 'Ada' }], kept: [{ kind: 'project', id: 'p1', name: 'Site', reason: 'has_issues' }] });
    renderPage();
    const rows = await screen.findAllByTestId('template-install-row');
    expect(rows).toHaveLength(2);
    const first = within(rows[0]);
    expect(first.getByText('installs.newer(2)')).toBeTruthy();
    expect(first.getByText('Site').parentElement?.className).toContain('line-through');
    // 撤销过的那条：没有「撤销」、标着已撤销
    expect(within(rows[1]).getByText('installs.undoneBadge')).toBeTruthy();
    expect(within(rows[1]).queryByRole('button', { name: 'installs.undo' })).toBeNull();
    // 看新版本 → 打开模板详情
    fireEvent.click(first.getByRole('button', { name: 'installs.viewNewer' }));
    expect(await screen.findByRole('dialog', { name: 'Mine' })).toBeTruthy();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    confirm.mockResolvedValueOnce(false);
    fireEvent.click(first.getByRole('button', { name: 'installs.undo' }));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(api.post).not.toHaveBeenCalled();
    fireEvent.click(first.getByRole('button', { name: 'installs.undo' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/template-installs/i1/undo', {}));
    const { toast } = await import('@/lib/toast');
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining('installs.keptItem(Site,installs.reason.has_issues')));
  });

  it('members see installs but cannot undo', async () => {
    space.role = 'member';
    api.get.mockImplementation(async (path: string) =>
      path === '/team/v1/spaces/s1/template-installs'
        ? [{ id: 'i1', template_id: 't1', template_name: 'Mine', template_version: 1, latest_version: 1, created_at: '', status: 'installed', items: [{ kind: 'employee', key: 'e1', id: 'u1', name: 'Ada', present: true }] }]
        : []);
    renderPage();
    const [rec] = await screen.findAllByTestId('template-install-row');
    expect(within(rec).queryByRole('button', { name: 'installs.undo' })).toBeNull();
  });

  it('selects all publishable items or a single category and reflects individual changes', async () => {
    api.get.mockImplementation(async (path: string) => {
      if (path.endsWith('/employees')) return [{ id: 'a', name: 'Ada' }, { id: 'b', name: 'Bob' }];
      if (path.endsWith('/skills')) return [{ id: 's', name: 'Lint' }];
      return [];
    });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'publish.open' }));
    const all = await screen.findByRole('checkbox', { name: 'selectAll' });
    const employees = screen.getByRole('checkbox', { name: 'selectGroup(kinds.employee)' });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Ada' }));
    expect(employees).toHaveProperty('indeterminate', true);
    fireEvent.click(employees);
    expect(screen.getByText('selectionCount(2,3)')).toBeTruthy();
    expect(all).toHaveProperty('indeterminate', true);
    fireEvent.click(all);
    expect(screen.getByRole('checkbox', { name: 'Lint' })).toHaveProperty('checked', true);
    fireEvent.click(all);
    expect(screen.getByText('selectionCount(0,3)')).toBeTruthy();
    expect(employees).toHaveProperty('checked', false);
  });

  it('hides the installs section until something has been installed', async () => {
    api.get.mockImplementation(async (path: string) => (path === '/team/v1/templates' ? templates : []));
    renderPage();
    await screen.findByText(templates[0].name);
    expect(screen.queryByText('installs.title')).toBeNull();
  });

  it('a new version is offered only in the template\'s source space, prefilled from what was published', async () => {
    const mine = { ...templates[0], source_space_id: 's1' };
    const theirs = { ...templates[1], source_space_id: 's2', can_withdraw: true };
    const full = { ...mine, description: 'old', content: {}, source_ids: { employee_ids: ['e1', 'gone'] } };
    api.get.mockImplementation(async (path: string) => {
      if (path === '/team/v1/templates') return [mine, theirs];
      if (path === '/team/v1/templates/t1') return full;
      if (path.endsWith('/employees')) return [{ id: 'e1', name: 'Ada' }, { id: 'e2', name: 'Bob' }];
      return [];
    });
    api.post.mockResolvedValue({ ...full, version: 2 });
    renderPage();
    const other = await open('Theirs');
    expect(other.queryByRole('button', { name: 'library.newVersion' })).toBeNull();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const drawer = await open('Mine');
    fireEvent.click(drawer.getByRole('button', { name: 'library.newVersion' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'publish.versionTitle(Mine)' }));
    await waitFor(() => expect(dialog.getByRole('checkbox', { name: 'Ada' })).toHaveProperty('checked', true));
    expect(dialog.getByRole('checkbox', { name: 'Bob' })).toHaveProperty('checked', false);
    expect(dialog.getByLabelText('publish.name')).toHaveProperty('value', 'Mine');
    fireEvent.click(dialog.getByRole('button', { name: 'publish.versionSubmit' }));
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith('/team/v1/templates/t1/versions', {
        name: 'Mine', description: 'old', employee_ids: ['e1'], skill_ids: [], squad_ids: [], workflow_ids: [], label_ids: [], skill_label_ids: [], view_ids: [], quick_action_ids: [], autopilot_ids: [],
      }),
    );
  });

  it('searches the library once it has six or more templates', async () => {
    serveLibrary(Array.from({ length: 6 }, (_, i) => ({ id: `x${i}`, name: `Kit ${i}`, description: i === 3 ? 'chip team' : '' })));
    renderPage();
    await screen.findByRole('button', { name: 'Kit 5' });
    fireEvent.change(screen.getByLabelText('library.search'), { target: { value: 'CHIP' } });
    expect(screen.getByRole('button', { name: 'Kit 3' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Kit 5' })).toBeNull();
    fireEvent.change(screen.getByLabelText('library.search'), { target: { value: 'nothing' } });
    expect(screen.getByText('library.noMatch')).toBeTruthy();
  });
});

describe('PublishDialog', () => {
  it('offers reusable team content and carries required labels into shared views', async () => {
    api.get.mockImplementation(async (path: string) => {
      if (path.endsWith('/workflows')) return { workflows: [{ id: 'w1', name: 'Review' }, { id: 'w0', name: 'Default', is_default: true }] };
      if (path.endsWith('/quick-actions')) return [
        { id: 'qa', name: 'Ask reviewer', visibility: 'public', status: 'active' },
        { id: 'qx', name: 'Private action', visibility: 'private', status: 'active' },
      ];
      if (path.endsWith('/labels')) return [{ id: 'l1', name: 'Blocked' }];
      if (path.endsWith('/issue-views')) return [
        { id: 'v1', name: 'Blockers', shared: true, config: { filters: { label: ['l1'] } } },
        { id: 'v2', name: 'Personal', shared: false },
      ];
      return [];
    });
    render(<PublishDialog spaceId="s1" open onOpenChange={() => {}} />);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Blockers' }));
    fireEvent.click(screen.getByRole('button', { name: 'publish.addDeps' }));
    expect(screen.getByRole('checkbox', { name: 'Blocked' })).toHaveProperty('checked', true);
    expect(screen.getByRole('checkbox', { name: 'Review' })).toBeTruthy();
    expect(screen.getByRole('checkbox', { name: 'Ask reviewer' })).toBeTruthy();
    for (const name of ['Default', 'Private action', 'Personal']) expect(screen.queryByRole('checkbox', { name })).toBeNull();
    expect(api.get).not.toHaveBeenCalledWith('/team/v1/spaces/s1/projects');
    expect(api.get).not.toHaveBeenCalledWith('/team/v1/spaces/s1/goals');
  });

  it('loads all members of a selected squad and adds ordinary employees outside its preview', async () => {
    const employees = ['Alice', 'Bob', 'Chloe', 'Dana'].map((name) => ({ id: name, name }));
    const members = employees.map((e) => ({ member_id: e.id, member_type: 'employee' }));
    api.get.mockImplementation(async (path: string) => {
      if (path.endsWith('/employees')) return employees;
      if (path.endsWith('/quick-actions')) return [{ id: 'qa', name: 'Review', target_type: 'squad', target_id: 'q1', visibility: 'public', status: 'active' }];
      if (path.endsWith('/squads')) return [{ id: 'q1', name: 'Crew', leader_id: 'Alice', member_count: 4, member_preview: members.slice(0, 3) }];
      if (path.endsWith('/squads/q1/members')) return members;
      return [];
    });
    render(<PublishDialog spaceId="s1" open onOpenChange={() => {}} />);
    const crew = await screen.findByRole('checkbox', { name: 'Crew' });
    expect(api.get).not.toHaveBeenCalledWith('/team/v1/squads/q1/members');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Review' }));
    await waitFor(() => expect(api.get).toHaveBeenCalledWith('/team/v1/squads/q1/members'));
    const add = await screen.findByRole('button', { name: 'publish.addDeps' });
    await waitFor(() => expect(add).toHaveProperty('disabled', false));
    fireEvent.click(add);
    expect(crew).toHaveProperty('checked', true);
    for (const e of employees) expect(screen.getByRole('checkbox', { name: e.name })).toHaveProperty('checked', true);
  });

  it('warns about unchecked Skills of a checked employee, adds them, and publishes the ids', async () => {
    api.get.mockImplementation(async (path: string) => {
      if (path.endsWith('/employees')) return [{ id: 'e1', name: 'Ada', skills: [{ id: 'sk1', name: 'lint' }, { id: 'sk2', name: 'unused', enabled: false }] }];
      if (path.endsWith('/skills')) return [{ id: 'sk1', name: 'lint', labels: [{ id: 'sl1', name: 'Engineering' }] }];
      if (path.endsWith('/labels?resource_type=skill')) return [{ id: 'sl1', name: 'Engineering' }];
      return [];
    });
    render(<PublishDialog spaceId="s1" open onOpenChange={() => {}} />);
    const ada = await screen.findByRole('checkbox', { name: 'Ada' });
    expect(screen.getByRole('button', { name: 'publish.submit' })).toHaveProperty('disabled', true);
    expect(screen.getByText('publish.needName')).toBeTruthy();
    expect(screen.getByText(/publish\.excluded/)).toBeTruthy();

    fireEvent.click(ada);
    expect(screen.getByTestId('template-missing-deps').textContent).toContain('publish.deps.employee(Ada,lint)');
    fireEvent.click(screen.getByRole('button', { name: 'publish.addDeps' }));
    expect(screen.queryByTestId('template-missing-deps')).toBeNull();
    expect(screen.getByRole('checkbox', { name: 'lint' })).toHaveProperty('checked', true);

    expect(screen.getByRole('checkbox', { name: 'Engineering' })).toHaveProperty('checked', true);
    fireEvent.change(screen.getByLabelText('publish.name'), { target: { value: ' Crew ' } });
    fireEvent.click(screen.getByRole('button', { name: 'publish.submit' }));
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith('/team/v1/spaces/s1/templates', {
        name: 'Crew', description: '', employee_ids: ['e1'], skill_ids: ['sk1'], squad_ids: [], workflow_ids: [], label_ids: [], skill_label_ids: ['sl1'], view_ids: [], quick_action_ids: [], autopilot_ids: [],
      }),
    );
  });
});

describe('PublishDialog failures', () => {
  it('a failed catalog shows the failure state and retry refetches', async () => {
    api.get.mockRejectedValue(new Error('boom'));
    render(<PublishDialog spaceId="s1" open onOpenChange={() => {}} />);
    const retry = await screen.findByRole('button', { name: 'state.retry' });
    expect(screen.queryByText('publish.nothing')).toBeNull();
    api.get.mockResolvedValue([]);
    fireEvent.click(retry);
    expect(await screen.findByText('publish.nothing')).toBeTruthy();
  });

  it('template_incomplete from the server ticks the missing items and names them', async () => {
    api.get.mockImplementation(async (path: string) => {
      if (path.endsWith('/employees')) return [{ id: 'e1', name: 'Ada', skills: [] }];
      if (path.endsWith('/skills')) return [{ id: 'sk1', name: 'lint' }];
      return [];
    });
    api.post.mockRejectedValueOnce(
      new TeamApiError('incomplete', 'template_incomplete', 422, {
        missing: [{ kind: 'skill', id: 'sk1', name: 'lint', required_by: { kind: 'employee', id: 'e1', name: 'Ada' } }],
      }),
    );
    render(<PublishDialog spaceId="s1" open onOpenChange={() => {}} />);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Ada' }));
    fireEvent.change(screen.getByLabelText('publish.name'), { target: { value: 'Crew' } });
    fireEvent.click(screen.getByRole('button', { name: 'publish.submit' }));
    expect((await screen.findByRole('alert')).textContent).toBe('errors.template_incomplete(lint)');
    expect(screen.getByRole('checkbox', { name: 'lint' })).toHaveProperty('checked', true);
  });
});

describe('InstallDialog', () => {
  // Radix Select 打开时把选中项滚进视野，jsdom 没有 scrollIntoView
  Element.prototype.scrollIntoView ??= () => {};
  const row = (key: string) => within(document.querySelector(`[data-testid="template-preview-row"][data-key="${key}"]`) as HTMLElement);
  const choose = async (label: string, option: string) => {
    fireEvent.keyDown(screen.getByRole('combobox', { name: label }), { key: 'ArrowDown', code: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: option }));
  };

  it('previews each item, reuses, skips with its dependents, renames, fills env and installs', async () => {
    api.post.mockImplementation(async (path: string) => {
      if (path.endsWith('/preview'))
        return {
          version: 2,
          items: [
            { kind: 'skill', key: 's1', name: 'lint', new_name: 'lint (2)', conflict: true, existing_id: 'sk9' },
            { kind: 'employee', key: 'e1', name: 'Ada', new_name: 'Ada (2)', conflict: true, engine: 'claude', env_keys: ['TOKEN'] },
            { kind: 'employee', key: 'e2', name: 'Bob', new_name: 'Bob', conflict: false, engine: 'claude' },
            { kind: 'squad', key: 'q1', name: 'Core', new_name: 'Core', conflict: false, needs: ['e2'] },
            { kind: 'autopilot', key: 'a1', name: 'Nightly', new_name: 'Nightly', conflict: false, needs: ['e1'] },
          ],
          existing: { employee: [{ id: 'u-old', name: 'Ada' }], skill: [{ id: 'sk9', name: 'lint' }], squad: [], project: [] },
        };
      if (path.endsWith('/install')) return { created: { employees: { e1: 'u-new' }, autopilots: [{ id: 'ap-new', title: 'Nightly' }] } };
      return {};
    });
    render(
      <MemoryRouter>
        <InstallDialog spaceId="s1" template={{ id: 't1', name: 'Crew' }} open onOpenChange={() => {}} />
      </MemoryRouter>,
    );
    const rename = await screen.findByLabelText('install.renameLabel(Ada)');
    expect(rename).toHaveProperty('value', 'Ada (2)');
    expect(api.post).toHaveBeenCalledWith('/team/v1/templates/t1/preview', { space_id: 's1' });
    // 撞名的 Skill 默认接上同名的那个，不出改名框
    expect(screen.getByRole('combobox', { name: 'install.actionLabel(lint)' }).textContent).toContain('install.action.use(lint)');
    expect(screen.queryByLabelText('install.renameLabel(lint)')).toBeNull();

    fireEvent.change(rename, { target: { value: 'Ada' } });
    expect(screen.getByText('install.problem.taken')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'install.submitCount(4)' })).toHaveProperty('disabled', true);
    fireEvent.change(rename, { target: { value: 'Ada Lovelace' } });
    fireEvent.change(screen.getByLabelText('install.envLabel(Ada,TOKEN)'), { target: { value: 'glpat-x' } });

    // Bob 不装 → 离不开他的小队一起不装，并写明原因
    await choose('install.actionLabel(Bob)', 'install.action.skip');
    expect(screen.getByRole('combobox', { name: 'install.actionLabel(Core)' }).textContent).toContain('install.action.skip');
    expect(screen.getByText('install.skippedBecause(Bob)')).toBeTruthy();

    // 默认那套没选好模型前装不了；选好后按钮写着要装几项
    const installButton = screen.getByRole('button', { name: 'install.submitCount(2)' });
    expect(installButton).toHaveProperty('disabled', true);
    fireEvent.click(screen.getByRole('button', { name: 'pick-codex' }));
    fireEvent.click(installButton);
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith('/team/v1/templates/t1/install', {
        space_id: 's1',
        items: {
          s1: { action: 'use', id: 'sk9' },
          e1: { action: 'create', name: 'Ada Lovelace', engine: 'codex', model: 'gpt-x', effort: '', env: { TOKEN: 'glpat-x' } },
          e2: { action: 'skip' },
          q1: { action: 'skip' },
          a1: { action: 'create', name: 'Nightly' },
        },
      }),
    );
    expect(await screen.findByRole('button', { name: 'install.openItem(Ada Lovelace)' })).toBeTruthy();
    expect(screen.getByText('install.autopilotsPaused')).toBeTruthy();
    expect(screen.getByText('install.undoHint')).toBeTruthy();
  });

  it('requires a local project for a filtered shared view and explicitly offers a matching workflow status', async () => {
    api.post.mockImplementation(async (path: string) => path.endsWith('/preview') ? {
      items: [{ kind: 'view', key: 'v1', name: 'Waiting', bindings: [
        { key: 'project1', kind: 'project', name: 'Website', required: true },
        { key: 'qa', kind: 'status', name: 'QA', required: false, workflow_key: 'w1' },
      ] }],
      existing: { project: [{ id: 'local', name: 'Our website' }], status: [] },
    } : { created: { views: [{ id: 'v2', name: 'Waiting' }] } });
    render(<MemoryRouter><InstallDialog spaceId="s1" template={{ id: 't1', name: 'Kit' }} open onOpenChange={() => {}} /></MemoryRouter>);
    const install = await screen.findByRole('button', { name: 'install.submitCount(1)' });
    expect(install).toHaveProperty('disabled', true);
    await choose('install.binding.project(Website)', 'Our website');
    await choose('install.binding.status(QA)', 'install.workflowStatus');
    fireEvent.click(install);
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/templates/t1/install', {
      space_id: 's1', items: { v1: { action: 'create', name: 'Waiting', bindings: { project1: 'local', qa: null } } },
    }));
  });

  it('an employee mapped onto an existing one sends its id; one with its own runtime keeps it', async () => {
    api.post.mockImplementation(async (path: string) => {
      if (path.endsWith('/preview'))
        return {
          items: [
            { kind: 'employee', key: 'e1', name: 'Ada', new_name: 'Ada', engine: 'claude' },
            { kind: 'employee', key: 'e2', name: 'Bob', new_name: 'Bob', engine: 'codex' },
            { kind: 'autopilot', key: 'a1', name: 'Nightly', new_name: 'Nightly', needs: ['e1'] },
          ],
          existing: { employee: [{ id: 'u-old', name: 'Old hand' }] },
        };
      return { created: {} };
    });
    render(
      <MemoryRouter>
        <InstallDialog spaceId="s1" template={{ id: 't1', name: 'Crew' }} open onOpenChange={() => {}} />
      </MemoryRouter>,
    );
    await screen.findByRole('combobox', { name: 'install.actionLabel(Ada)' });
    // 模板里两种引擎：多数那个当默认，另一名员工默认单独设置
    expect(row('e1').getByRole('checkbox', { name: 'install.customRuntime' })).toHaveProperty('checked', false);
    expect(row('e2').getByRole('checkbox', { name: 'install.customRuntime' })).toHaveProperty('checked', true);
    await choose('install.actionLabel(Ada)', 'install.action.use(Old hand)');
    const [own] = screen.getAllByRole('button', { name: 'pick-codex' });
    fireEvent.click(own);
    fireEvent.click(screen.getByRole('button', { name: 'install.submitCount(2)' }));
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith('/team/v1/templates/t1/install', {
        space_id: 's1',
        items: {
          e1: { action: 'use', id: 'u-old' },
          e2: { action: 'create', name: 'Bob', engine: 'codex', model: 'gpt-x', effort: '', env: {} },
          a1: { action: 'create', name: 'Nightly' },
        },
      }),
    );
  });

  it('without a template it starts from the library', async () => {
    api.get.mockResolvedValue([{ id: 't1', name: 'Crew' }]);
    api.post.mockResolvedValue({ items: [] });
    render(
      <MemoryRouter>
        <InstallDialog spaceId="s1" template={null} open onOpenChange={() => {}} />
      </MemoryRouter>,
    );
    const card = await screen.findByRole('group', { name: 'Crew' });
    fireEvent.click(within(card).getByRole('button', { name: 'install.pick' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/templates/t1/preview', { space_id: 's1' }));
    expect(screen.getByRole('button', { name: 'install.back' })).toBeTruthy();
  });
});
