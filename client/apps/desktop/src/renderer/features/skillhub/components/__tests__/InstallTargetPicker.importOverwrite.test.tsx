// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InstallTargetPicker } from '../InstallTargetPicker';

const confirm = vi.hoisted(() => vi.fn());
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm }) }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn() } }));
vi.mock('../../hooks/useProjectsForPicker', () => ({ useProjectsForPicker: () => ({ projects: [], loading: false }) }));

beforeEach(() => {
  confirm.mockReset();
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    awb: { get: vi.fn(async () => ({ configured: true })) },
    skillhub: { registry: { getByName: vi.fn(async () => ({ success: false })) } },
  } });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function mount(runAction: ReturnType<typeof vi.fn>, complete = vi.fn()) {
  render(<InstallTargetPicker open skill={{ name: 'acc-example' }} onClose={vi.fn()} onInstallComplete={complete} runAction={runAction} />);
  return complete;
}
async function install() {
  const button = await screen.findByRole('button', { name: /skillhub.installPicker.remotePersonal/ });
  await act(async () => { fireEvent.click(button); });
}

describe('AWB local import overwrite confirmation', () => {
  it('does not promise a local backup for remote overwrite, and uses explicit force after confirmation', async () => {
    confirm.mockResolvedValue(true);
    const action = vi.fn()
      .mockResolvedValueOnce({ success: false, errorCode: 'CONFLICT_USER_OWNED' })
      .mockResolvedValueOnce({ success: true, absolutePath: 'awb://personal/.agents/skills/acc-example' });
    const complete = mount(action);
    await install();
    await waitFor(() => expect(complete).toHaveBeenCalledWith({ name: 'acc-example', absolutePath: 'awb://personal/.agents/skills/acc-example' }));
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({
      description: 'skillhub.installPicker.conflictDialog.remoteDescription',
    }));
    expect(action.mock.calls).toEqual([
      [{ name: 'acc-example', installPath: undefined }],
      [{ name: 'acc-example', installPath: undefined, force: true }],
    ]);
  });

  it('leaves the imported file grant unconsumed when cancelled, so the same picker can retry', async () => {
    confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const action = vi.fn()
      .mockResolvedValueOnce({ success: false, errorCode: 'CONFLICT_USER_OWNED' })
      .mockResolvedValueOnce({ success: false, errorCode: 'CONFLICT_USER_OWNED' })
      .mockResolvedValueOnce({ success: true });
    const complete = mount(action);
    await install();
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole('button', { name: /skillhub.installPicker.remotePersonal/ }).hasAttribute('disabled')).toBe(false));
    expect(action).toHaveBeenCalledTimes(1);
    expect(complete).not.toHaveBeenCalled();
    await install();
    await waitFor(() => expect(complete).toHaveBeenCalledTimes(1));
    expect(action.mock.calls[2][0]).toEqual({ name: 'acc-example', installPath: undefined, force: true });
  });

  it('keeps the existing local backup confirmation for non-AWB imports', async () => {
    window.electronAPI.awb.get = vi.fn(async () => ({ configured: false })) as never;
    confirm.mockResolvedValue(true);
    const action = vi.fn()
      .mockResolvedValueOnce({ success: false, errorCode: 'CONFLICT_USER_OWNED' })
      .mockResolvedValueOnce({ success: true });
    const complete = mount(action);
    const button = await screen.findByRole('button', { name: /skillhub.installPicker.global/ });
    await act(async () => { fireEvent.click(button); });
    await waitFor(() => expect(complete).toHaveBeenCalledTimes(1));
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({
      description: 'skillhub.installPicker.conflictDialog.description',
    }));
    expect(action.mock.calls[1][0]).toEqual({ name: 'acc-example', installPath: undefined, force: true });
  });

  it('shows non-conflict errors without asking for destructive overwrite', async () => {
    const action = vi.fn(async () => ({ success: false, errorCode: 'INTERNAL', message: 'offline' }));
    const complete = mount(action);
    await install();
    await screen.findByText('offline');
    expect(confirm).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    expect(action).toHaveBeenCalledTimes(1);
  });
});
