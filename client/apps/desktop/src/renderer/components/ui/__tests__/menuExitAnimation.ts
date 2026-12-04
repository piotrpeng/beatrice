import { fireEvent } from '@testing-library/react';
import { onTestFinished, vi } from 'vitest';

export function simulateMenuExitAnimation() {
  const getStyle = window.getComputedStyle.bind(window);
  const styleSpy = vi.spyOn(window, 'getComputedStyle').mockImplementation((element) => {
    const style = getStyle(element);
    if (element.getAttribute('role') === 'menu') {
      // jsdom does not run CSS animations. Keep Radix Presence and its focus handling real.
      Object.defineProperty(style, 'animationName', { configurable: true, get: () =>
        element.getAttribute('data-state') === 'closed' ? 'float-out' : 'float-in' });
    }
    return style;
  });
  vi.stubGlobal('CSS', { ...globalThis.CSS, escape: (value: string) => value });
  onTestFinished(() => {
    styleSpy.mockRestore();
    vi.unstubAllGlobals();
  });

  return (menu: HTMLElement, phase: 'start' | 'end') => {
    const event = new Event(`animation${phase}`, { bubbles: true });
    Object.defineProperty(event, 'animationName', { value: phase === 'start' ? 'float-in' : 'float-out' });
    fireEvent(menu, event);
  };
}
