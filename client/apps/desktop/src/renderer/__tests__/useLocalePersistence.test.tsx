// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const { changeLanguage, notifyError } = vi.hoisted(() => ({
  changeLanguage: vi.fn(),
  notifyError: vi.fn(),
}));

vi.mock('@/i18n', () => ({
  i18n: { changeLanguage, t: (key: string) => key },
  DEFAULT_LOCALE: 'en',
  SUPPORTED_LOCALES: ['en', 'zh-CN'],
}));
vi.mock('@/lib/toast', () => ({ toast: { error: notifyError } }));

import { LocaleProvider, useLocale } from '@/hooks/useLocale';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  localStorage.clear();
});

function LocalePicker() {
  const { locale, setLocale } = useLocale();
  return <button onClick={() => setLocale('zh-CN')}>{locale}</button>;
}

it('keeps the saved locale and notifies the user when persistence fails', () => {
  localStorage.setItem('language', 'en');
  render(<LocaleProvider><LocalePicker /></LocaleProvider>);
  vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
    throw new Error('storage unavailable');
  });
  fireEvent.click(screen.getByRole('button', { name: 'en' }));
  expect(screen.getByRole('button', { name: 'en' })).toBeDefined();
  expect(localStorage.getItem('language')).toBe('en');
  expect(changeLanguage).not.toHaveBeenCalledWith('zh-CN');
  expect(notifyError).toHaveBeenCalledWith('settings.language.saveFailed');
});
