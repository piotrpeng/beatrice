// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

const { listeners } = vi.hoisted(() => ({ listeners: [] as (() => void)[] }));
vi.mock('@/themes/theme-service', () => ({
  themeService: {
    onDidChangeTheme: (cb: () => void) => {
      listeners.push(cb);
      return () => listeners.splice(listeners.indexOf(cb), 1);
    },
  },
}));

import { readChibiToastPalette, syncChibiToastPaletteToMain } from '../chibiToastPalette';

const TOKENS: Record<string, string> = {
  'cmd-palette-bg': '#2c2c2a',
  'cmd-palette-border': '#3c3c3a',
  'cmd-palette-shadow': '0 4px 12px rgb(0 0 0 / 0.3)',
  'text-primary': '#d4d4d4',
  'text-secondary': '#a3a3a3',
  'text-tertiary': '#737373',
  'surface-chip': '#3c3c3a',
};

function applyTheme(tokens: Record<string, string>) {
  for (const [k, v] of Object.entries(tokens)) document.documentElement.style.setProperty(`--${k}`, v);
}

afterEach(() => {
  document.documentElement.removeAttribute('style');
  listeners.length = 0;
});

describe('chibi toast palette', () => {
  it('reads the panel material and text colors of the current theme', () => {
    applyTheme(TOKENS);
    expect(readChibiToastPalette()).toEqual({
      surface: '#2c2c2a',
      border: '#3c3c3a',
      shadow: '0 4px 12px rgb(0 0 0 / 0.3)',
      text: '#d4d4d4',
      'text-secondary': '#a3a3a3',
      'text-tertiary': '#737373',
      chip: '#3c3c3a',
    });
  });

  it('returns null before a theme is applied', () => {
    expect(readChibiToastPalette()).toBeNull();
  });

  it('pushes once on start and again after every theme change', () => {
    const push = vi.fn(async () => ({ ok: true as const }));
    window.electronAPI = { notificationSetToastPalette: push } as unknown as typeof window.electronAPI;
    applyTheme(TOKENS);
    const stop = syncChibiToastPaletteToMain();
    expect(push).toHaveBeenCalledTimes(1);
    applyTheme({ ...TOKENS, 'cmd-palette-bg': '#ffffff' });
    listeners.forEach((cb) => cb());
    expect(push).toHaveBeenLastCalledWith(expect.objectContaining({ surface: '#ffffff' }));
    stop();
    expect(listeners).toHaveLength(0);
  });
});
