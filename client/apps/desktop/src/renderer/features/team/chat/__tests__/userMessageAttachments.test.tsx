// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }), initReactI18next: { type: '3rdParty', init: () => {} } }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useOptionalConfirmDialog: () => ({ confirm: async () => true }), useConfirmDialog: () => ({ confirm: async () => true }) }));

import { ConversationMessageBackendProvider } from '@/components/chat/ConversationMessageBackend';
import { UserMessage } from '@/components/chat/UserMessage';
import { Tooltip } from '@/components/ui/tooltip';
import { toPreview } from '../model';

afterEach(cleanup);

describe('聊天工具发来的用户消息里的附件', () => {
  it('图片、文件就地显示，提及照旧；只在接了这个钩子的 Team 对话里生效', () => {
    window.electronAPI = { platform: 'win32', onSelectionContextMenuAddToChat: vi.fn(() => () => {}) } as never;
    const backend = {
      shareScope: 'team:s:c', actions: () => ({}), quote: () => {},
      transformMarkdown: (content: string) => content.replace('](attachment://', '](https://att/'),
      renderLink: (href: string, children: React.ReactNode) => <a data-href={href}>{children}</a>,
      renderImage: (src: string) => <img data-src={src} alt="" />,
    };
    const content = '张三：![](attachment://tblob_1)\n看看这个 [报告.pdf](attachment://tblob_2) [@Eve](mention://employee/e1)';
    const { container } = render(
      <MemoryRouter><Tooltip.Provider><ConversationMessageBackendProvider value={backend}>
        <UserMessage workingDir="" content={content} sessionId="c" messageClientId="m" isLastUserMessage allowPrivilegedLinks={false} />
      </ConversationMessageBackendProvider></Tooltip.Provider></MemoryRouter>,
    );
    expect(container.querySelector('img[data-src="https://att/tblob_1"]')).not.toBeNull();
    expect(container.querySelector('a[data-href="https://att/tblob_2"]')?.textContent).toBe('报告.pdf');
    expect(container.querySelector('a[data-href="mention://employee/e1"]')?.textContent).toBe('@Eve');
    expect(screen.getByText(/看看这个/)).toBeTruthy();
    expect(container.textContent).not.toContain('attachment://');
  });

  it('对话列表的预览不露出图片的写法', () => {
    expect(toPreview('张三：![](attachment://tblob_1) 看看 [a.pdf](attachment://tblob_2)')).toBe('张三： 看看 a.pdf');
  });
});
