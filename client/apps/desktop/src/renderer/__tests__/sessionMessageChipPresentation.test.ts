// @vitest-environment jsdom
// Modified by the Kwork project.

import Document from '@tiptap/extension-document';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import { EditorContent, useEditor } from '@tiptap/react';
import { cleanup, render, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';

import { MentionChipNode } from '@/components/new-chat/MentionChipNode';

afterEach(() => {
  cleanup();
});

// 芯片是 React NodeView(ReactNodeViewRenderer),必须挂在 EditorContent 下才会渲染进 DOM,
// 与 composerChipPresentation.test.tsx 同一套挂载方式。
function SessionChipHarness({ href, label }: { href: string; label: string }) {
  const editor = useEditor({
    extensions: [Document, Paragraph, Text, MentionChipNode],
    content: {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            {
              type: 'mentionChip',
              attrs: {
                kind: 'session',
                label,
                path: href,
                titled: true,
              },
            },
          ],
        },
      ],
    },
  });
  return createElement(EditorContent, { editor });
}

function iconPaths(chip: HTMLElement): Array<string | null> {
  return Array.from(chip.querySelectorAll('path'), (path) => path.getAttribute('d'));
}

async function renderSessionChip(href: string, label = 'Fix white screen'): Promise<HTMLElement> {
  const { container } = render(createElement(SessionChipHarness, { href, label }));
  return waitFor(() => {
    const chip = container.querySelector<HTMLElement>('[data-mention-chip]');
    if (!chip) throw new Error('Session chip was not rendered');
    return chip;
  });
}

describe('composer session-link chip presentation', () => {
  it('keeps a whole-conversation link as the conversation title', async () => {
    const chip = await renderSessionChip('cindy://session/session-1');

    expect(chip.textContent).toBe('Fix white screen');
    // CornerDownRight 图标:箭头在 lucide 新版里是 polyline。
    expect(chip.querySelector('polyline')?.getAttribute('points')).toBe('15 10 20 15 15 20');
  });

  it('shows the message excerpt directly and keeps the full text on hover', async () => {
    const chip = await renderSessionChip(
      'cindy://session/session-1?message=client-1',
      'First line\n\nsecond line',
    );

    // 无名字的 message 芯片:展示摘要(空白折叠),完整原文挂在 pill 的 aria-label 上。
    const pill = chip.querySelector<HTMLElement>('[data-inline-reference-chip]');
    if (!pill) throw new Error('Session chip pill was not rendered');

    expect(chip.textContent).toBe('First line second line');
    expect(chip.getAttribute('title')).toBeNull();
    expect(pill.getAttribute('aria-label')).toBe('First line\n\nsecond line');
    expect(pill.className).toContain('rounded-full');
    expect(pill.className).toContain('text-12');
    // 描边随 chip 底色走 surface-chip token,不再单独指定边框色。
    expect(pill.className).toMatch(/(^| )border( |$)/);
    expect(pill.className).toContain('bg-[var(--surface-chip)]');
    expect(iconPaths(chip)).toContain(
      'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z',
    );
  });
});
