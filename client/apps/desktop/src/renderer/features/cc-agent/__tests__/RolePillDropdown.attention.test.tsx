// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkerInfo } from '../hooks/useWorkers';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/hooks/useAppShortcut', () => ({ useAppShortcutDisplay: () => '' }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm: vi.fn() }) }));
vi.mock('@/components/ui/tooltip', () => ({ Tip: ({ children }: { children: React.ReactNode }) => children }));
vi.mock('@/lib/makerTransport', () => ({ isRemoteSessionSticky: (id: string) => id.startsWith('remote-') }));
const chat = vi.hoisted(() => ({ statuses: new Map(), listeners: new Set<() => void>() }));
vi.mock('@/lib/makerChatStore', () => ({ makerChatStore: {
  getRunningSnapshot: () => chat.statuses,
  subscribeAll: (fn: () => void) => { chat.listeners.add(fn); return () => chat.listeners.delete(fn); },
} }));
import { addSessionAttention, clearSessionAttentionMany, getSessionAttentionKinds } from '@/lib/sessionAttentionStore';
import { RolePillDropdown, WorkerListToolbar } from '../RolePillDropdown';

const worker: WorkerInfo = { workerId: 'w', sessionId: 's', role: 'developer', agent: 'codex', model: 'm', effort: null, label: null, status: 'error', focused: true, idleSince: null };
const props = { leadSessionId: 'lead', worker, workers: [worker], selectedWorkerId: 'w', activeWorkerCount: 1, softLimit: 5, hardLimit: 8, onSwitchFocus: vi.fn(), onOpenCreate: vi.fn(), onOpenSettings: vi.fn(), onArchiveWorker: vi.fn() };
function pending(value: boolean) {
  act(() => { chat.statuses = new Map([['s', { hasPendingAskUser: value }]]); for (const fn of chat.listeners) fn(); });
}
afterEach(() => { cleanup(); clearSessionAttentionMany([...getSessionAttentionKinds().keys()], { intent: 'explicit' }); chat.statuses = new Map(); window.localStorage.clear(); });

describe('Worker list attention rendering', () => {
  it('removes ERR, red avatar and red tab when the local task error is dismissed', () => {
    addSessionAttention('s', 'error');
    const view = render(<RolePillDropdown {...props} />);
    expect(screen.getByLabelText('orca.rolePill.errorBadgeAria')).toBeTruthy();
    expect(view.container.innerHTML).toContain('error-flat');
    act(() => clearSessionAttentionMany(['s'], { intent: 'explicit' }));
    expect(screen.queryByLabelText('orca.rolePill.errorBadgeAria')).toBeNull();
    expect(view.container.innerHTML).not.toContain('error-flat');
    expect(view.container.innerHTML).not.toContain('error-border');
  });
  it.each(['dropdown', 'tabs'])('retains a selected %s worker blue dot until pending interaction resolves', (layout) => {
    window.localStorage.setItem('orca-worker-list-layout-v1', layout);
    pending(true);
    const view = render(<WorkerListToolbar {...props} />);
    expect(screen.getAllByLabelText('orca.rolePill.awaitingBadgeAria').length).toBeGreaterThan(0);
    expect(view.container.innerHTML).toContain('card-status-awaiting');
    act(() => { addSessionAttention('s', 'awaiting'); clearSessionAttentionMany(['s']); });
    expect(screen.getAllByLabelText('orca.rolePill.awaitingBadgeAria').length).toBeGreaterThan(0);
    expect(getSessionAttentionKinds().has('lead')).toBe(false);
    pending(false);
    expect(screen.queryByLabelText('orca.rolePill.awaitingBadgeAria')).toBeNull();
  });
  it('reveals a hidden awaiting worker on the collapsed trigger and in the dropdown', () => {
    pending(true);
    const current = { ...worker, workerId: 'other', sessionId: 'other-s', status: 'idle' as const };
    render(<RolePillDropdown {...props} worker={current} workers={[current, worker]} selectedWorkerId="other" />);
    expect(screen.getByLabelText('orca.rolePill.awaitingBadgeAria')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /developer/ }));
    expect(screen.getAllByLabelText('orca.rolePill.awaitingBadgeAria').length).toBe(2);
  });
  it('keeps the remote worker terminal-error fallback', () => {
    const remote = { ...worker, sessionId: 'remote-worker' };
    render(<RolePillDropdown {...props} worker={remote} workers={[remote]} />);
    expect(screen.getByLabelText('orca.rolePill.errorBadgeAria')).toBeTruthy();
  });
});
