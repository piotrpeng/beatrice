// @vitest-environment jsdom
// Modified by the Kwork project.

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { ConfirmDialogProvider, useConfirmDialog } from '@/components/ui/confirm-dialog-provider';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

afterEach(() => {
  cleanup();
  window.location.hash = '';
  vi.useRealTimers();
});

function Harness({ onOutcome }: { onOutcome: (label: string, confirmed: boolean) => void }) {
  const { confirm } = useConfirmDialog();
  const [standalone, setStandalone] = useState(false);
  function ask(label: string, blocking = false) {
    void confirm({ title: label, description: label, confirmText: label + ' OK', blocking })
      .then(confirmed => onOutcome(label, confirmed));
  }
  return (
    <>
      <button data-testid="first" onClick={() => ask('First')}>Ask first</button>
      <button data-testid="block" onClick={() => ask('Expired', true)}>Expire</button>
      <button data-testid="second" onClick={() => ask('Second')}>Ask second</button>
      <button data-testid="standalone" onClick={() => setStandalone(true)}>Open standalone</button>
      <ConfirmDialog
        open={standalone}
        onOpenChange={setStandalone}
        title="Standalone"
        description="Standalone description"
      />
    </>
  );
}

it.each(['#/cc-agent', '#/team/workspace/'])(
  'opens a blocking confirmation immediately and holds new confirmations through dismissal at %s',
  async (route) => {
    window.location.hash = route;
    vi.useFakeTimers();
    const outcomes = vi.fn();
    render(<ConfirmDialogProvider><Harness onOutcome={outcomes} /></ConfirmDialogProvider>);

    fireEvent.click(screen.getByTestId('first'));
    const first = screen.getByRole('alertdialog');
    fireEvent.click(screen.getByTestId('block'));
    const blocking = screen.getByText('Expired OK').closest('[role="alertdialog"]');
    expect(blocking).not.toBeNull();
    expect(Number((blocking as HTMLElement).style.zIndex)).toBeGreaterThan(Number(first.style.zIndex));
    expect(document.activeElement).toBe(screen.getByText('Expired OK'));
    fireEvent.click(screen.getByTestId('second'));
    fireEvent.click(screen.getByTestId('standalone'));
    expect(screen.queryByText('Second OK')).toBeNull();
    expect(screen.queryByText('Standalone description')).toBeNull();
    expect(outcomes).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(screen.getByText('Expired OK'));
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(outcomes).toHaveBeenCalledExactlyOnceWith('Expired', true);
    expect(screen.queryByText('Standalone description')).not.toBeNull();
    expect(screen.queryByText('Second OK')).toBeNull();
    expect(screen.queryByText('First OK')).not.toBeNull();
  },
);

it('returns focus to the interrupted confirmation if it is still mounted', async () => {
  vi.useFakeTimers();
  render(<ConfirmDialogProvider><Harness onOutcome={() => undefined} /></ConfirmDialogProvider>);
  fireEvent.click(screen.getByTestId('first'));
  const original = screen.getByText('First OK');
  original.focus();
  fireEvent.click(screen.getByTestId('block'));
  expect(document.activeElement).toBe(screen.getByText('Expired OK'));

  await act(async () => {
    fireEvent.click(screen.getByText('Expired OK'));
    await vi.advanceTimersByTimeAsync(200);
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(document.activeElement).toBe(original);
});
