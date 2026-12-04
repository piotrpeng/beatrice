// @vitest-environment jsdom
// 设置搜索框：搜「模型目录」列出 Server 模型目录条目、点它把 tab / 分区交给上层；搜「协同」照常有结果（AWB 会话可开协同）。
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 用真的中文文案：搜索匹配的是译文
vi.mock('react-i18next', async () => {
  const { createInstance } = await import('i18next');
  const locales = import.meta.glob<Record<string, unknown>>('../../../i18n/locales/zh-CN/common.json', { eager: true, import: 'default' });
  const i18n = createInstance();
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: Object.values(locales)[0] } }, fallbackLng: false, interpolation: { escapeValue: false } });
  return {
    useTranslation: () => ({ t: i18n.t.bind(i18n), i18n }),
    initReactI18next: { type: '3rdParty', init: () => {} },
  };
});

import { TAB_IDS } from '@/lib/tabLabels';
import { SettingsSearchBox } from '../SettingsSearchBox';

// AWB 产品模式：模型目录是 Server 的，本机供应商页不出现
const priorProductMode = process.env.AWB_PRODUCT_MODE;
beforeEach(() => {
  process.env.AWB_PRODUCT_MODE = '1';
});
const CONTEXT = { platform: 'win32', region: 'global', mode: 'cloud', membershipKind: 'personal' } as const;

afterEach(() => {
  cleanup();
  if (priorProductMode === undefined) delete process.env.AWB_PRODUCT_MODE;
  else process.env.AWB_PRODUCT_MODE = priorProductMode;
});

function typeQuery(text: string) {
  const box = screen.getByRole('combobox');
  fireEvent.change(box, { target: { value: text } });
  return box;
}

describe('settings search box', () => {
  it('搜「模型目录」列出 Server 模型目录，点它交给上层 providers 页的 awbCatalog 分区', () => {
    const onSelect = vi.fn();
    render(<SettingsSearchBox visibleTabIds={TAB_IDS} searchContext={CONTEXT} onSelect={onSelect} />);
    typeQuery('模型目录');
    const list = screen.getByRole('listbox');
    const hit = within(list).getAllByRole('option').find((o) => o.id === 'settings-search-result-providers.awbCatalog');
    expect(hit).toBeTruthy();
    fireEvent.click(hit!);
    expect(onSelect).toHaveBeenCalledWith({ tab: 'providers', sectionId: 'providers.awbCatalog' });
    // 点完清空搜索，结果列表收起
    expect((screen.getByRole('combobox') as HTMLInputElement).value).toBe('');
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('搜「协同」有结果，不显示无结果提示', () => {
    render(<SettingsSearchBox visibleTabIds={TAB_IDS} searchContext={CONTEXT} onSelect={vi.fn()} />);
    typeQuery('协同');
    const list = screen.getByRole('listbox');
    expect(within(list).getAllByRole('option').some((o) => o.id === 'settings-search-result-general.collaboration')).toBe(true);
    expect(within(list).queryByText('settings.search.noResults')).toBeNull();
  });
});
