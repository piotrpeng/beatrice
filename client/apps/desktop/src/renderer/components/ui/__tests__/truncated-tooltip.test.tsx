// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TruncatedTooltip, isContentTruncated } from '../truncated-tooltip';

const callbacks = new Set<() => void>();
let textWidth: number;

class TestResizeObserver {
  private readonly observed = new Set<Element>();
  private readonly notify = () => {
    const entries = [...this.observed].map((target) => ({ target, contentRect: target.getBoundingClientRect() }));
    this.callback(entries);
  };

  constructor(private callback: (entries: Array<{ target: Element; contentRect: DOMRect }>) => void) {}
  observe(target: Element) {
    this.observed.add(target);
    callbacks.add(this.notify);
  }
  disconnect() {
    callbacks.delete(this.notify);
    this.observed.clear();
  }
  unobserve(target: Element) { this.observed.delete(target); }
}

beforeEach(() => {
  textWidth = 160;
  vi.stubGlobal('ResizeObserver', TestResizeObserver);
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(80);
  vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute('data-truncated-text') ? textWidth : 80;
  });
});

afterEach(() => {
  cleanup();
  callbacks.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('TruncatedTooltip', () => {
  it('lets Tab reach clipped static text and stops adding a tab stop when it fits', () => {
    render(
      <TruncatedTooltip content="Entire label" focusable>
        <span data-truncated-text style={{ overflowX: 'hidden' }}>Entire label</span>
      </TruncatedTooltip>,
    );
    const label = screen.getByText('Entire label');
    expect(label.getAttribute('tabindex')).toBe('0');
    fireEvent.focus(label);
    expect(screen.getByRole('tooltip').textContent).toBe('Entire label');

    textWidth = 80;
    act(() => { [...callbacks].forEach((callback) => callback()); });
    expect(label.getAttribute('tabindex')).toBeNull();
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('measures the label nested in a link and preserves the original control', () => {
    const onClick = vi.fn((event: React.MouseEvent) => event.preventDefault());
    render(
      <TruncatedTooltip content="Long navigation label" side="right">
        <a href="/project" onClick={onClick}>
          <span data-truncated-text style={{ overflowX: 'hidden' }}>Long navigation label</span>
        </a>
      </TruncatedTooltip>,
    );
    const link = screen.getByRole('link', { name: 'Long navigation label' });
    expect(isContentTruncated(link)).toBe(true);
    expect(link.getAttribute('tabindex')).toBeNull();
    fireEvent.focus(link);
    expect(screen.getByRole('tooltip').textContent).toBe('Long navigation label');
    fireEvent.click(link);
    expect(onClick).toHaveBeenCalledOnce();
  });

  it('shows the full text on pointer hover when the label clips', async () => {
    const user = userEvent.setup();
    render(
      <TruncatedTooltip content="Full title">
        <a href="/item" data-truncated-text style={{ overflowX: 'hidden' }}>Full title</a>
      </TruncatedTooltip>,
    );
    const link = screen.getByRole('link', { name: 'Full title' });
    await user.hover(link);
    expect((await screen.findByRole('tooltip')).textContent).toBe('Full title');
    await user.unhover(link);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('ignores overflow that is visible and leaves fitting text out of the tab order', () => {
    render(
      <TruncatedTooltip content="Visible label" focusable>
        <span data-truncated-text style={{ overflow: 'visible' }}>Visible label</span>
      </TruncatedTooltip>,
    );
    const label = screen.getByText('Visible label');
    expect(label.getAttribute('tabindex')).toBeNull();
    fireEvent.focus(label);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });
});
