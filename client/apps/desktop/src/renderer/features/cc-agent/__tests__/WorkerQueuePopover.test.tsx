// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkerQueuePopover } from '../WorkerQueuePopover';

const mocks = vi.hoisted(() => ({ list: vi.fn(), update: vi.fn(), error: vi.fn() }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key }) }));
vi.mock('@/lib/toast', () => ({ toast: { error: mocks.error } }));
vi.mock('@/lib/makerTransport', () => ({ orcaWorkflowsFor: () => ({
  listWorkerQueuedMessages: mocks.list, updateWorkerQueuedMessage: mocks.update,
}) }));
const entry = (id: string, overrides = {}) => ({ queuedMessageId: id, position: 0, source: 'lead', content: id, consuming: false, steering: false, ...overrides });
afterEach(cleanup);
beforeEach(() => {
  vi.clearAllMocks();
  mocks.list.mockResolvedValue({ ok: true, messages: [entry('draft')] });
  mocks.update.mockResolvedValue({ ok: true });
});
async function open(workerRef: string | undefined) {
  render(<WorkerQueuePopover leadSessionId="lead" workerRef={workerRef} />);
  fireEvent.click(screen.getByRole('button', { name: 'orca.queue.title' }));
  await screen.findByText('draft');
  // 主进程 maker:worker:queue:* 只认 leadSessionId。
  expect(mocks.list).toHaveBeenCalledWith({ leadSessionId: 'lead', ...(workerRef ? { workerRef } : {}) });
}
describe('WorkerQueuePopover', () => {
  it.each(['reject', 'result'] as const)('keeps the editable draft on %s failure and closes it only after successful retry', async (mode) => {
    if (mode === 'reject') mocks.update.mockRejectedValueOnce(new Error('retry'));
    else mocks.update.mockResolvedValueOnce({ ok: false, message: 'retry' });
    await open('worker');
    fireEvent.click(screen.getByRole('button', { name: 'orca.queue.edit' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'keep this draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }));
    await waitFor(() => expect(mocks.error).toHaveBeenCalledWith('retry'));
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('keep this draft');
    expect((screen.getByRole('button', { name: 'common.save' }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }));
    await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
    expect(mocks.update).toHaveBeenLastCalledWith({ leadSessionId: 'lead', workerRef: 'worker', queuedMessageId: 'draft', message: 'keep this draft' });
  });
  it('offers controls only for lead messages that are neither consuming nor steering', async () => {
    mocks.list.mockResolvedValue({ ok: true, messages: [entry('draft'), entry('report', { source: 'worker_report' }), entry('consuming', { consuming: true }), entry('steering', { steering: true })] });
    await open('worker');
    for (const id of ['report', 'consuming', 'steering']) {
      expect(within(screen.getByText(id).parentElement!).queryAllByRole('button')).toHaveLength(0);
    }
    expect(screen.getByRole('button', { name: 'orca.queue.edit' })).toBeTruthy();
  });
  it('does not expose Worker controls for the Lead own queue', async () => {
    await open(undefined);
    expect(screen.queryByRole('button', { name: 'orca.queue.edit' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'orca.queue.steer' })).toBeNull();
  });
});
