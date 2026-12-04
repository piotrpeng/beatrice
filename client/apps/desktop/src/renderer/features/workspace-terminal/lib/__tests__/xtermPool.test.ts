// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';

import { __resetPoolForTesting, getOrCreateXterm, openTerminalExternalLink } from '../xtermPool';
import { themeService } from '@/themes/theme-service';

const { warn } = vi.hoisted(() => ({
  warn: vi.fn(),
}));

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ warn }),
}));

describe('terminal theme', () => {
  afterEach(() => {
    __resetPoolForTesting();
    document.documentElement.classList.remove('dark');
    document.documentElement.style.removeProperty('--surface');
    document.documentElement.style.removeProperty('--text-primary');
    document.documentElement.style.removeProperty('--surface-chip');
  });

  it('uses a readable ANSI palette on light themes and updates pooled terminals on theme changes', () => {
    const root = document.documentElement;
    root.style.setProperty('--surface', '#ffffff');
    root.style.setProperty('--text-primary', '#262626');
    const entry = getOrCreateXterm('terminal-theme');
    expect(entry.terminal.options.theme?.background).toBe('#ffffff');
    expect(entry.terminal.options.theme?.red).toBe('#b42318');
    expect(entry.terminal.options.theme?.brightBlue).toBe('#2458a6');

    root.classList.add('dark');
    root.style.setProperty('--surface', '#1f1f1e');
    root.style.setProperty('--text-primary', '#d4d4d4');
    themeService.applyTheme({ id: 'test-dark', name: 'Dark', type: 'dark', colors: {} });
    expect(getOrCreateXterm('terminal-theme')).toBe(entry);
    expect(entry.terminal.options.theme?.background).toBe('#1f1f1e');
    expect(entry.terminal.options.theme?.red).toBeUndefined();

    root.style.setProperty('--surface', '#ffffff');
    root.style.setProperty('--text-primary', '#262626');
    themeService.applyTheme({ id: 'test-light', name: 'Light', type: 'light', colors: {} });
    expect(entry.terminal.options.theme?.background).toBe('#ffffff');
    expect(entry.terminal.options.theme?.red).toBe('#b42318');
  });

  it('keeps the captured SSH prompt on a light surface without changing its ANSI bytes', async () => {
    const root = document.documentElement;
    root.style.setProperty('--surface', '#ffffff');
    root.style.setProperty('--text-primary', '#262626');
    const terminal = getOrCreateXterm('ssh-prompt').terminal;
    const prompt = '\x1b[0m[\x1b[32;40;1mdev\x1b[39;40;1m@\x1b[31;40;1mlocalhost \x1b[35;40;1m~\x1b[0m]$ ';

    await new Promise<void>((resolve) => terminal.write(prompt, resolve));
    const row = terminal.buffer.active.getLine(0);
    const dev = row?.getCell(1);
    const at = row?.getCell(4);
    expect(dev?.getChars()).toBe('d');
    expect(dev?.isBgPalette()).toBe(true);
    expect(dev?.getBgColor()).toBe(0);
    expect(at?.isBgPalette()).toBe(true);
    expect(at?.getBgColor()).toBe(0);
    expect(terminal.options.theme?.black).toBe(terminal.options.theme?.background);
    expect(terminal.options.minimumContrastRatio).toBe(4.5);

    await new Promise<void>((resolve) => terminal.write('\x1b[30;40mX', resolve));
    expect(terminal.options.theme?.black).toBe('#ffffff');
    expect(terminal.options.minimumContrastRatio).toBe(4.5);

    root.classList.add('dark');
    themeService.applyTheme({ id: 'test-dark', name: 'Dark', type: 'dark', colors: {} });
    expect(terminal.options.theme?.black).toBeUndefined();
    expect(terminal.options.minimumContrastRatio).toBe(1);
  });
});

describe('openTerminalExternalLink', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('routes detected URLs through the host external-link bridge', async () => {
    const openExternal = vi.fn().mockResolvedValue({ success: true });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { openExternal },
    });

    const event = new MouseEvent('click');
    const url = 'https://git.example.com/project/-/merge_requests/42';

    openTerminalExternalLink(event, url);

    expect(openExternal).toHaveBeenCalledOnce();
    expect(openExternal).toHaveBeenCalledWith(url);
    await vi.waitFor(() => expect(warn).not.toHaveBeenCalled());
  });

  it('logs when the host rejects or cannot open the URL', async () => {
    const openExternal = vi.fn().mockResolvedValue({ success: false });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { openExternal },
    });

    openTerminalExternalLink(new MouseEvent('click'), 'https://example.com/rejected');

    await vi.waitFor(() => {
      expect(warn).toHaveBeenCalledWith('terminal link open rejected or failed');
    });
  });

  it('logs when the external-link IPC call fails', async () => {
    const openExternal = vi.fn().mockRejectedValue(new Error('IPC unavailable'));
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { openExternal },
    });

    openTerminalExternalLink(new MouseEvent('click'), 'https://example.com/ipc-error');

    await vi.waitFor(() => {
      expect(warn).toHaveBeenCalledWith('terminal link open IPC failed');
    });
  });
});
