// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn() }));
const confirm = vi.hoisted(() => vi.fn(async () => true));
const me = vi.hoisted(() => ({ current: null as { id: string } | null }));
const spaceRole = vi.hoisted(() => ({ current: 'owner' }));
const spaceSettings = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));

const pick = (trigger: HTMLElement) => fireEvent.keyDown(trigger, { key: 'ArrowDown', code: 'ArrowDown' });

vi.mock('react-i18next', async (orig) => ({
  ...(await orig<typeof import('react-i18next')>()),
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => (o ? `${k}(${Object.values(o).join(',')})` : k),
    i18n: { language: 'en' },
  }),
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm }) }));
vi.mock('../events', () => ({ useTeamEvents: () => {} }));
vi.mock('../useTeamMe', () => ({ useTeamMe: () => me.current }));
vi.mock('../nav', async (orig) => ({
  ...(await orig<typeof import('../nav')>()),
  useTeamSpaceId: () => 's1',
  teamPath: (s: string, p = '') => `/team/${s}/${p}`,
}));
vi.mock('../api', async (orig) => ({ ...(await orig<typeof import('../api')>()), teamApi: api }));
vi.mock('../spaces/useSpace', () => ({
  useSpace: () => ({ space: { id: 's1', role: spaceRole.current, settings: spaceSettings.current }, refresh: vi.fn() }),
}));
vi.mock('../issues/catalog', () => ({
  IssueCatalogProvider: ({ children }: { children: unknown }) => children,
  useIssueCatalog: () => ({
    spaceId: 's1',
    employees: [{ id: 'e1', name: 'Emacs', avatar: '', owner_id: 'u1', archived_at: null, can_invoke: true }],
    members: [{ user_id: 'u-bob', username: 'bob', display_name: 'Bob', role: 'member' }],
    squads: [{ id: 'sq1', name: 'Core', archived_at: null }],
    statuses: [
      { id: 'st1', key: 'in_review', name: 'In Review', is_system: true, archived_at: null },
      { id: 'st2', key: 'done', name: 'Done', is_system: true, archived_at: null },
    ],
    labels: [{ id: 'l1', name: 'bug' }],
    properties: [
      { id: 'p1', name: 'Severity', type: 'select', archived_at: null, config: { options: [{ id: 'o1', name: 'High' }] } },
      { id: 'p2', name: 'Tags', type: 'multi_select', archived_at: null, config: { options: [{ id: 'o2', name: 'X' }] } },
      { id: 'p3', name: 'Ready', type: 'checkbox', archived_at: null, config: {} },
    ],
    status: () => undefined,
    actorName: () => '',
    actorAvatar: () => undefined,
  }),
}));

import {
  buildWakeupInput,
  controlKind,
  describeTrigger,
  emptyDraft,
  wakesAssigneeOnComments,
  wakeupState,
  type Wakeup,
} from '../wakeups/model';
import { teamQueryClient } from '../query/client';
import { wakeupInventoryOptions } from '../query/pageQueries';
import { InstructionEditor, WakeupsSection } from '../wakeups/WakeupsSection';
import { WakeupCardCue } from '../wakeups/WakeupCardCue';
import { primaryWakeup, WakeupHeaderChip } from '../wakeups/WakeupHeaderChip';
import { remainingText, rowSummary, waitingText, wakeupHeadline } from '../wakeups/model';
import { WorkspaceWakeups } from '../wakeups/WorkspaceWakeups';
import { WakeupsSettings } from '../pages/settings/WakeupsSettings';

const t = ((k: string, o?: Record<string, unknown>) => (o ? `${k}(${Object.values(o).join(',')})` : k)) as never;

const rule = (over: Partial<Wakeup> = {}): Wakeup => ({
  id: 'w1', space_id: 's1', issue_id: 'i1', employee_id: 'e1', employee_name: 'Emacs', created_by: 'u1',
  created_by_name: 'Alice', created_by_employee: false, source_employee_name: '', source: 'member', kind: 'event',
  mode: 'once', event_types: ['comment.created'], filter_actor_type: null, filter_actor_id: null, filter_actor_name: '',
  filter_employee_id: null, filter_employee_name: '', filter_run_id: null, interval_seconds: null, cron_expression: null,
  timezone: 'UTC', next_fire_at: null, condition: null, enabled: true, disabled_at: null, expires_at: null,
  expiry_seconds: null, on_timeout: null, timed_out_at: null, system_rule: null, max_fires: null, fire_count: 0,
  paused_reason: null, revision: 1, last_run_id: null, last_run_status: null, last_error: null, last_checkin_note: null,
  created_at: '2026-10-24T10:00:00Z', updated_at: '2026-10-24T10:00:00Z', instruction: 'check it', ...over,
});

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeEach(() => {
  teamQueryClient.clear();
  Element.prototype.scrollIntoView ??= () => {};
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  for (const fn of Object.values(api)) fn.mockReset();
  api.post.mockResolvedValue({});
  api.put.mockResolvedValue({});
  api.patch.mockResolvedValue({});
  confirm.mockClear();
  me.current = null;
  spaceRole.current = 'owner';
  spaceSettings.current = {};
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('wakeup model', () => {
  const now = new Date('2026-10-24T10:00:00');

  it('maps the create form onto the wakeup API', () => {
    const base = { ...emptyDraft('e1', 'Asia/Shanghai', now), instruction: ' go ' };
    expect(buildWakeupInput({ ...base, condition: null }, now)).toEqual({ error: 'missing_condition' });
    expect(buildWakeupInput({ ...base, condition: 'at', instruction: ' ' }, now)).toEqual({ error: 'instruction_invalid' });
    expect(buildWakeupInput({ ...base, condition: 'at', instruction: '查'.repeat(4_001) }, now)).toEqual({ error: 'instruction_too_long' });
    expect(buildWakeupInput({ ...base, condition: 'at', atPreset: '10m' }, now)).toEqual({
      input: { employee_id: 'e1', instruction: 'go', kind: 'at', mode: 'once', at: new Date(now.getTime() + 600_000).toISOString() },
    });
    const weekly = buildWakeupInput({ ...base, condition: 'recurring', recurrence: 'weekdays' }, now);
    expect(weekly).toMatchObject({ input: { kind: 'cron', cron_expression: '0 9 * * 1-5', timezone: 'Asia/Shanghai', mode: 'continuous' } });
    expect(buildWakeupInput({ ...base, condition: 'reply', replyActor: { type: 'member', id: 'u-bob' } }, now)).toEqual({
      input: {
        employee_id: 'e1', instruction: 'go', kind: 'event', mode: 'once', expires_in_seconds: 7 * 86400, on_timeout: 'wake',
        event_types: ['comment.created'], filter_actor_type: 'member', filter_actor_id: 'u-bob',
      },
    });
    expect(buildWakeupInput({ ...base, condition: 'run_end', runEmployeeId: 'e2', mode: 'continuous', maxFires: 5 }, now)).toMatchObject({
      input: { event_types: ['task.completed', 'task.failed', 'task.cancelled'], filter_employee_id: 'e2', max_fires: 5 },
    });
    expect(buildWakeupInput({ ...base, condition: 'custom' }, now)).toEqual({ error: 'missing_events' });
  });

  it('定期检查的截止日必填：清空了报「选截止日」，不发请求；默认是 7 天后', () => {
    const base = { ...emptyDraft('e1', 'Asia/Shanghai', now), instruction: 'go' };
    expect(buildWakeupInput({ ...base, condition: 'recurring', recurrence: 'daily', until: '' }, now)).toEqual({ error: 'until_missing' });
    expect(base.until).toBe('2026-10-31');
  });

  it('maps the platform-checked conditions onto a condition object', () => {
    const base = { ...emptyDraft('e1', 'UTC', now), instruction: 'go' };
    const wait = { expires_in_seconds: 7 * 86400, on_timeout: 'wake' };
    const cond = (draft: Partial<ReturnType<typeof emptyDraft>>, propertyType?: string) =>
      buildWakeupInput({ ...base, ...draft }, now, propertyType);
    expect(cond({ condition: 'field', field: 'status' })).toEqual({ error: 'missing_value' });
    expect(cond({ condition: 'field', field: 'status', fieldTarget: 'in_review' })).toEqual({
      input: { employee_id: 'e1', instruction: 'go', kind: 'event', mode: 'once', ...wait, condition: { type: 'issue_field', field: 'status', value: 'in_review' } },
    });
    expect(cond({ condition: 'field', field: 'assignee' })).toEqual({ error: 'missing_value' });
    expect(cond({ condition: 'field', field: 'assignee', assignee: { type: 'squad', id: 'sq1' } })).toMatchObject({
      input: { condition: { type: 'issue_field', field: 'assignee', assignee_type: 'squad', assignee_id: 'sq1' } },
    });
    expect(cond({ condition: 'field', field: 'label', fieldTarget: 'l1' })).toMatchObject({
      input: { condition: { type: 'issue_field', field: 'label', label_id: 'l1' } },
    });
    expect(cond({ condition: 'field', field: 'property', fieldTarget: 'p3' })).toEqual({ error: 'missing_value' });
    expect(cond({ condition: 'field', field: 'property', fieldTarget: 'p3', fieldValue: 'true' }, 'checkbox')).toMatchObject({
      input: { condition: { type: 'issue_field', field: 'property', property_id: 'p3', value: true } },
    });
    expect(cond({ condition: 'children' })).toMatchObject({ input: { condition: { type: 'children_done' } } });
    expect(cond({ condition: 'children', stage: 2 })).toMatchObject({ input: { condition: { type: 'children_done', stage: 2 } } });
    expect(cond({ condition: 'pull_request', prEvent: 'merged' })).toMatchObject({
      input: { condition: { type: 'pull_request', event: 'merged' } },
    });
    expect(cond({ condition: 'pull_request', prEvent: 'conflicts' })).toMatchObject({
      input: { condition: { type: 'pull_request', event: 'conflicts' } },
    });
    expect(cond({ condition: 'other_issue' })).toEqual({ error: 'missing_issue' });
    expect(cond({ condition: 'other_issue', otherIssue: { id: 'i2', identifier: 'S-2' }, otherState: 'ended' })).toMatchObject({
      input: { condition: { type: 'other_issue', issue_id: 'i2', state: 'ended' } },
    });
    expect(cond({ condition: 'other_issue', otherIssue: { id: 'i2', identifier: 'S-2' }, otherState: 'blocked' })).toMatchObject({
      input: { condition: { type: 'other_issue', issue_id: 'i2', state: 'blocked' } },
    });
    const withCondition = cond({ condition: 'children', mode: 'continuous', maxFires: 5 });
    expect(withCondition).toMatchObject({ input: { mode: 'continuous', max_fires: 5 } });
    expect('input' in withCondition && 'event_types' in withCondition.input).toBe(false);
  });

  it('only hints when the woken employee is the assignee and waits for a member comment', () => {
    const d = { ...emptyDraft('e1', 'UTC', now), employeeId: 'e1' };
    expect(wakesAssigneeOnComments({ ...d, condition: 'reply' }, 'e1')).toBe(true);
    expect(wakesAssigneeOnComments({ ...d, condition: 'reply', replyActor: { type: 'employee', id: 'e2' } }, 'e1')).toBe(false);
    expect(wakesAssigneeOnComments({ ...d, condition: 'custom', events: ['comment.created'] }, 'e1')).toBe(true);
    expect(wakesAssigneeOnComments({ ...d, condition: 'custom', events: ['issue.updated'] }, 'e1')).toBe(false);
    expect(wakesAssigneeOnComments({ ...d, condition: 'reply' }, 'e2')).toBe(false);
    expect(wakesAssigneeOnComments({ ...d, condition: 'reply' }, '')).toBe(false);
  });

  it('reads condition ids as names and summarises the row with time left', () => {
    const names = {
      status: (k: string) => `S:${k}`,
      label: (id: string) => `L:${id}`,
      property: (id: string, v: unknown) => ({ name: `P:${id}`, value: `V:${String(v)}` }),
    };
    expect(describeTrigger(t, rule({ condition: { type: 'issue_field', field: 'status', value: 'in_review' } }), names))
      .toBe('cond.status(S:in_review)');
    expect(waitingText(t, rule({ condition: { type: 'issue_field', field: 'label', label_id: 'l1' } }), names))
      .toBe('wait.label(L:l1)');
    expect(describeTrigger(t, rule({ condition: { type: 'issue_field', field: 'property', property_id: 'p1', value: 'o1' } }), names))
      .toBe('cond.property(P:p1,V:o1)');
    // 查不到名字时原样显示
    expect(describeTrigger(t, rule({ condition: { type: 'issue_field', field: 'status', value: 'in_review' } })))
      .toBe('cond.status(in_review)');

    const now = Date.parse('2026-10-29T00:00:00Z');
    expect(remainingText(t, '2026-11-05T00:00:00Z', now)).toBe('remaining_days(7)');
    expect(remainingText(t, '2026-10-30T05:00:00Z', now)).toBe('remaining_days_hours(1,5)');
    expect(remainingText(t, '2026-10-29T03:00:00Z', now)).toBe('remaining_hours(3)');
    expect(remainingText(t, '2026-10-29T00:00:10Z', now)).toBe('remaining_minutes(1)');
    expect(remainingText(t, '2026-10-28T00:00:00Z', now)).toBeNull();
    const soon = new Date(Date.now() + 2 * 3600_000 + 60_000).toISOString();
    expect(rowSummary(t, rule({ expires_at: soon }), false)).toMatch(/^wake_agent\(Emacs\) · once · remaining_hours\(2\)$/);
    expect(rowSummary(t, rule({ expires_at: soon, enabled: false }), true)).toBe('wake_agent(Emacs) · once · rule_states.issue_closed');
  });

  it('describes triggers and rule states', () => {
    expect(describeTrigger(t, rule())).toBe('conditions.comment_created(agent_subject)');
    expect(describeTrigger(t, rule({ kind: 'every', interval_seconds: 3600 }))).toBe('hourly');
    expect(describeTrigger(t, rule({ kind: 'cron', cron_expression: '0 9 * * *' }))).toBe('daily');
    // 其余 cron 和自动化页同一套人话（不再是「0 9 1 1 * · Asia/Shanghai」原文）
    const yearly = describeTrigger(t, rule({ kind: 'cron', cron_expression: '0 9 1 1 *', timezone: 'Asia/Shanghai' }));
    expect(yearly).toContain('schedule.describe.yearly(1,1,teamAutopilots)');
    expect(yearly).not.toContain('0 9 1 1 *');
    expect(describeTrigger(t, rule({ kind: 'cron', cron_expression: '0 9 1-7 * 1', timezone: 'UTC' }))).toBe('0 9 1-7 * 1 · UTC');
    expect(describeTrigger(t, rule({ event_types: ['task.completed', 'task.failed', 'task.cancelled'], filter_employee_name: 'Bot' })))
      .toBe('conditions.run_end(Bot)');
    expect(describeTrigger(t, rule({ event_types: ['task.failed'], filter_employee_name: 'Bot' })))
      .toBe('conditions.run_failed(Bot)');
    expect(describeTrigger(t, rule({ condition: { type: 'children_done', stage: 2 } }))).toBe('cond.children_stage(2)');
    expect(wakeupState(rule())).toBe('waiting');
    expect(wakeupState(rule({ enabled: false, last_run_id: 'r1' }))).toBe('triggered');
    expect(wakeupState(rule({ enabled: false, paused_reason: 'rate' }))).toBe('paused');
    expect(wakeupState(rule(), true)).toBe('issue_closed');
    expect(controlKind(rule(), false)).toBe('switch');
    expect(controlKind(rule({ enabled: false, last_run_id: 'r1', last_run_status: 'queued' }), false)).toBe('withdraw');
    expect(controlKind(rule({ enabled: false, last_run_id: 'r1', last_run_status: 'completed' }), false)).toBe('resubscribe');
    expect(controlKind(rule({ kind: 'at', enabled: false, last_run_id: 'r1', last_run_status: 'completed' }), false)).toBe('reschedule');
  });
});

describe('WakeupsSection', () => {
  it('lists current rules, folds history, toggles and runs the system rule', async () => {
    api.get.mockImplementation(async (path: string) => {
      if (path.endsWith('/system-wakeups/child_done'))
        return { id: null, revision: 0, enabled: true, space_enabled: true, instruction: '', default_instruction: 'merge',
          customized: false, paused_reason: null, observed: { total: 2, closed: 1 }, target: { type: 'employee', id: 'e1', name: 'Emacs' },
          issue_closed: false };
      if (path.endsWith('/runs')) return [];
      return [rule(), rule({ id: 'w2', enabled: false, disabled_at: '2026-10-24T11:00:00Z' })];
    });
    render(<WakeupsSection issueId="i1" />);
    await waitFor(() => expect(screen.getAllByTestId('wakeup-row')).toHaveLength(1));
    expect(screen.getByTestId('wakeup-system-row')).toBeTruthy();
    fireEvent.click(screen.getByText('ended(1)'));
    expect(screen.getAllByTestId('wakeup-row')).toHaveLength(2);
    fireEvent.click(screen.getAllByRole('switch', { name: 'toggle(Emacs)' })[0]);
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/issues/i1/wakeups/w1/disable'));
    fireEvent.click(screen.getByRole('switch', { name: 'system.toggle' }));
    await waitFor(() => expect(api.put).toHaveBeenCalledWith('/team/v1/issues/i1/system-wakeups/child_done', { enabled: false }));
  });

  it('opens wakeup history when the child rule is turned off and restores it from there', async () => {
    let enabled = true;
    api.get.mockImplementation(async (path: string) => path.endsWith('/system-wakeups/child_done')
      ? { enabled, space_enabled: true, instruction: '', observed: { total: 2, closed: 1 } }
      : []);
    api.put.mockImplementation(async (_path: string, body: { enabled: boolean }) => {
      enabled = body.enabled;
    });
    render(<WakeupsSection issueId="i1" />);

    fireEvent.click(await screen.findByRole('switch', { name: 'system.toggle' }));
    const history = await screen.findByRole('button', { name: 'ended(1)' });
    expect(history.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('button', { name: 'title0' })).toBeTruthy();
    expect(screen.getByText('system.turned_off')).toBeTruthy();

    fireEvent.click(await screen.findByRole('switch', { name: 'system.toggle' }));
    await screen.findByRole('button', { name: 'title1' });
    expect(screen.queryByRole('button', { name: 'ended(1)' })).toBeNull();
    expect(api.put).toHaveBeenLastCalledWith('/team/v1/issues/i1/system-wakeups/child_done', { enabled: true });
  });

  it('does not count a child rule held off by the space setting', async () => {
    api.get.mockImplementation(async (path: string) => path.endsWith('/system-wakeups/child_done')
      ? { enabled: true, space_enabled: false, instruction: '', observed: { total: 1, closed: 0 } }
      : []);
    render(<WakeupsSection issueId="i1" />);

    fireEvent.click(await screen.findByRole('button', { name: 'ended(1)' }));
    expect(screen.getByRole('button', { name: 'title0' })).toBeTruthy();
    expect(screen.getByText('system.default_off')).toBeTruthy();
    expect((await screen.findByRole('switch', { name: 'system.toggle' })).getAttribute('aria-checked')).toBe('true');
  });

  it('只触发一次且已经触发过的规则不给「立即唤醒」', async () => {
    api.get.mockImplementation(async (path: string) => {
      if (path.endsWith('/system-wakeups/child_done')) return { id: null, revision: 0, enabled: false, space_enabled: false, instruction: '', default_instruction: '', customized: false, paused_reason: null, observed: { total: 0, closed: 0 }, target: null, issue_closed: false };
      if (path.endsWith('/runs')) return [];
      return [rule({ id: 'w2', mode: 'once', enabled: false, last_run_id: 'r9' })];
    });
    render(<WakeupsSection issueId="i1" />);
    fireEvent.click(await screen.findByText('ended(1)'));
    const [row] = screen.getAllByTestId('wakeup-row');
    fireEvent.click(row.querySelector('button') as HTMLElement);
    await screen.findByText('detail.delete');
    expect(screen.queryByText('detail.wake_now')).toBeNull();
  });

  it('creates a reply wakeup from the form', async () => {
    api.get.mockImplementation(async (path: string) => (path.endsWith('child_done') ? Promise.reject(new Error('x')) : []));
    render(<WakeupsSection issueId="i1" defaultEmployeeId="e1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'create.open' }));
    const dialog = await screen.findByRole('dialog');
    pick(within(dialog).getByRole('combobox', { name: 'create.when' }));
    fireEvent.click(await screen.findByRole('option', { name: 'create.cond_reply' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'create.from' }));
    fireEvent.click(await screen.findByRole('option', { name: 'Bob' }));
    expect(screen.getByRole('dialog')).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText('instruction_title'), { target: { value: 'answer Bob' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'create.submit' }));
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith('/team/v1/issues/i1/wakeups', expect.objectContaining({
        employee_id: 'e1', instruction: 'answer Bob', kind: 'event', event_types: ['comment.created'],
        filter_actor_type: 'member', filter_actor_id: 'u-bob',
      })),
    );
  });

  it('creates with Ctrl+Enter from the instruction box and closes the side popover', async () => {
    api.get.mockImplementation(async (path: string) => (path.endsWith('child_done') ? Promise.reject(new Error('x')) : []));
    render(<WakeupsSection issueId="i1" defaultEmployeeId="e1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'create.open' }));
    const dialog = await screen.findByRole('dialog');
    pick(within(dialog).getByRole('combobox', { name: 'create.when' }));
    fireEvent.click(await screen.findByRole('option', { name: 'create.cond_run_end' }));
    const box = within(dialog).getByLabelText('instruction_title');
    fireEvent.change(box, { target: { value: 'review it' } });
    fireEvent.keyDown(box, { key: 'Enter', ctrlKey: true });
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith('/team/v1/issues/i1/wakeups', expect.objectContaining({ instruction: 'review it' })),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  const choose = async (dialog: ReturnType<typeof within>, label: string, option: string | RegExp) => {
    pick(dialog.getByRole('combobox', { name: label }));
    fireEvent.click(await screen.findByRole('option', { name: option }));
  };
  const openForm = async () => {
    render(<WakeupsSection issueId="i1" defaultEmployeeId="e1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'create.open' }));
    return within(await screen.findByRole('dialog'));
  };
  const submitWith = (dialog: ReturnType<typeof within>, instruction: string) => {
    fireEvent.change(dialog.getByLabelText('instruction_title'), { target: { value: instruction } });
    fireEvent.click(dialog.getByRole('button', { name: 'create.submit' }));
  };

  it('定期检查的表单写明截止日必填、默认 7 天后可改，频率只有每小时 / 每天 09:00 / 工作日 09:00', async () => {
    const dialog = await openForm();
    await choose(dialog, 'create.when', 'create.cond_recurring');
    expect(dialog.getByText('create.untilHint')).toBeTruthy();
    const frequency = dialog.getByLabelText('create.frequency');
    expect(frequency.textContent).toContain('create.daily');
    pick(frequency);
    const options = (await screen.findAllByRole('option')).map((o) => o.textContent);
    expect(options).toEqual(['create.hourly', 'create.daily', 'create.weekdays']);
    fireEvent.keyDown(frequency, { key: 'Escape' });
  });

  it('waits for another issue: pick it, choose the state, and send the condition', async () => {
    api.get.mockImplementation(async (path: string) => {
      if (path.includes('/spaces/s1/issues'))
        return { issues: [{ id: 'i2', identifier: 'S-2', title: 'Build it', status: 'todo', status_category: 'unstarted' }] };
      return path.endsWith('child_done') ? Promise.reject(new Error('x')) : [];
    });
    const dialog = await openForm();
    await choose(dialog, 'create.when', 'create.cond_issue');
    submitWith(dialog, 'start');
    await waitFor(() => expect(dialog.getByText('create.missing_issue')).toBeTruthy());
    expect(api.post).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByRole('button', { name: 'create.choose_issue' }));
    fireEvent.click(await dialog.findByRole('option', { name: /S-2/ }));
    await choose(dialog, 'create.other_state', 'create.other_ended');
    fireEvent.click(dialog.getByRole('button', { name: 'create.submit' }));
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith('/team/v1/issues/i1/wakeups', expect.objectContaining({
        kind: 'event', instruction: 'start', condition: { type: 'other_issue', issue_id: 'i2', state: 'ended' },
      })),
    );
  });

  it('waits for sub-issues of one stage, offering the stages the sub-issues use', async () => {
    api.get.mockImplementation(async (path: string) => {
      if (path.endsWith('/issues/i1/children'))
        return { issues: [], groups: [{ stage: 1, issue_ids: [], total: 1, closed: 0 }, { stage: 2, issue_ids: [], total: 1, closed: 0 }, { stage: null, issue_ids: [], total: 1, closed: 0 }] };
      return path.endsWith('child_done') ? Promise.reject(new Error('x')) : [];
    });
    const dialog = await openForm();
    await choose(dialog, 'create.when', 'create.cond_children');
    pick(dialog.getByRole('combobox', { name: 'create.children_scope' }));
    await waitFor(() =>
      expect((screen.getAllByRole('option') as HTMLElement[]).map((o) => o.getAttribute('data-value'))).toEqual(['all', '1', '2']),
    );
    fireEvent.click(screen.getByRole('option', { name: 'create.children_stage(2)' }));
    submitWith(dialog, 'next stage');
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith('/team/v1/issues/i1/wakeups', expect.objectContaining({
        condition: { type: 'children_done', stage: 2 },
      })),
    );
  });

  it('waits for a linked PR, and for an issue field to take a value', async () => {
    api.get.mockImplementation(async (path: string) => (path.endsWith('child_done') ? Promise.reject(new Error('x')) : []));
    let dialog = await openForm();
    await choose(dialog, 'create.when', 'create.cond_pr');
    await choose(dialog, 'create.cond_pr', 'create.pr_merged');
    submitWith(dialog, 'ship it');
    await waitFor(() =>
      expect(api.post).toHaveBeenLastCalledWith('/team/v1/issues/i1/wakeups', expect.objectContaining({
        condition: { type: 'pull_request', event: 'merged' },
      })),
    );
    cleanup();

    dialog = await openForm();
    await choose(dialog, 'create.when', 'create.cond_field');
    await choose(dialog, 'create.field_kind', 'create.field_property');
    pick(dialog.getByRole('combobox', { name: 'create.choose_property' }));
    expect((screen.getAllByRole('option') as HTMLElement[]).map((o) => o.getAttribute('data-value'))).toEqual(['p1', 'p3']);
    fireEvent.click(screen.getByRole('option', { name: 'Severity' }));
    await choose(dialog, 'Severity', 'High');
    submitWith(dialog, 'triage');
    await waitFor(() =>
      expect(api.post).toHaveBeenLastCalledWith('/team/v1/issues/i1/wakeups', expect.objectContaining({
        condition: { type: 'issue_field', field: 'property', property_id: 'p1', value: 'o1' },
      })),
    );
  });

  it('tells the assignee it already runs on member comments', async () => {
    api.get.mockImplementation(async (path: string) => (path.endsWith('child_done') ? Promise.reject(new Error('x')) : []));
    const dialog = await openForm();
    expect(dialog.queryByText(/create.assignee_comment_hint/)).toBeNull();
    await choose(dialog, 'create.when', 'create.cond_reply');
    expect(dialog.getByText(/create.assignee_comment_hint/)).toBeTruthy();
  });
});

describe('WorkspaceWakeups', () => {
  it('shows scope counts and batch-disables selected rules', async () => {
    const row = (id: string) => ({ ...rule({ id }), issue_identifier: 'S-1', issue_title: 'Sim', issue_status: 'todo',
      issue_open: true, group: 'active', run_status: null, run_id: null, runs_7d: 3 });
    api.get.mockResolvedValue({ wakeups: [row('w1'), row('w2')], total: 2, counts: { active: 2, paused: 1, ended: 0 }, offset: 0, limit: 50 });
    render(
      <MemoryRouter>
        <WorkspaceWakeups />
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getAllByTestId('wakeup-inventory-row')).toHaveLength(2));
    expect(screen.getByText('system.default_on')).toBeTruthy();
    expect(api.get).toHaveBeenCalledWith('/team/v1/spaces/s1/wakeups?scope=active&offset=0&limit=50');
    fireEvent.click(screen.getByLabelText('inventory.select_page'));
    fireEvent.click(screen.getByRole('button', { name: 'inventory.disable_selected' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(2));
    expect(api.post).toHaveBeenCalledWith('/team/v1/issues/i1/wakeups/w2/disable');
    fireEvent.click(screen.getByRole('tab', { name: /inventory.scopes.paused/ }));
    await waitFor(() => expect(api.get).toHaveBeenCalledWith('/team/v1/spaces/s1/wakeups?scope=paused&offset=0&limit=50'));
  });

  it.each(['owner', 'admin', 'member'])('shows the space default to %s with a settings link for editors', async (role) => {
    api.get.mockResolvedValue({ wakeups: [], total: 0, counts: { active: 0, paused: 0, ended: 0 }, offset: 0, limit: 50 });
    spaceRole.current = role;
    spaceSettings.current = { system_wakeup_child_done: false };
    render(<MemoryRouter><WorkspaceWakeups /></MemoryRouter>);

    await screen.findByText('inventory.empty');
    const summary = screen.getByRole('region', { name: 'settings.child_done' });
    expect(within(summary).getByText('system.default_off')).toBeTruthy();
    const link = within(summary).queryByRole('link', { name: 'settings.open' });
    if (role === 'member') expect(link).toBeNull();
    else expect(link?.getAttribute('href')).toBe('/settings?space=s1&team=wakeups');
  });
});

describe('WorkspaceWakeups row controls and filters', () => {
  const row = (id: string, over: Record<string, unknown> = {}) => ({ ...rule({ id }), issue_identifier: 'S-1', issue_title: 'Sim',
    issue_status: 'todo', issue_open: true, group: 'active', run_status: null, run_id: null, runs_7d: 0, ...over });
  const inventory = (rows: unknown[]) => ({ wakeups: rows, total: rows.length, counts: { active: rows.length, paused: 0, ended: 0 },
    employees: [{ id: 'e1', name: 'Emacs' }], offset: 0, limit: 50 });

  it('switches a rule off in the row and sends search / agent filters with the request', async () => {
    api.get.mockResolvedValue(inventory([row('w1')]));
    render(<MemoryRouter><WorkspaceWakeups /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('switch', { name: 'toggle(Emacs)' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/issues/i1/wakeups/w1/disable'));
    fireEvent.change(screen.getByLabelText('inventory.search'), { target: { value: 'sim' } });
    await waitFor(() => expect(api.get).toHaveBeenCalledWith('/team/v1/spaces/s1/wakeups?scope=active&offset=0&limit=50&search=sim'));
    fireEvent.click(screen.getByRole('button', { name: 'inventory.target' }));
    fireEvent.click(await screen.findByRole('option', { name: 'Emacs' }));
    await waitFor(() =>
      expect(api.get).toHaveBeenCalledWith('/team/v1/spaces/s1/wakeups?scope=active&offset=0&limit=50&employee_id=e1&search=sim'),
    );
  });

  it('edits the instruction in place from the pencil', async () => {
    api.get.mockImplementation(async (path: string) => (path.endsWith('/wakeups') && path.includes('/issues/') ? [rule()] : inventory([row('w1')])));
    render(<MemoryRouter><WorkspaceWakeups /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'edit_instruction' }));
    const box = await screen.findByLabelText('instruction_title');
    fireEvent.change(box, { target: { value: 'new text' } });
    fireEvent.keyDown(box, { key: 'Enter', ctrlKey: true });
    await waitFor(() =>
      expect(api.patch).toHaveBeenCalledWith('/team/v1/issues/i1/wakeups/w1/instruction',
        { instruction: 'new text', expected_instruction: 'check it', revision: 1 }),
    );
  });

  it('turns the system rule on and off from its row', async () => {
    api.get.mockResolvedValue(inventory([row('w9', { system_rule: 'child_done' })]));
    render(<MemoryRouter><WorkspaceWakeups /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('switch', { name: 'S-1 · system.toggle' }));
    await waitFor(() => expect(api.put).toHaveBeenCalledWith('/team/v1/issues/i1/system-wakeups/child_done', { enabled: false }));
  });
});

describe('WakeupsSettings', () => {
  const defaults = (customized: number) =>
    api.get.mockImplementation(async (path: string) =>
      path === '/team/v1/spaces/s1/system-wakeups/child_done'
        ? { builtin_instruction: 'built-in text', customized, instruction_max_bytes: 4000 }
        : {},
    );

  it('turns the child_done default off and saves the default instruction', async () => {
    defaults(0);
    render(<WakeupsSettings />);
    fireEvent.click(screen.getByRole('switch', { name: 'settings.enabled' }));
    await waitFor(() =>
      expect(api.patch).toHaveBeenCalledWith('/team/v1/spaces/s1', { settings: { system_wakeup_child_done: false } }),
    );
    const box = screen.getByLabelText('settings.instruction') as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: 'oops' } });
    // 取消 / 保存在输入框下面；取消回到已保存的值
    fireEvent.click(screen.getByRole('button', { name: 'settings.cancel' }));
    expect(box.value).toBe('');
    fireEvent.change(box, { target: { value: 'wrap up' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.save' }));
    await waitFor(() =>
      expect(api.patch).toHaveBeenCalledWith('/team/v1/spaces/s1', { settings: { system_wakeup_child_done_instruction: 'wrap up' } }),
    );
  });

  it('shows the built-in instruction folded, the customized count only when there is one, and caps the instruction at 4000 bytes', async () => {
    defaults(0);
    const { unmount } = render(<WakeupsSettings />);
    const builtin = await screen.findByTestId('wakeup-builtin-instruction');
    expect(builtin.textContent).toContain('built-in text');
    expect(within(builtin).getByText(/built-in text/).className).toContain('truncate');
    fireEvent.click(within(builtin).getByRole('button', { name: 'settings.builtin_expand' }));
    expect(within(builtin).getByText(/built-in text/).className).toContain('whitespace-pre-wrap');
    expect(screen.queryByText(/settings\.customized/)).toBeNull();

    const box = screen.getByLabelText('settings.instruction');
    fireEvent.change(box, { target: { value: '字'.repeat(1334) } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.save' }));
    expect(screen.getByRole('alert').textContent).toBe('settings.instruction_invalid(4000)');
    expect(api.patch).not.toHaveBeenCalled();
    unmount();

    teamQueryClient.clear();
    defaults(3);
    render(<WakeupsSettings />);
    expect(await screen.findByText('settings.customized(3)')).toBeTruthy();
  });

  it('is read-only for members and says why', async () => {
    defaults(0);
    spaceRole.current = 'member';
    try {
      render(<WakeupsSettings />);
      expect(screen.getByText('settings.admin_only')).toBeTruthy();
      expect((screen.getByRole('switch', { name: 'settings.enabled' }) as HTMLButtonElement).disabled).toBe(true);
      expect((screen.getByLabelText('settings.instruction') as HTMLTextAreaElement).disabled).toBe(true);
      expect(screen.queryByRole('button', { name: 'settings.save' })).toBeNull();
    } finally {
      spaceRole.current = 'owner';
    }
  });
});

describe('wakeup visibility', () => {
  it('says what an issue waits for', () => {
    expect(waitingText(t, rule())).toBe('wait.reply_any');
    expect(waitingText(t, rule({ filter_actor_type: 'member', filter_actor_name: 'Bob' }))).toBe('wait.reply_from(Bob)');
    expect(waitingText(t, rule({ event_types: ['task.completed', 'task.failed', 'task.cancelled'] }))).toBe('wait.run_end_any');
    expect(waitingText(t, rule({ condition: { type: 'pull_request', event: 'merged' } }))).toBe('wait.pr_merged');
    expect(waitingText(t, rule({ condition: { type: 'pull_request', event: 'conflicts' } }))).toBe('wait.pr_conflicts');
    expect(describeTrigger(t, rule({ condition: { type: 'pull_request', event: 'conflicts' } }))).toBe('cond.pr_conflicts');
    expect(waitingText(t, rule({ event_types: ['comment.resolved'] }))).toBe('wait.event');
    expect(wakeupHeadline(t, rule())).toBe('wait.header(Emacs,wait.reply_any)');
  });

  it('picks event rules first, then the soonest schedule, then a paused rule', () => {
    const later = rule({ id: 'a', kind: 'at', next_fire_at: '2026-10-25T10:00:00Z' });
    const sooner = rule({ id: 'b', kind: 'at', next_fire_at: '2026-10-24T12:00:00Z' });
    expect(primaryWakeup([later, sooner])?.rule.id).toBe('b');
    expect(primaryWakeup([later, rule({ id: 'e' })])?.rule.id).toBe('e');
    const paused = primaryWakeup([rule({ id: 'p', enabled: false, paused_reason: 'loop' })]);
    expect(paused?.paused).toBe(true);
    expect(primaryWakeup([rule({ enabled: false })])).toBeNull();
  });

  const system = (over: Record<string, unknown> = {}) =>
    ({
      id: null, revision: 0, enabled: true, space_enabled: true, instruction: '', default_instruction: '',
      customized: false, paused_reason: null, issue_closed: false, blocked: '',
      observed: { total: 3, closed: 1, stages: [{ stage: 1, total: 1, closed: 1 }, { stage: 2, total: 2, closed: 0 }] },
      target: { type: 'employee', id: 'e1', name: 'Emacs' }, ...over,
    }) as never;

  it('falls back to the child_done system rule and counts it (Multica primaryWakeup)', () => {
    expect(primaryWakeup([], system())).toMatchObject({ paused: false, rule: null, count: 1 });
    expect(primaryWakeup([rule()], system())).toMatchObject({ rule: { id: 'w1' }, count: 2 });
    for (const off of [{ enabled: false }, { space_enabled: false }, { blocked: 'member_assignee' }, { target: null },
      { issue_closed: true }, { observed: { total: 2, closed: 2 } }])
      expect(primaryWakeup([], system(off))).toBeNull();
  });

  it('header chip says the assignee waits for the lowest open stage', async () => {
    api.get.mockImplementation(async (path: string) =>
      path.endsWith('/system-wakeups/child_done') ? system() : [rule({ id: 'w2', kind: 'at', next_fire_at: '2026-10-25T10:00:00Z', enabled: false })],
    );
    render(<WakeupHeaderChip issueId="i1" onOpen={vi.fn()} />);
    const chip = await screen.findByTestId('wakeup-header-chip');
    expect(chip.textContent).toBe('wait.header(Emacs,wait.children_stage(2))');
    expect(api.get).toHaveBeenCalledWith('/team/v1/issues/i1/system-wakeups/child_done');
  });

  it('header chip shows the primary rule with a count and opens the section', async () => {
    api.get.mockImplementation(async (path: string) =>
      path.endsWith('/child_done') ? system({ blocked: 'backlog' }) : [rule(), rule({ id: 'w2', kind: 'at', next_fire_at: '2026-10-25T10:00:00Z' })],
    );
    const onOpen = vi.fn();
    render(<WakeupHeaderChip issueId="i1" onOpen={onOpen} />);
    const chip = await screen.findByTestId('wakeup-header-chip');
    expect(chip.textContent).toContain('wait.header(Emacs,wait.reply_any)');
    expect(chip.textContent).toContain('+1');
    fireEvent.click(chip);
    expect(onOpen).toHaveBeenCalled();
    expect(api.get).toHaveBeenCalledWith('/team/v1/issues/i1/wakeups');
  });

  it('card cue shows the first preview and the paused warning from the shared space summaries', async () => {
    api.get.mockImplementation(async (path: string) => {
      if (path === '/team/v1/spaces/s9/wakeup-summaries')
        return { i1: { active_count: 3, event_count: 1, previews: [rule()] } };
      if (path === '/team/v1/spaces/s9/wakeups/paused') return [{ issue_id: 'i2', id: 'w9', paused_reason: 'rate' }];
      return [];
    });
    render(
      <>
        <WakeupCardCue issue={{ id: 'i1', space_id: 's9' }} />
        <WakeupCardCue issue={{ id: 'i2', space_id: 's9' }} />
        <WakeupCardCue issue={{ id: 'i3', space_id: 's9' }} />
      </>,
    );
    await waitFor(() => expect(screen.getAllByTestId('wakeup-cue')).toHaveLength(2));
    const [first, second] = screen.getAllByTestId('wakeup-cue');
    expect(first.textContent).toBe('wait.reply_any+2');
    expect(second.textContent).toBe('wait.paused');
    // 三张卡只取一次
    expect(api.get.mock.calls.filter((c) => String(c[0]).endsWith('/wakeup-summaries'))).toHaveLength(1);
  });

  it('workspace inventory keeps the previous page while a new filter loads', () => {
    const options = wakeupInventoryOptions('s1', { scope: 'active', offset: 0, limit: 50, kind: 'all', source: '', employeeId: '', search: '' });
    const previous = { wakeups: [], total: 0, offset: 0, limit: 50, counts: { active: 0, paused: 0, ended: 0 } };
    expect(typeof options.placeholderData === 'function' && options.placeholderData(previous, undefined)).toBe(previous);
    expect(options.refetchInterval).toBeUndefined();
    expect(options.queryKey.slice(0, 4)).toEqual(['workspaces', 's1', 'wakeups', 'inventory']);
  });
});

describe('wakeup fixes', () => {
  it('指令编辑发开始编辑时的快照：编辑途中规则被别人改了，保存带旧指令和旧修订让服务端 409', async () => {
    const view = render(<InstructionEditor wakeup={rule()} onSaved={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'edit_instruction' }));
    view.rerender(<InstructionEditor wakeup={rule({ instruction: 'someone else', revision: 2 })} onSaved={() => {}} />);
    fireEvent.change(screen.getByLabelText('instruction_title'), { target: { value: 'mine' } });
    fireEvent.click(screen.getByRole('button', { name: 'instruction_save' }));
    await waitFor(() =>
      expect(api.patch).toHaveBeenCalledWith('/team/v1/issues/i1/wakeups/w1/instruction',
        { instruction: 'mine', expected_instruction: 'check it', revision: 1 }),
    );
  });

  it('默认员工不在可选员工里（已归档 / 不能被唤醒）时提示选员工，不发请求', async () => {
    render(<WakeupsSection issueId="i1" defaultEmployeeId="gone" />);
    fireEvent.click(await screen.findByRole('button', { name: 'create.open' }));
    const dialog = within(await screen.findByRole('dialog'));
    fireEvent.change(dialog.getByLabelText('instruction_title'), { target: { value: 'x' } });
    fireEvent.click(dialog.getByRole('button', { name: 'create.submit' }));
    expect(await dialog.findByText('create.missing_agent')).toBeTruthy();
    expect(api.post).not.toHaveBeenCalled();
  });

  it('空间清单当前页越界（总数变少）时回到最后一页', async () => {
    const row = (id: string) => ({ ...rule({ id }), issue_identifier: 'S-1', issue_title: 'Sim', issue_status: 'todo',
      issue_open: true, group: 'active', run_status: null, run_id: null, runs_7d: 0 });
    const page = (total: number, offset: number) => ({ wakeups: total > offset ? [row(`w${offset}`)] : [], total,
      counts: { active: total, paused: 0, ended: 0 }, employees: [], offset, limit: 50 });
    api.get.mockImplementation(async (path: string) => (path.includes('offset=50') ? page(10, 50) : page(120, 0)));
    render(<MemoryRouter><WorkspaceWakeups /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'inventory.next_page' }));
    await waitFor(() => expect(api.get).toHaveBeenCalledWith(expect.stringContaining('offset=50')));
    // 第 2 页只剩 10 条（不分页）；回到第 1 页后又出现「第 1 页 / 共 120」
    expect(await screen.findByText('inventory.results(1,120)')).toBeTruthy();
  });
});

describe('wakeup flows moved from the desktop acceptance cases', () => {
  const inventoryRow = (id: string, over: Record<string, unknown> = {}) => ({ ...rule({ id }), issue_identifier: 'S-1', issue_title: 'Sim',
    issue_status: 'todo', issue_open: true, group: 'active', run_status: null, run_id: null, runs_7d: 0, ...over });
  const inventory = (rows: unknown[]) => ({ wakeups: rows, total: rows.length, counts: { active: rows.length, paused: 0, ended: 0 },
    employees: [{ id: 'e1', name: 'Emacs' }], offset: 0, limit: 50 });

  it('the header chip goes away once the child_done system rule is off and no rule is left', async () => {
    api.get.mockImplementation(async (path: string) =>
      path.endsWith('/system-wakeups/child_done')
        ? { id: null, revision: 0, enabled: true, space_enabled: true, instruction: '', default_instruction: '', customized: false,
            paused_reason: null, issue_closed: false, blocked: '', observed: { total: 2, closed: 0, stages: [{ stage: 1, total: 1, closed: 0 }] },
            target: { type: 'employee', id: 'e1', name: 'Emacs' } }
        : [],
    );
    const { unmount } = render(<WakeupHeaderChip issueId="i1" onOpen={vi.fn()} />);
    expect((await screen.findByTestId('wakeup-header-chip')).textContent).toBe('wait.header(Emacs,wait.children_stage(1))');
    unmount();
    teamQueryClient.clear();
    api.get.mockImplementation(async (path: string) =>
      path.endsWith('/system-wakeups/child_done')
        ? { id: null, revision: 0, enabled: false, space_enabled: true, instruction: '', default_instruction: '', customized: false,
            paused_reason: null, issue_closed: false, blocked: '', observed: { total: 2, closed: 0, stages: [{ stage: 1, total: 1, closed: 0 }] },
            target: { type: 'employee', id: 'e1', name: 'Emacs' } }
        : [],
    );
    render(<WakeupHeaderChip issueId="i1" onOpen={vi.fn()} />);
    await waitFor(() => expect(api.get).toHaveBeenCalledWith('/team/v1/issues/i1/system-wakeups/child_done'));
    await act(async () => {});
    expect(screen.queryByTestId('wakeup-header-chip')).toBeNull();
  });

  it('card cue reads 等你回复 with data-awaiting-me when a member comment is awaited, and plain 等回复 when anyone may reply', async () => {
    me.current = { id: 'u-marcus' };
    const summary = (previews: Wakeup[]) => ({ i1: { active_count: 1, event_count: 1, previews } });
    api.get.mockImplementation(async (path: string) => {
      if (path === '/team/v1/spaces/s9/wakeup-summaries')
        return summary([rule({ filter_actor_type: 'member', filter_actor_id: 'u-marcus', event_types: ['comment.created'] })]);
      return [];
    });
    const { unmount } = render(<WakeupCardCue issue={{ id: 'i1', space_id: 's9' }} />);
    const cue = await screen.findByTestId('wakeup-cue');
    expect(cue.textContent).toBe('wait.reply_you');
    expect(cue.getAttribute('data-awaiting-me')).toBe('true');
    unmount();
    teamQueryClient.clear();

    api.get.mockImplementation(async (path: string) => (path === '/team/v1/spaces/s9/wakeup-summaries' ? summary([rule()]) : []));
    render(<WakeupCardCue issue={{ id: 'i1', space_id: 's9' }} />);
    await waitFor(() => expect(screen.getByTestId('wakeup-cue').textContent).toBe('wait.reply_any'));
    expect(screen.getByTestId('wakeup-cue').getAttribute('data-awaiting-me')).toBeNull();
  });

  it('the row pencil opens the rule’s current instruction and saves the edit', async () => {
    api.get.mockImplementation(async (path: string) => (path.endsWith('/wakeups') && path.includes('/issues/') ? [rule()] : inventory([inventoryRow('w1')])));
    render(<MemoryRouter><WorkspaceWakeups /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'edit_instruction' }));
    const box = (await screen.findByLabelText('instruction_title')) as HTMLTextAreaElement;
    expect(box.value).toBe('check it');
    fireEvent.change(box, { target: { value: 'acc-新提示词' } });
    fireEvent.keyDown(box, { key: 'Enter', ctrlKey: true });
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/issues/i1/wakeups/w1/instruction',
      { instruction: 'acc-新提示词', expected_instruction: 'check it', revision: 1 }));
  });

  it('a switched-off rule leaves the active list, shows under ended, and comes back when switched on there', async () => {
    let active = [inventoryRow('w1')];
    let ended: unknown[] = [];
    api.get.mockImplementation(async (path: string) => {
      if (path.includes('scope=ended')) return inventory(ended);
      if (path.includes('scope=active')) return inventory(active);
      return inventory([]);
    });
    api.post.mockImplementation(async (path: string) => {
      if (path.endsWith('/disable')) {
        ended = [inventoryRow('w1', { enabled: false, disabled_at: '2026-10-24T11:00:00Z', group: 'ended' })];
        active = [];
      }
      if (path.endsWith('/enable')) {
        active = [inventoryRow('w1')];
        ended = [];
      }
      return {};
    });
    render(<MemoryRouter><WorkspaceWakeups /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('switch', { name: 'toggle(Emacs)' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/issues/i1/wakeups/w1/disable'));
    await waitFor(() => expect(screen.queryAllByTestId('wakeup-inventory-row')).toHaveLength(0));
    fireEvent.click(screen.getByRole('tab', { name: /inventory.scopes.ended/ }));
    await waitFor(() => expect(screen.getAllByTestId('wakeup-inventory-row')).toHaveLength(1));
    fireEvent.click(screen.getByRole('switch', { name: 'toggle(Emacs)' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/issues/i1/wakeups/w1/enable', expect.anything()));
    fireEvent.click(screen.getByRole('tab', { name: /inventory.scopes.active/ }));
    await waitFor(() => expect(screen.getAllByTestId('wakeup-inventory-row')).toHaveLength(1));
  });

  it('the search box sends the typed agent name with the inventory request', async () => {
    api.get.mockResolvedValue(inventory([inventoryRow('w1')]));
    render(<MemoryRouter><WorkspaceWakeups /></MemoryRouter>);
    await screen.findByTestId('wakeup-inventory-row');
    fireEvent.change(screen.getByLabelText('inventory.search'), { target: { value: 'Emacs' } });
    await waitFor(() => expect(api.get).toHaveBeenCalledWith('/team/v1/spaces/s1/wakeups?scope=active&offset=0&limit=50&search=Emacs'));
  });

  it('new wakeup from the inventory is a side popover, not a modal; Ctrl+Enter creates it and the row appears', async () => {
    let rows: unknown[] = [];
    api.get.mockImplementation(async (path: string) => {
      if (path.includes('/spaces/s1/issues')) return { issues: [{ id: 'i1', identifier: 'S-1', title: 'Sim', status: 'todo', space_id: 's1' }] };
      if (path.includes('/wakeups?scope=')) return inventory(rows);
      return inventory([]);
    });
    api.post.mockImplementation(async (path: string, body?: { instruction?: string }) => {
      if (path === '/team/v1/issues/i1/wakeups')
        rows = [inventoryRow('w-new', { kind: 'at', mode: 'once', instruction: body?.instruction, employee_name: 'Emacs' })];
      return {};
    });
    render(<MemoryRouter><WorkspaceWakeups /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'create.open' }));
    const dialog = await screen.findByRole('dialog', { name: 'create.title' });
    expect(document.querySelector('[role="dialog"][aria-modal="true"]')).toBeNull();
    fireEvent.click(await within(dialog).findByRole('option', { name: /S-1/ }));
    const choose = async (label: string, option: string) => {
      pick(within(dialog).getByRole('combobox', { name: label }));
      fireEvent.click(await screen.findByRole('option', { name: option }));
    };
    await choose('create.when', 'create.cond_at');
    await choose('create.time', 'create.at_1h');
    fireEvent.click(within(dialog).getByRole('button', { name: 'create.wake' }));
    fireEvent.click(await screen.findByRole('option', { name: 'Emacs' }));
    const box = within(dialog).getByLabelText('instruction_title');
    fireEvent.change(box, { target: { value: 'acc-清单里新建' } });
    fireEvent.keyDown(box, { key: 'Enter', ctrlKey: true });
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/issues/i1/wakeups',
      expect.objectContaining({ employee_id: 'e1', instruction: 'acc-清单里新建', kind: 'at', mode: 'once' })));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'create.title' })).toBeNull());
    await waitFor(() => expect(screen.getAllByTestId('wakeup-inventory-row')).toHaveLength(1));
    expect(screen.getByTestId('wakeup-inventory-row').textContent).toContain('Emacs');
  });

  it('a timed wakeup made in the task sidebar is listed as current, and switching it off moves it to ended', async () => {
    let rules: Wakeup[] = [];
    api.get.mockImplementation(async (path: string) => {
      if (path.endsWith('child_done')) return Promise.reject(new Error('x'));
      if (path.endsWith('/wakeups')) return rules;
      return [];
    });
    api.post.mockImplementation(async (path: string, body?: { instruction?: string }) => {
      if (path.endsWith('/wakeups')) {
        rules = [rule({ id: 'w-new', kind: 'at', mode: 'once', condition: null, event_types: [], instruction: body?.instruction ?? '',
          next_fire_at: '2026-11-11T12:00:00Z' })];
        return rules[0];
      }
      if (path.endsWith('/disable')) rules = rules.map((w) => ({ ...w, enabled: false, disabled_at: '2026-11-11T11:00:00Z' }));
      return {};
    });
    render(<WakeupsSection issueId="i1" defaultEmployeeId="e1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'create.open' }));
    const dialog = within(await screen.findByRole('dialog'));
    pick(dialog.getByRole('combobox', { name: 'create.when' }));
    fireEvent.click(await screen.findByRole('option', { name: 'create.cond_at' }));
    pick(dialog.getByRole('combobox', { name: 'create.time' }));
    fireEvent.click(await screen.findByRole('option', { name: 'create.at_1h' }));
    fireEvent.change(dialog.getByLabelText('instruction_title'), { target: { value: 'acc-看看仿真跑完没有' } });
    fireEvent.click(dialog.getByRole('button', { name: 'create.submit' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/issues/i1/wakeups',
      expect.objectContaining({ kind: 'at', mode: 'once', instruction: 'acc-看看仿真跑完没有', employee_id: 'e1' })));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(screen.getAllByTestId('wakeup-row')).toHaveLength(1));
    expect(screen.getAllByTestId('wakeup-row')[0]?.textContent).toContain('wake_agent(Emacs)');
    expect(screen.getAllByTestId('wakeup-row')[0]?.textContent).toContain('at_time(');

    fireEvent.click(screen.getByRole('switch', { name: 'toggle(Emacs)' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/issues/i1/wakeups/w-new/disable'));
    await waitFor(() => expect(screen.queryAllByTestId('wakeup-row')).toHaveLength(0));
    fireEvent.click(screen.getByRole('button', { name: 'ended(1)' }));
    await waitFor(() => expect(screen.getAllByTestId('wakeup-row')).toHaveLength(1));
    expect(screen.getAllByTestId('wakeup-row')[0]?.textContent).toContain('rule_states.disabled');
  });
});
