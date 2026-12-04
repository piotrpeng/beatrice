// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { setLocale, localeState } = vi.hoisted(() => ({
  setLocale: vi.fn(),
  localeState: { current: 'en' as 'system' | 'en' | 'zh-CN' | 'zh-TW' | 'ja' | 'ko' },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/hooks/useLocale', () => ({
  useLocale: () => ({
    locale: localeState.current,
    effectiveLocale: localeState.current === 'system' ? 'en' : localeState.current,
    setLocale,
  }),
}));

import { LanguageSection } from '../LanguageSection';

const prevProductMode = process.env.AWB_PRODUCT_MODE;

async function openSelect(): Promise<void> {
  const trigger = screen.getByRole('combobox');
  trigger.focus();
  fireEvent.keyDown(trigger, { key: 'ArrowDown', code: 'ArrowDown' });
  await waitFor(() => expect(screen.getByRole('listbox')).toBeTruthy());
}

describe('LanguageSection AWB locale gate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localeState.current = 'en';
    process.env.AWB_PRODUCT_MODE = '1';
    Object.defineProperty(Element.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn(),
    });
  });

  afterEach(() => {
    cleanup();
    if (prevProductMode === undefined) delete process.env.AWB_PRODUCT_MODE;
    else process.env.AWB_PRODUCT_MODE = prevProductMode;
  });

  it('hides Japanese and Korean in product mode', async () => {
    render(<LanguageSection />);
    await openSelect();

    const options = screen.getAllByRole('option').map((option) => option.textContent);
    expect(options).toEqual([
      'settings.language.options.system',
      'settings.language.options.en',
      'settings.language.options.zh-CN',
      'settings.language.options.zh-TW',
    ]);
    expect(options).not.toContain('settings.language.options.ja');
    expect(options).not.toContain('settings.language.options.ko');
  });

  it('falls back to system when a hidden locale is already selected', () => {
    localeState.current = 'ja';
    render(<LanguageSection />);
    expect(setLocale).toHaveBeenCalledWith('system');
  });

  it('still lists Japanese and Korean when product mode is off', async () => {
    process.env.AWB_PRODUCT_MODE = '0';
    render(<LanguageSection />);
    await openSelect();

    const options = screen.getAllByRole('option').map((option) => option.textContent);
    expect(options).toContain('settings.language.options.ja');
    expect(options).toContain('settings.language.options.ko');
  });
});
