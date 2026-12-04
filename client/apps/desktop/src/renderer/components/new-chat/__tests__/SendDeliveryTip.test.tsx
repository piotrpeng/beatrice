// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SendDeliveryTip } from '../SendDeliveryTip';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const queue = 'settings.composer.followUp.options.queue';
const steer = 'settings.composer.followUp.options.steer';

function Harness({ onSend }: { onSend: (mode: string) => void }) {
  const [mode, setMode] = useState<'queue' | 'steer'>('queue');
  const [alternate, setAlternate] = useState(false);
  return (
    <div>
      <textarea aria-label="Composer" />
      <SendDeliveryTip
        enabled
        defaultMode={mode}
        modifierSendsAlternate
        platform="linux"
        onSend={onSend}
        onDefaultChange={setMode}
        onAlternatePreviewChange={setAlternate}
      >
        <span>
          <button type="button" data-alternate={alternate} onClick={() => onSend(mode)}>Send</button>
        </span>
      </SendDeliveryTip>
    </div>
  );
}

describe('SendDeliveryTip', () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('offers both keyboard shortcuts and swaps the default without sending or moving composer focus', () => {
    const send = vi.fn();
    render(<Harness onSend={send} />);
    const composer = screen.getByRole('textbox');
    composer.focus();
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Send' }));

    const queueRow = screen.getByRole('menuitem', { name: new RegExp(queue) });
    const steerRow = screen.getByRole('menuitem', { name: new RegExp(steer) });
    expect(queueRow.getAttribute('aria-keyshortcuts')).toBe('Enter');
    expect(steerRow.getAttribute('aria-keyshortcuts')).toBe('Control+Enter');
    const swap = screen.getByRole('menuitem', { name: 'newChat.sendDelivery.switchToSteer' });
    expect(fireEvent.mouseDown(swap)).toBe(false);
    fireEvent.click(swap);
    expect(send).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(composer);
    expect(steerRow.getAttribute('aria-keyshortcuts')).toBe('Enter');
    expect(queueRow.getAttribute('aria-keyshortcuts')).toBe('Control+Enter');
    fireEvent.click(queueRow);
    expect(send).toHaveBeenCalledWith('queue');
  });

  it('moves focus from the send button to the default and then the alternate with arrow keys', async () => {
    const send = vi.fn();
    render(<Harness onSend={send} />);
    const button = screen.getByRole('button', { name: 'Send' });
    act(() => button.focus());
    fireEvent.keyDown(button, { key: 'ArrowUp' });
    const queueRow = screen.getByRole('menuitem', { name: new RegExp(queue) });
    const steerRow = screen.getByRole('menuitem', { name: new RegExp(steer) });
    await waitFor(() => expect(document.activeElement).toBe(queueRow));
    fireEvent.keyDown(queueRow, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(steerRow);
    fireEvent.click(steerRow);
    expect(send).toHaveBeenCalledWith('steer');
  });

  it('opens on touch hold and eats the release click', () => {
    vi.useFakeTimers();
    const send = vi.fn();
    render(<Harness onSend={send} />);
    const button = screen.getByRole('button', { name: 'Send' });
    fireEvent.pointerDown(button, { pointerType: 'touch', clientX: 40, clientY: 30 });
    act(() => vi.advanceTimersByTime(450));
    expect(screen.getByRole('menu').hasAttribute('data-touch')).toBe(true);
    fireEvent.pointerUp(button, { pointerType: 'touch' });
    fireEvent.click(button);
    expect(send).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('menuitem', { name: new RegExp(steer) }));
    expect(send).toHaveBeenCalledWith('steer');
  });
});
