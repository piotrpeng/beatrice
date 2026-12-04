// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createPortal } from 'react-dom';
import { PendingQueuePanel } from '@/components/new-chat/PendingQueuePanel';
import { Tooltip } from '@/components/ui/tooltip';
import type { QueuedMessage } from '@/lib/makerChatStore';
import { useComposerQueueEditLock } from '@/components/new-chat/pendingQueueLocks';

vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));

afterEach(cleanup);

it('shows the full queued body and attachments and keeps existing row commands', () => {
  const text = 'First line\nSecond line';
  const entry = {
    clientId: 'pending-1',
    text,
    createOpts: { workingDir: 'awb://demo' },
    chatMessage: { role: 'user', content: text, files: [{ name: 'report.txt', path: 'report.txt' }] },
  } as QueuedMessage;
  const remove = vi.fn();
  const edit = vi.fn();
  const steer = vi.fn(async () => true);
  const { container } = render(
    <Tooltip.Provider>
      <PendingQueuePanel queue={[entry]} expanded={false} onToggle={() => {}} onRemove={remove}
        onEditBegin={edit} onSteer={steer} inConversation turnRunning />
    </Tooltip.Provider>,
  );
  const row = screen.getByRole('listitem');
  expect(row.getAttribute('data-queued-message')).toBe('pending-1');
  const body = container.querySelector('[data-queue-row-body]');
  expect(body?.textContent).toBe(text);
  expect(body?.classList.contains('truncate')).toBe(false);
  expect(within(row).getByText('report.txt')).toBeTruthy();
  fireEvent.click(within(row).getByRole('button', { name: /editAria/i }));
  fireEvent.click(within(row).getByRole('button', { name: /steerAria/i }));
  fireEvent.click(within(row).getByRole('button', { name: /removeAria/i }));
  expect(edit).toHaveBeenCalledWith(entry);
  expect(steer).toHaveBeenCalledWith('pending-1');
  expect(remove).toHaveBeenCalledWith('pending-1');
});

it('keeps the composer edit lock when the queue moves out of the history window', () => {
  const LockProbe = ({ target }: { target: HTMLElement | null }) => {
    useComposerQueueEditLock('task', 'pending-1', onLock);
    const queue = <div>Queued messages</div>;
    return target ? createPortal(queue, target) : queue;
  };
  const onLock = vi.fn();
  const target = document.createElement('div');
  const view = render(<LockProbe target={target} />);
  view.rerender(<LockProbe target={null} />);
  expect(onLock.mock.calls).toEqual([['pending-1', true]]);
  view.unmount();
  expect(onLock.mock.calls).toEqual([['pending-1', true], ['pending-1', false]]);
});
