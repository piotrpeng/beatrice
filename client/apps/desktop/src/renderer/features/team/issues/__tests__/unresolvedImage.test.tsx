// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (k: string, opts?: { name?: string }) => `${k}|${opts?.name ?? ''}` }),
}));

import { renderAttachmentImage } from '../mentions';

afterEach(cleanup);

describe('团队正文里显示不了的图', () => {
  it('本地路径的图给一行说明，不留破图', () => {
    render(<>{renderAttachmentImage('./out/cat.png', 'cat')}</>);
    expect(screen.getByText('image.unresolved|cat')).toBeTruthy();
  });

  it('没有名字时说明里放路径本身', () => {
    render(<>{renderAttachmentImage('out/cat.png', '')}</>);
    expect(screen.getByText('image.unresolved|out/cat.png')).toBeTruthy();
  });

  it('http(s) 图在正文显示，不出路径不可用的说明', () => {
    const url = 'https://example.com/cat.png';
    render(<>{renderAttachmentImage(url, 'cat')}</>);
    expect(screen.getByAltText('cat').getAttribute('src')).toBe(url);
    expect(screen.queryByText('image.unresolved|cat')).toBeNull();
  });
});
