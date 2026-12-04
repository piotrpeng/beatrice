// @vitest-environment jsdom
// Modified by the Kwork project.

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OrcaWorkerPanel } from '../OrcaWorkerPanel';
import { requestNewWorkerFromShortcut } from '../lib/newWorkerShortcut';

const mocks = vi.hoisted(() => ({
  hardLimit: 2,
  refreshCreationState: vi.fn(),
  setCreateOpen: vi.fn(),
  toastError: vi.fn(),
  selectedWorker: null as null | { workerId: string; sessionId: string; role: string; label: string; status: string },
  sidebarWindow: false,
  workerSessionId: null as string | null,
  updateIdentity: vi.fn(),
  transportFor: vi.fn(),
}));

vi.mock('@/lib/makerTransport', () => ({
  orcaWorkflowsFor: (id: string) => { mocks.transportFor(id); return { updateWorkerIdentity: mocks.updateIdentity }; },
}));

vi.mock('react-router-dom', () => ({ useNavigate: () => vi.fn() }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/lib/sidebarWindow', () => ({ isSidebarWindow: () => mocks.sidebarWindow }));
vi.mock('@/lib/toast', () => ({ toast: { error: mocks.toastError } }));
vi.mock('../CCAgentSessionView', () => ({ CCAgentSessionView: () => null }));
vi.mock('../CreateWorkerPopover', () => ({ CreateWorkerPopover: () => null }));
vi.mock('../RolePillDropdown', () => ({ WorkerListToolbar: () => null }));
vi.mock('../hooks/useOrcaWorkerSelection', () => ({
  useOrcaWorkerSelection: () => ({
    workers: [],
    focusedWorker: null,
    activeWorkerCount: 0,
    softLimit: 1,
    hardLimit: mocks.hardLimit,
    refresh: vi.fn(),
    refreshCreationState: mocks.refreshCreationState,
    selectedWorkerRecord: mocks.selectedWorker,
    selectedWorkerId: mocks.selectedWorker?.workerId ?? null,
    workerSessionId: mocks.workerSessionId,
    createOpen: false,
    setCreateOpen: mocks.setCreateOpen,
    handleCreateWorker: vi.fn(),
    handleSwitchFocus: vi.fn(),
    handleArchiveWorker: vi.fn(),
    workerPermissionMode: 'auto',
  }),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

describe('OrcaWorkerPanel New Maker shortcut', () => {
  beforeEach(() => {
    mocks.hardLimit = 2;
    mocks.refreshCreationState.mockReset();
    mocks.setCreateOpen.mockReset();
    mocks.toastError.mockReset();
    mocks.selectedWorker = null;
    mocks.sidebarWindow = false;
    mocks.workerSessionId = null;
    mocks.updateIdentity.mockReset().mockResolvedValue({ ok: true });
    mocks.transportFor.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it('saves only edited identity fields through the Lead transport after another window updates the Worker', async () => {
    mocks.selectedWorker = { workerId: 'worker-1', sessionId: 'worker-session', role: 'developer', label: 'original', status: 'idle' };
    const view = render(<OrcaWorkerPanel leadSessionId="lead-remote" deviceId="peer" viewVisible />);
    fireEvent.click(screen.getByRole('button', { name: 'orca.editWorker.title' }));
    fireEvent.click(screen.getByRole('button', { name: 'reviewer' }));
    mocks.selectedWorker = { ...mocks.selectedWorker, label: 'other-window' };
    view.rerender(<OrcaWorkerPanel leadSessionId="lead-remote" deviceId="peer" viewVisible />);
    mocks.updateIdentity.mockRejectedValueOnce(new Error('retry'));
    fireEvent.click(screen.getByRole('button', { name: 'orca.editWorker.submit' }));
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith('retry'));
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect((screen.getByPlaceholderText('orca.editWorker.labelPlaceholder') as HTMLInputElement).value).toBe('original');
    fireEvent.click(screen.getByRole('button', { name: 'orca.editWorker.submit' }));
    await waitFor(() => expect(mocks.updateIdentity).toHaveBeenCalledTimes(2));
    expect(mocks.transportFor).toHaveBeenCalledWith('lead-remote');
    expect(mocks.updateIdentity.mock.calls).toEqual([
      [{ leadSessionId: 'lead-remote', workerId: 'worker-1', role: 'reviewer' }],
      [{ leadSessionId: 'lead-remote', workerId: 'worker-1', role: 'reviewer' }],
    ]);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('opens the existing create dialog only from the visible collaboration panel', async () => {
    mocks.refreshCreationState.mockResolvedValue({
      status: 'applied',
      workers: [],
      hardLimit: 2,
    });
    render(<OrcaWorkerPanel leadSessionId="lead-1" viewVisible />);

    await expect(requestNewWorkerFromShortcut()).resolves.toBe(true);
    expect(mocks.refreshCreationState).toHaveBeenCalledOnce();
    expect(mocks.setCreateOpen).toHaveBeenCalledWith(true);
  });

  it('consumes the shortcut without opening when the refreshed team is at the hard limit', async () => {
    mocks.hardLimit = 1;
    mocks.refreshCreationState.mockResolvedValue({
      status: 'applied',
      workers: [{ status: 'running' }],
      hardLimit: 1,
    });
    render(<OrcaWorkerPanel leadSessionId="lead-1" viewVisible />);

    await expect(requestNewWorkerFromShortcut()).resolves.toBe(true);
    expect(mocks.setCreateOpen).not.toHaveBeenCalled();
  });

  it('consumes the shortcut and reports an error when authoritative creation state cannot be refreshed', async () => {
    mocks.refreshCreationState.mockResolvedValue({
      status: 'failed',
      workers: [],
      hardLimit: null,
    });
    render(<OrcaWorkerPanel leadSessionId="lead-1" viewVisible />);

    await expect(requestNewWorkerFromShortcut()).resolves.toBe(true);
    expect(mocks.setCreateOpen).not.toHaveBeenCalled();
    expect(mocks.toastError).toHaveBeenCalledWith(
      'newChat.collaboration.createWorkerRefreshFailed',
    );
  });

  it('shows a placeholder with a main-window handoff instead of the Worker conversation in the detached sidebar', () => {
    mocks.sidebarWindow = true;
    mocks.workerSessionId = 'worker-session-1';
    const onViewWorkerInMainWindow = vi.fn();
    render(
      <OrcaWorkerPanel
        leadSessionId="lead-1"
        viewVisible
        onViewWorkerInMainWindow={onViewWorkerInMainWindow}
      />,
    );

    expect(screen.getByText('orca.split.workerHiddenInSeparateWindow')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'orca.split.viewWorkerInMainWindow' }));
    expect(onViewWorkerInMainWindow).toHaveBeenCalledWith('worker-session-1');
  });

  it('does not retain an in-flight shortcut after the visible panel unmounts', async () => {
    const pending = deferred<{ status: 'applied'; workers: []; hardLimit: number }>();
    mocks.refreshCreationState.mockReturnValue(pending.promise);
    const panel = render(<OrcaWorkerPanel leadSessionId="lead-1" viewVisible />);

    const request = requestNewWorkerFromShortcut();
    await waitFor(() => expect(mocks.refreshCreationState).toHaveBeenCalledOnce());
    panel.unmount();
    await act(async () => pending.resolve({ status: 'applied', workers: [], hardLimit: 2 }));

    await expect(request).resolves.toBe(true);
    expect(mocks.setCreateOpen).not.toHaveBeenCalled();
    await expect(requestNewWorkerFromShortcut()).resolves.toBe(false);
  });
});
