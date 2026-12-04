import { describe, expect, it } from 'vitest';

import {
  buildChibiToastContentScript,
  buildSessionChibiToastHtml,
  parseChibiToastPalette,
  type ChibiToastContent,
} from '../sessionChibiToastHtml';

const SAFE_IMAGE = `data:image/webp;base64,${Buffer.from('chibi').toString('base64')}`;

const PALETTE = {
  surface: '#ffffff',
  border: '#d7d7d4',
  shadow: '0 4px 12px rgb(0 0 0 / 0.08)',
  text: '#262626',
  'text-secondary': '#737373',
  'text-tertiary': '#a3a3a3',
  chip: '#e5e5e5',
};

function content(over: Partial<ChibiToastContent> = {}): ChibiToastContent {
  return {
    source: { label: '演示空间', icon: { kind: 'text', text: '演' } },
    title: 'A <remote> task',
    body: '已完成 ✓',
    more: '',
    imageSrc: SAFE_IMAGE,
    palette: PALETTE,
    ...over,
  };
}

const payloadOf = (script: string) => JSON.parse(script.slice('window.__setToast('.length, -2));

describe('sessionChibiToastHtml', () => {
  it('builds a content-free shell: card rows, theme variables with Default Light / Dark fallbacks, click signal', () => {
    const html = buildSessionChibiToastHtml();
    for (const id of ['source-icon', 'source', 'more', 'title', 'body', 'chibi', 'chime']) expect(html).toContain(`id="${id}"`);
    expect(html).toContain('background:var(--surface)');
    expect(html).toContain('--surface:#ffffff');
    expect(html).toContain('@media (prefers-color-scheme:dark){:root{--surface:#2c2c2a');
    expect(html).toContain("document.title='cindy-chibi-activate'");
    expect(html).toContain('background:transparent');
    // 文字只经 textContent 填，不拼 HTML
    expect(html).not.toMatch(/\.innerHTML=c\./);
  });

  it('passes text as data (no HTML), clips long text and keeps the palette', () => {
    const script = buildChibiToastContentScript(content({ title: 'x'.repeat(400) }));
    expect(script.startsWith('window.__setToast(')).toBe(true);
    const payload = payloadOf(buildChibiToastContentScript(content()));
    expect(payload.title).toBe('A <remote> task');
    expect(payload.source).toEqual({ label: '演示空间', icon: { kind: 'text', text: '演' } });
    expect(payload.palette).toEqual(PALETTE);
    expect(payloadOf(script).title).toHaveLength(160);
  });

  it('only plays data-uri chimes and only shows data-uri images', () => {
    const soundSrc = `data:audio/mpeg;base64,${Buffer.from('mp3').toString('base64')}`;
    expect(payloadOf(buildChibiToastContentScript(content({ soundSrc }))).soundSrc).toBe(soundSrc);
    expect(payloadOf(buildChibiToastContentScript(content({ soundSrc: 'https://x/a.mp3' }))).soundSrc).toBeNull();
    expect(() => buildChibiToastContentScript(content({ imageSrc: 'https://example.invalid/chibi.png' }))).toThrow(
      'Invalid session chibi image src',
    );
    // 空间头像是远程图（toast 窗口拿不到登录态）→ 退成空间名首字
    const remote = payloadOf(
      buildChibiToastContentScript(content({ source: { label: '演示空间', icon: { kind: 'image', src: 'https://x/a.png' } } })),
    );
    expect(remote.source.icon).toEqual({ kind: 'text', text: '演' });
  });

  it('accepts only plain color values for the palette', () => {
    expect(parseChibiToastPalette(PALETTE)).toEqual(PALETTE);
    expect(parseChibiToastPalette({ ...PALETTE, surface: 'red; } body { display:none' })).toBeNull();
    expect(parseChibiToastPalette({ ...PALETTE, surface: 'url(https://x/a.png)' })).toBeNull();
    expect(parseChibiToastPalette({ ...PALETTE, chip: undefined })).toBeNull();
    expect(parseChibiToastPalette({ ...PALETTE, surface: 'color-mix(in srgb, #fff 50%, transparent)' })?.surface).toBe(
      'color-mix(in srgb, #fff 50%, transparent)',
    );
  });
});
