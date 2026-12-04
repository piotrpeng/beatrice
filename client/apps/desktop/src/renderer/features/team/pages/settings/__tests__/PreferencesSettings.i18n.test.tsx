// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '@/i18n';
import i18n from '@/i18n';
import { PreferencesSettings } from '../PreferencesSettings';

vi.mock('@/components/settings/QuotaRetrySection', () => ({ QuotaRetrySection: () => null }));
vi.mock('../../../nav', async (orig) => ({ ...(await orig<typeof import('../../../nav')>()), useTeamSpaceId: () => 's1' }));

beforeEach(async () => {
  await i18n.changeLanguage('zh-CN');
});

afterEach(async () => {
  cleanup();
  await i18n.changeLanguage('en');
});

describe('PreferencesSettings run section i18n', () => {
  it('shows the team namespace copy for the run section instead of raw keys', () => {
    render(<PreferencesSettings />);

    expect(screen.getByText('运行')).toBeTruthy();
    expect(screen.queryByText('settings.run.title')).toBeNull();
  });
});
