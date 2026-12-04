// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn() }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => (o ? `${k}(${Object.values(o).join('|')})` : k),
    i18n: { language: 'zh-CN' },
  }),
}));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ dataOwnerId: 'u1', user: { id: 'awb:u1' } }) }));
vi.mock('@/components/title-bar/WindowControls', () => ({ WindowControls: () => null }));
vi.mock('../TeamDeepLinkHost', () => ({ TeamDeepLinkHost: () => null }));
vi.mock('../api', async (orig) => ({ ...(await orig<typeof import('../api')>()), teamApi: api }));
vi.mock('../useTeamMe', () => ({
  completeOnboarding: () => api.post('/team/v1/me/onboarding/complete', {}),
}));
// 引擎 / 模型 / 思考强度的控件另有单测；这里点一下就当选好了 Codex 的某个模型（Amadeus 和模板员工共用这一组）
vi.mock('../employees/EmployeeForm', () => ({
  EngineModelFields: ({ disabled, onChange }: { disabled?: boolean; onChange: (p: object) => void }) => (
    <button type="button" disabled={disabled} onClick={() => onChange({ engine: 'codex', model: 'm-codex', effort: 'high' })}>
      pick runtime
    </button>
  ),
  Field: ({ label, children }: { label: string; children: React.ReactNode }) => (
    <div>
      <span>{label}</span>
      {children}
    </div>
  ),
}));

import { TeamApiError } from '../api';
import { loadMode } from '../modeStore';
import { ModeSwitcher } from '../ModeSwitcher';
import { needsOnboarding } from '../onboarding/onboardingCommon';
import { TeamOnboarding } from '../onboarding/TeamOnboarding';
import { teamQueryClient } from '../query/client';
import { spaceListOptions } from '../query/queries';

const SPACE = { id: 's9', name: 'Acme', slug: 'acme', role: 'owner' };
const TEMPLATE = { id: 't1', name: 'Starter kit', summary: { employees: 1 } };
/** 详情接口返回的快照：每一类都有一项，互相用 key 引用 */
const DETAIL = {
  ...TEMPLATE,
  published_by_name: 'Bob',
  content: {
    employees: [{ key: 'e1', name: 'Ada', description: 'writes code', instructions: 'be careful', skill_keys: ['s1'], env_keys: ['GIT_TOKEN'] }],
    skills: [{ key: 's1', name: 'lint rules', description: 'how to lint', label_keys: ['sl1'], files: [{ path: 'a.md' }] }],
    skill_labels: [{ key: 'sl1', name: 'Engineering', color: '#123456' }],
    squads: [{ key: 'q1', name: 'Core', leader_key: 'e1', members: [] }],
    labels: [{ key: 'l1', name: 'Blocked' }],
    views: [{ key: 'v1', name: 'Blocked work', config: {} }],
    workflows: [{ key: 'w1', name: 'Delivery', steps: [{ status_key: 'todo' }, { status_key: 'qa', status: { name: 'QA' } }] }],
    autopilots: [{ key: 'a1', title: 'Nightly', assignee: { type: 'employee', key: 'e1' }, triggers: [{ cron_expression: '0 2 * * *', timezone: 'UTC' }] }],
    quick_actions: [{ key: 'x1', name: 'Review', description: '', prompt: 'Check this issue', target_type: 'employee', target_key: 'e1' }],
  },
  needs: { e1: ['s1'], s1: ['sl1'], q1: ['e1'], a1: ['e1'], x1: ['e1'], v1: ['l1'] },
};

function Where() {
  const loc = useLocation();
  return <div data-testid="where">{loc.pathname + loc.search}</div>;
}

function renderFlow(back?: string) {
  return render(
    <MemoryRouter initialEntries={[{ pathname: '/team-onboarding', state: back ? { back } : null }]}>
      <Routes>
        <Route path="/team-onboarding" element={<TeamOnboarding />} />
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  );
}

const where = () => screen.getByTestId('where').textContent;
const fillName = () => fireEvent.change(screen.getByLabelText('create.name'), { target: { value: 'Acme' } });
const createButton = () => screen.getByRole('button', { name: 'onboarding.create' });
const create = () => fireEvent.click(createButton());
const assistant = () => within(screen.getByRole('region', { name: 'onboarding.assistant' }));
const pickRuntime = () => fireEvent.click(assistant().getByRole('button', { name: 'pick runtime' }));
/** 「从哪开始」下拉：按钮上写着当前选的起点 */
const startPicker = () => screen.getByRole('button', { name: 'onboarding.startTitle' });
const pickStart = async (name: string) => {
  fireEvent.click(startPicker());
  fireEvent.click(await screen.findByRole('option', { name }));
};
const pickTemplate = () => pickStart('Starter kit');
const RUNTIME = { engine: 'codex', model: 'm-codex', effort: 'high' };
/** 模板里全部新建、用模板里的名字；员工用「团队助手」那一套运行设置 */
const ALL_ITEMS = {
  sl1: { action: 'create', name: 'Engineering' },
  s1: { action: 'create', name: 'lint rules' },
  e1: { action: 'create', name: 'Ada', ...RUNTIME, env: {} },
  q1: { action: 'create', name: 'Core' },
  l1: { action: 'create', name: 'Blocked' },
  v1: { action: 'create', name: 'Blocked work' },
  w1: { action: 'create', name: 'Delivery' },
  a1: { action: 'create', name: 'Nightly' },
  x1: { action: 'create', name: 'Review' },
};
/** 选好模板、等快照到了（每项前面有勾） */
const pickTemplateLoaded = async () => {
  await pickTemplate();
  await screen.findByLabelText('detail.include(Ada)');
};
const BEA = (sid: string) => `/team/v1/spaces/${sid}/employees/kwork`;

/** 建空间成功；`install` 决定装模板的结果 */
function serve(install: () => Promise<unknown> = async () => ({ created: [] })) {
  api.get.mockImplementation(async (path: string) =>
    path === '/team/v1/templates' ? [TEMPLATE] : path === '/team/v1/templates/t1' ? DETAIL : []);
  api.post.mockImplementation(async (path: string) => {
    if (path === '/team/v1/spaces') return SPACE;
    if (path === '/team/v1/templates/t1/install') return install();
    if (path.endsWith('/employees/kwork')) return { id: 'b1' };
    return {};
  });
}

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  teamQueryClient.clear();
  for (const fn of Object.values(api)) fn.mockReset();
  serve();
});
afterEach(() => {
  vi.restoreAllMocks();
  cleanup();
  localStorage.clear();
});

describe('needsOnboarding', () => {
  it('only for someone who never entered Team and has no team space', () => {
    expect(needsOnboarding({ onboarded_at: null }, 0)).toBe(true);
    expect(needsOnboarding({ onboarded_at: '2026-10-27T00:00:00Z' }, 0)).toBe(false);
    expect(needsOnboarding({ onboarded_at: null }, 1)).toBe(false);
    expect(needsOnboarding(null, 0)).toBe(false);
  });
});

describe('TeamOnboarding', () => {
  it('one page: blank space + Amadeus with the chosen engine, model and effort → Amadeus chat', async () => {
    renderFlow();
    fillName();
    // Amadeus 默认开着，模型没选好前不能创建
    expect(screen.getByRole('switch', { name: 'onboarding.amadeus.enable' }).getAttribute('aria-checked')).toBe('true');
    expect(createButton()).toHaveProperty('disabled', true);
    pickRuntime();
    create();
    await waitFor(() => expect(where()).toBe('/team/s9/chat?employee=b1'));
    expect(api.post).toHaveBeenCalledWith('/team/v1/spaces', { name: 'Acme', slug: 'acme', issue_prefix: 'ACME' });
    expect(api.post).toHaveBeenCalledWith(BEA('s9'), { engine: 'codex', model: 'm-codex', effort: 'high', language: 'zh' });
    expect(loadMode('u1')).toBe('team:s9');
    expect(teamQueryClient.getQueryData(spaceListOptions().queryKey)).toEqual([SPACE]);
    expect(api.post).toHaveBeenCalledWith('/team/v1/me/onboarding/complete', {});
  });

  it('with Amadeus turned off: creates only the space and opens the issues page', async () => {
    renderFlow();
    fillName();
    fireEvent.click(screen.getByRole('switch', { name: 'onboarding.amadeus.enable' }));
    expect(assistant().queryByRole('button', { name: 'pick runtime' })).toBeNull();
    create();
    await waitFor(() => expect(where()).toBe('/team/s9/issues'));
    expect(api.post).not.toHaveBeenCalledWith(BEA('s9'), expect.anything());
    expect(api.post).toHaveBeenCalledWith('/team/v1/me/onboarding/complete', {});
  });

  it('cancel goes back to where the user came from without creating anything', async () => {
    renderFlow('/team/s1/projects?tab=x');
    fillName();
    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }));
    await waitFor(() => expect(where()).toBe('/team/s1/projects?tab=x'));
    expect(api.post).toHaveBeenCalledWith('/team/v1/me/onboarding/complete', {});
    expect(api.post).not.toHaveBeenCalledWith('/team/v1/spaces', expect.anything());
  });

  it('the back button also returns to where the user came from', async () => {
    renderFlow('/team/s1/issues');
    fireEvent.click(screen.getByRole('button', { name: 'onboarding.back' }));
    await waitFor(() => expect(where()).toBe('/team/s1/issues'));
  });

  it('cancel without a known origin goes to Solo', async () => {
    renderFlow();
    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }));
    await waitFor(() => expect(where()).toBe('/cc-agent'));
  });

  it('from a template: one engine and model for the template employees and Amadeus', async () => {
    renderFlow();
    fillName();
    expect(startPicker().textContent).toBe('onboarding.blank');
    await pickTemplateLoaded();
    expect(startPicker().textContent).toBe('Starter kit');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(createButton()).toHaveProperty('disabled', true);
    expect(screen.getAllByRole('button', { name: 'pick runtime' })).toHaveLength(1);
    pickRuntime();
    create();
    await waitFor(() => expect(where()).toBe('/team/s9/chat?employee=b1'));
    expect(api.post).toHaveBeenCalledWith('/team/v1/templates/t1/install', { space_id: 's9', items: ALL_ITEMS });
    expect(api.post).toHaveBeenCalledWith(BEA('s9'), { ...RUNTIME, language: 'zh' });
  });

  it('from a template with Amadeus off: still asks for the engine and model, installs, then opens issues', async () => {
    renderFlow();
    fillName();
    await pickTemplateLoaded();
    fireEvent.click(screen.getByRole('switch', { name: 'onboarding.amadeus.enable' }));
    expect(createButton()).toHaveProperty('disabled', true);
    pickRuntime();
    create();
    await waitFor(() => expect(where()).toBe('/team/s9/issues'));
    expect(api.post).toHaveBeenCalledWith('/team/v1/templates/t1/install', { space_id: 's9', items: ALL_ITEMS });
    expect(api.post).not.toHaveBeenCalledWith(BEA('s9'), expect.anything());
  });

  it('shows Amadeus with its default avatar (Kurisu in the lab coat)', () => {
    renderFlow();
    const face = screen.getByRole('region', { name: 'onboarding.assistant' }).querySelector('[data-avatar-preset]');
    expect(face?.getAttribute('data-avatar-preset')).toBe('steins-gate/kurisu');
  });

  it('a picked template shows everything in it, not only the digital employees', async () => {
    renderFlow();
    await pickTemplateLoaded();
    const section = async (kind: string) => within(await screen.findByRole('region', { name: `kinds.${kind}` }));
    const emp = await section('employee');
    expect(emp.getByText('Ada')).toBeTruthy();
    expect(emp.getByText('lint rules')).toBeTruthy();
    expect(emp.getByText('detail.fillEnv(GIT_TOKEN)')).toBeTruthy();
    expect((await section('squad')).getByText('Core')).toBeTruthy();
    expect((await section('skill')).getByText(/detail\.usedBy\(Ada\)/)).toBeTruthy();
    expect((await section('skill')).getByText('Engineering')).toBeTruthy();
    expect((await section('skill_label')).getByText('Engineering')).toBeTruthy();
    expect((await section('label')).getByText('Blocked')).toBeTruthy();
    expect((await section('view')).getByText('Blocked work')).toBeTruthy();
    expect((await section('workflow')).getByText(/QA/)).toBeTruthy();
    expect((await section('autopilot')).getByText('detail.paused')).toBeTruthy();
    expect((await section('quick_action')).getByText('Check this issue')).toBeTruthy();
    expect(api.get).toHaveBeenCalledWith('/team/v1/templates/t1');
    // 摘要：名称还没填、Amadeus + 模板里的 1 名员工、建好去对话
    expect(screen.getByTestId('onboarding-summary').textContent).toBe(
      'onboarding.unnamed · onboarding.summaryEmployees(2) · onboarding.summaryTemplate(Starter kit)',
    );
  });

  it('clears the template selection and restores dependencies when an item is picked again', async () => {
    renderFlow();
    await pickTemplateLoaded();
    const clear = screen.getByRole('button', { name: 'clearSelection' });
    fireEvent.click(clear);
    expect(clear).toHaveProperty('disabled', true);
    expect(screen.getByText('selectionCount(0|9)')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('detail.include(Core)'));
    expect(screen.getByLabelText('detail.include(Ada)')).toHaveProperty('checked', true);
    expect(clear).toHaveProperty('disabled', false);
  });

  it('unticking an employee also unticks what cannot work without it; only the ticked items get created', async () => {
    renderFlow();
    fillName();
    await pickTemplateLoaded();
    fireEvent.click(screen.getByLabelText('detail.include(Engineering)'));
    for (const name of ['Engineering', 'lint rules', 'Ada', 'Core', 'Nightly', 'Review'])
      expect(screen.getByLabelText(`detail.include(${name})`)).toHaveProperty('checked', false);
    expect(screen.getByLabelText('detail.include(Delivery)')).toHaveProperty('checked', true);
    // 勾回小队：它离不开的队长 Ada 一起勾回来
    fireEvent.click(screen.getByLabelText('detail.include(Core)'));
    for (const name of ['Ada', 'lint rules', 'Engineering'])
      expect(screen.getByLabelText(`detail.include(${name})`)).toHaveProperty('checked', true);
    fireEvent.click(screen.getByLabelText('detail.include(lint rules)'));
    expect(screen.getByTestId('onboarding-summary').textContent).toContain('onboarding.summaryEmployees(1)');
    pickRuntime();
    create();
    await waitFor(() => expect(where()).toBe('/team/s9/chat?employee=b1'));
    const skip = { action: 'skip' };
    expect(api.post).toHaveBeenCalledWith('/team/v1/templates/t1/install', {
      space_id: 's9',
      items: { sl1: ALL_ITEMS.sl1, s1: skip, e1: skip, q1: skip, l1: ALL_ITEMS.l1, v1: ALL_ITEMS.v1, w1: ALL_ITEMS.w1, a1: skip, x1: skip },
    });
  });

  it('searches the library once it has six or more templates', async () => {
    const many = Array.from({ length: 6 }, (_, i) => ({ id: `t${i + 1}`, name: `Kit ${i + 1}`, summary: { employees: 1 } }));
    api.get.mockImplementation(async (path: string) => (path === '/team/v1/templates' ? many : []));
    renderFlow();
    const trigger = startPicker();
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue(new DOMRect(40, 40, 160, 32));
    vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(1200);
    vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(1000);
    fireEvent.click(trigger);
    await screen.findByRole('option', { name: 'Kit 6' });
    fireEvent.change(screen.getByPlaceholderText('picker.search'), { target: { value: 'kit 4' } });
    const list = within(screen.getByRole('listbox', { name: 'onboarding.startTitle' }));
    expect(list.getAllByRole('option').map((o) => o.textContent)).toEqual(['Kit 4']);
    expect(screen.queryByRole('option', { name: 'Kit 6' })).toBeNull();
  });

  it('a failed template install keeps the created space, says so, and retry only does what is left', async () => {
    let fail = true;
    serve(async () => {
      if (fail) throw new TeamApiError('boom', 'template_not_found', 404);
      return { created: [] };
    });
    renderFlow();
    fillName();
    await pickTemplateLoaded();
    pickRuntime();
    create();
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('onboarding.installFailed(Acme|errors.template_not_found(errors.generic))');
    // 空间已建好：字段锁住、不能再取消，按钮变成重试；Amadeus 还没启用
    expect(screen.getByLabelText('create.name')).toHaveProperty('disabled', true);
    expect(startPicker()).toHaveProperty('disabled', true);
    expect(screen.queryByRole('button', { name: 'common.cancel' })).toBeNull();
    expect(api.post).not.toHaveBeenCalledWith(BEA('s9'), expect.anything());
    expect(loadMode('u1')).toBe('team:s9');

    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'onboarding.retry' }));
    await waitFor(() => expect(where()).toBe('/team/s9/chat?employee=b1'));
    expect(api.post.mock.calls.filter(([p]) => p === '/team/v1/spaces')).toHaveLength(1);
  });

  it('a failed Amadeus enable keeps the space; the user can retry it or open the space', async () => {
    let fail = true;
    api.post.mockImplementation(async (path: string) => {
      if (path === '/team/v1/spaces') return SPACE;
      if (path === BEA('s9')) {
        if (fail) throw new TeamApiError('no model', 'team_employee_no_model', 400);
        return { id: 'b1' };
      }
      return {};
    });
    renderFlow();
    fillName();
    pickRuntime();
    create();
    expect((await screen.findByRole('alert')).textContent).toContain('onboarding.amadeusFailed(Acme|');
    expect(screen.getByRole('button', { name: 'onboarding.enterSpace' })).toBeTruthy();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'onboarding.retry' }));
    await waitFor(() => expect(where()).toBe('/team/s9/chat?employee=b1'));
    expect(api.post.mock.calls.filter(([p]) => p === '/team/v1/spaces')).toHaveLength(1);
  });

  it('after a failure the user can open the space instead', async () => {
    serve(async () => {
      throw new TeamApiError('boom', 'template_not_found', 404);
    });
    renderFlow();
    fillName();
    await pickTemplateLoaded();
    pickRuntime();
    create();
    fireEvent.click(await screen.findByRole('button', { name: 'onboarding.enterSpace' }));
    await waitFor(() => expect(where()).toBe('/team/s9/issues'));
    expect(api.post).toHaveBeenCalledWith('/team/v1/me/onboarding/complete', {});
  });
});

describe('entry point', () => {
  const state = (n: number) => ({
    spaces: Array.from({ length: n }, (_, i) => ({ id: `s${i}`, name: `S${i}`, icon: null })),
    unread: {}, loaded: true, refresh: () => {},
  }) as never;

  it.each([0, 2])('「新建团队空间」 opens the full-page flow and cancel returns to the page it came from (%i spaces)', async (n) => {
    render(
      <MemoryRouter initialEntries={['/cc-agent?x=1']}>
        <ModeSwitcher current="solo" state={state(n)} />
        <Routes>
          <Route path="/team-onboarding" element={<TeamOnboarding />} />
          <Route path="*" element={<Where />} />
        </Routes>
      </MemoryRouter>,
    );
    const trigger = screen.getByRole('button', { name: 'switcher.label' });
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: 'mouse' });
    if (trigger.getAttribute('aria-expanded') !== 'true') fireEvent.keyDown(trigger, { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'switcher.createSpace' }));
    fireEvent.click(await screen.findByRole('button', { name: 'common.cancel' }));
    await waitFor(() => expect(where()).toBe('/cc-agent?x=1'));
  });
});
