// @vitest-environment jsdom
/**
 * 延迟挂载弹层：没点之前只有假触发器；第一次点击挂上真的并直接打开；eager 挂上后不再退回假触发器。
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DeferredPopup } from '../DeferredPopup';

afterEach(cleanup);

const real = vi.fn();
const Real = ({ open }: { open: boolean }) => {
  real(open);
  return <div data-testid="real" data-open={String(open)} />;
};
const trigger = <button type="button">pick</button>;

describe('DeferredPopup', () => {
  it('没点之前只有假触发器，真选择器不挂载', () => {
    real.mockClear();
    render(<DeferredPopup trigger={trigger} ariaLabel="Status">{(open) => <Real open={open} />}</DeferredPopup>);
    const btn = screen.getByRole('button', { name: 'Status' });
    expect(btn.getAttribute('data-deferred-popup')).not.toBeNull();
    expect(btn.getAttribute('aria-haspopup')).toBe('dialog');
    expect(btn.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('real')).toBeNull();
    expect(real).not.toHaveBeenCalled();
  });

  it('第一次点击换成真选择器并直接打开，点击不冒泡到行', () => {
    const rowClick = vi.fn();
    render(
      <div onClick={rowClick}>
        <DeferredPopup trigger={trigger} ariaLabel="Status">{(open) => <Real open={open} />}</DeferredPopup>
      </div>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Status' }));
    expect(screen.getByTestId('real').getAttribute('data-open')).toBe('true');
    expect(rowClick).not.toHaveBeenCalled();
  });

  it('eager 直接挂真的，之后 eager 变回 false 也不退回假触发器', () => {
    const { rerender } = render(
      <DeferredPopup trigger={trigger} eager>{(open) => <Real open={open} />}</DeferredPopup>,
    );
    expect(screen.getByTestId('real').getAttribute('data-open')).toBe('false');
    rerender(<DeferredPopup trigger={trigger}>{(open) => <Real open={open} />}</DeferredPopup>);
    expect(screen.getByTestId('real')).toBeTruthy();
  });
});
