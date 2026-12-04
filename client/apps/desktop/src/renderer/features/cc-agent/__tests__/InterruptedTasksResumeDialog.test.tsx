// @vitest-environment jsdom
// Modified by the Kwork project.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CONTINUE_AFTER_APP_EXIT_PROMPT, type InterruptedResumeCandidate } from '../../../../shared/interruptedTurn';
import { InterruptedTasksResumeDialog } from '../InterruptedTasksResumeDialog';

const state = vi.hoisted(() => ({
  ownerId: 'owner',
  coverHeld: false,
  dbStatus: 'ready',
  list: vi.fn(),
  send: vi.fn(),
  toast: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { count?: number }) => options?.count ? `${key} ${options.count}` : key,
  }),
}));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ dataOwnerId: state.ownerId }) }));
vi.mock('@/contexts/AppShellCoverContext', () => ({
  useAppShellCover: () => ({ coverHeld: state.coverHeld, localDbGateStatus: state.dbStatus }),
}));
vi.mock('@/contexts/LoginHandoffContext', () => ({ useLoginHandoff: () => ({ brandStageMounted: false }) }));
vi.mock('@/contexts/dataOwnerGeneration', () => ({
  getDataOwnerGeneration: () => state.ownerId,
  isDataOwnerGenerationCurrent: (owner: string) => owner === state.ownerId,
}));
vi.mock('@/components/sidebar/VendorIcon', () => ({ VendorIcon: () => null, agentKindToVendor: () => 'cc' }));
vi.mock('@/lib/makerChatStore', () => ({ makerChatStore: { sendUiTrigger: state.send } }));
vi.mock('@/lib/toast', () => ({ toast: { error: state.toast } }));
vi.mock('@/components/ui/confirm-dialog', () => ({
  ConfirmDialog: (props: {
    open: boolean; loading: boolean; content: ReactNode; title: string; confirmText: string;
    cancelText: string; confirmDisabled: boolean; onConfirm: () => void; onOpenChange: (open: boolean) => void;
  }) => props.open ? (
    <div role="alertdialog" aria-label={props.title}>
      {props.content}
      <button disabled={props.loading || props.confirmDisabled} onClick={props.onConfirm}>{props.confirmText}</button>
      <button onClick={() => props.onOpenChange(false)}>{props.cancelText}</button>
    </div>
  ) : null,
}));

const i18n = 'chat.interruptedResumeDialog.';
function candidate(id: string, title: string, startedAt = 100): InterruptedResumeCandidate {
  return {
    session: { id, title, workingDir: 'awb://project', agentKind: 'cc' },
    startedAt,
    interruptedAt: Date.now(),
    activity: null,
  };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  state.coverHeld = false;
  state.dbStatus = 'ready';
});

describe('InterruptedTasksResumeDialog', () => {
  function mount(ownerId: string) {
    state.ownerId = ownerId;
    vi.stubGlobal('electronAPI', { maker: { interruptedResumeCandidates: state.list } });
    return render(<InterruptedTasksResumeDialog />);
  }

  it('defaults to all selected and continues only checked tasks still on the same turn', async () => {
    const first = candidate('t1', 'First');
    const second = candidate('t2', 'Second');
    const movedOn = candidate('t3', 'Moved on');
    state.list
      .mockResolvedValueOnce([first, second, movedOn])
      .mockResolvedValueOnce([first, second, { ...movedOn, startedAt: 200 }]);
    state.send.mockResolvedValue(undefined);
    mount('selection');

    await screen.findByRole('alertdialog');
    const all = screen.getByRole('checkbox', { name: i18n + 'selectAll' }) as HTMLInputElement;
    expect(all.checked).toBe(true);
    fireEvent.click(all);
    expect((screen.getByRole('button', { name: 'chat.interruptedBanner.continueAction' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(all);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Second' }));
    expect(all.indeterminate).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: i18n + 'continueSelected 2' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(state.send).toHaveBeenCalledExactlyOnceWith('t1', CONTINUE_AFTER_APP_EXIT_PROMPT, 100);
  });

  it('waits for the local database and remembers a dismissal across remounts', async () => {
    state.dbStatus = 'pending';
    state.list.mockResolvedValue([candidate('t4', 'Deferred')]);
    const view = mount('defer');
    expect(state.list).not.toHaveBeenCalled();
    state.dbStatus = 'ready';
    view.rerender(<InterruptedTasksResumeDialog suspended />);
    expect(state.list).not.toHaveBeenCalled();
    view.rerender(<InterruptedTasksResumeDialog />);
    await screen.findByRole('alertdialog');
    fireEvent.click(screen.getByRole('button', { name: i18n + 'later' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    view.unmount();
    mount('defer');
    expect(state.list).toHaveBeenCalledTimes(1);
    expect(state.send).not.toHaveBeenCalled();
  });

  it('does not continue tasks from an account that changed during confirmation', async () => {
    const row = candidate('t5', 'Own row');
    let finishRecheck!: (rows: InterruptedResumeCandidate[]) => void;
    state.list.mockResolvedValueOnce([row]).mockReturnValueOnce(new Promise((resolve) => { finishRecheck = resolve; }));
    const view = mount('previous-owner');
    await screen.findByRole('alertdialog');
    fireEvent.click(screen.getByRole('button', { name: i18n + 'continueSelected 1' }));
    state.ownerId = 'next-owner';
    state.list.mockResolvedValue([]);
    view.rerender(<InterruptedTasksResumeDialog />);
    finishRecheck([row]);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(state.send).not.toHaveBeenCalled();
  });
});
