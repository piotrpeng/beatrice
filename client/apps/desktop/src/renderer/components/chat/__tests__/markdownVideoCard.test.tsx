// @vitest-environment jsdom
// 回复里 Markdown 图片语法引用的视频（对应桌面 D-78）：出播放卡片，不当图片渲染；点开进应用内大屏播放。
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'media-test' } }) }));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('../ChatSessionFileContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../ChatSessionFileContext')>()),
  useChatSessionFile: () => ({ sessionId: null, workingDir: '/workspace', origin: { kind: 'local' } }),
}));

import { MarkdownRenderer } from '../MarkdownRenderer';

afterEach(cleanup);

describe('markdown video reference in a reply', () => {
  it('出播放卡片（按 alt 命名），不渲染成图片；点开进应用内大屏并可播放', async () => {
    const { container } = render(<MarkdownRenderer workingDir="/workspace" content="![acc-clip](clip.mp4)" />);
    const card = screen.getByRole('button', { name: 'acc-clip' });
    expect(container.querySelector('img[alt="acc-clip"]')).toBeNull();
    expect(container.querySelector('video')?.getAttribute('src')).toBe('xdt-file://local/?path=%2Fworkspace%2Fclip.mp4');
    // 封面不挂 controls，点击才开大屏
    expect(container.querySelector('video')?.hasAttribute('controls')).toBe(false);

    fireEvent.click(card);
    await waitFor(() => expect(document.querySelector('video[autoplay][loop]')).toBeTruthy());
    const big = document.querySelector('video[autoplay][loop]') as HTMLVideoElement;
    expect(big.getAttribute('src')).toBe('xdt-file://local/?path=%2Fworkspace%2Fclip.mp4');
    expect(big.hasAttribute('controls')).toBe(true);

    fireEvent.keyDown(big, { key: 'Escape' });
    await waitFor(() => expect(document.querySelector('video[autoplay][loop]')).toBeNull());
  });
});
