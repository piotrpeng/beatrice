// @vitest-environment jsdom
import React from 'react';
import { transferableAbortController } from 'node:util';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryRouter, RouterProvider, useNavigate } from 'react-router-dom';
import { useFileRouteLeaveGuard } from '../features/cc-agent/workdir-browse/hooks/useFileRouteLeaveGuard';
import { useConfirmSwitchAwayIfDirty } from '../features/cc-agent/workdir-browse/hooks/useConfirmSwitchAwayIfDirty';
import { setActiveFileBodyHandle } from '../features/cc-agent/workdir-browse/lib/activeFileBodyHandle';
const mocks = vi.hoisted(() => ({ confirmThree: vi.fn() }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => mocks }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
const nativeAbortController = transferableAbortController();
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('AbortController', nativeAbortController.constructor);
  vi.stubGlobal('AbortSignal', nativeAbortController.signal.constructor);
});
afterEach(() => { cleanup(); setActiveFileBodyHandle(null); vi.clearAllMocks(); vi.unstubAllGlobals(); });
function fixture(markdown = false) {
  let dirty = true;
  const handle = { isDirty: () => dirty, save: vi.fn(async () => { dirty = false; return true; }), discard: vi.fn(() => { dirty = false; }) };
  const ref = { current: handle };
  setActiveFileBodyHandle(handle);
  function Editor() {
    const navigate = useNavigate();
    useFileRouteLeaveGuard(ref, markdown ? 'note.md' : 'note.txt');
    const confirmSwitch = useConfirmSwitchAwayIfDirty();
    return <><button onClick={async () => { if (await confirmSwitch('note.txt', 'other.txt')) navigate('?file=other.txt'); }}>file</button><button onClick={() => navigate('/new')}>new</button><button onClick={() => navigate('/settings')}>settings</button><button onClick={() => navigate('?file=note.txt&search=word')}>search</button></>;
  }
  const router = createMemoryRouter([{ path: '/files', element: <Editor /> }, { path: '/new', element: <div>new page</div> }, { path: '/settings', element: <div>settings page</div> }], { initialEntries: ['/files?file=note.txt'] });
  render(<RouterProvider router={router} />);
  return { handle, router };
}
describe('doc file route leave protection', () => {
  it('blocks any route exit; cancel keeps the editor and discard proceeds once', async () => {
    mocks.confirmThree.mockResolvedValueOnce('cancel').mockResolvedValueOnce('tertiary');
    const f = fixture(); fireEvent.click(screen.getByText('new'));
    await waitFor(() => expect(mocks.confirmThree).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(f.router.state.location.pathname).toBe('/files'));
    fireEvent.click(screen.getByText('settings'));
    await screen.findByText('settings page'); expect(f.handle.discard).toHaveBeenCalledOnce();
  });
  it('waits for saving and stays when saving fails or newer edits remain', async () => {
    mocks.confirmThree.mockResolvedValue('confirm'); const f = fixture();
    f.handle.save.mockResolvedValueOnce(false);
    fireEvent.click(screen.getByText('new')); await waitFor(() => expect(f.handle.save).toHaveBeenCalledOnce());
    expect(f.router.state.location.pathname).toBe('/files');
    await act(async () => { await Promise.resolve(); });
    fireEvent.click(screen.getByText('new')); await screen.findByText('new page');
  });
  it.each(['confirm', 'tertiary', 'cancel'])('an explicit file switch %s never prompts twice', async (choice) => {
    mocks.confirmThree.mockResolvedValue(choice); const f = fixture();
    fireEvent.click(screen.getByText('file'));
    await waitFor(() => expect(mocks.confirmThree).toHaveBeenCalledOnce());
    if (choice !== 'cancel') await waitFor(() => expect(f.router.state.location.search).toBe('?file=other.txt'));
    else expect(f.router.state.location.search).toBe('?file=note.txt');
    expect(mocks.confirmThree).toHaveBeenCalledOnce();
  });
  it.each(['confirm', 'save'])('a rejected %s releases the blocked transition and allows retry', async (failure) => {
    const f = fixture();
    if (failure === 'confirm') mocks.confirmThree.mockRejectedValueOnce(new Error('cancelled provider'));
    else { mocks.confirmThree.mockResolvedValue('confirm'); f.handle.save.mockRejectedValueOnce(new Error('save failed')); }
    fireEvent.click(screen.getByText('new'));
    await waitFor(() => expect(mocks.confirmThree).toHaveBeenCalledOnce());
    await waitFor(() => expect([...f.router.state.blockers.values()].every((entry) => entry.state === 'unblocked')).toBe(true));
    expect(f.router.state.location.pathname).toBe('/files');
    mocks.confirmThree.mockResolvedValue('tertiary'); fireEvent.click(screen.getByText('new'));
    await screen.findByText('new page');
  });
  it('does not ask for same-document query navigation or markdown auto-flush exits', async () => {
    const f = fixture(); fireEvent.click(screen.getByText('search'));
    await waitFor(() => expect(f.router.state.location.search).toBe('?file=note.txt&search=word'));
    expect(mocks.confirmThree).not.toHaveBeenCalled(); cleanup();
    fixture(true); fireEvent.click(screen.getByText('new')); await screen.findByText('new page');
    expect(mocks.confirmThree).not.toHaveBeenCalled();
  });
});
