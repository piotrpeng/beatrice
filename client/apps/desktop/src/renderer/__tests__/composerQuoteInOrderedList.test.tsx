// @vitest-environment jsdom
// 「添加到当前任务」把选中文本追加进输入框：光标在编号列表项里时，引用留在列表项里，不另起一段（对应桌面 D-1923）。
import { Editor } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import HardBreak from '@tiptap/extension-hard-break';
import { afterEach, describe, expect, it } from 'vitest';

import { ComposerBulletList, ComposerListItem, ComposerOrderedList } from '@/components/new-chat/ComposerListNodes';
import { ComposerQuoteNode } from '@/components/new-chat/ComposerQuoteNode';
import { appendQuoteToComposerDocument } from '@/lib/composerQuoteDocument';

const editors: Editor[] = [];
afterEach(() => {
  for (const e of editors.splice(0)) e.destroy();
});

function makeEditor(content: Record<string, unknown>): Editor {
  const editor = new Editor({
    element: document.createElement('div'),
    extensions: [Document, Paragraph, Text, HardBreak, ComposerListItem, ComposerBulletList, ComposerOrderedList, ComposerQuoteNode],
    content,
  });
  editors.push(editor);
  return editor;
}

describe('appending a selected-text quote into a numbered list', () => {
  it('引用接在编号列表项的段落里：DOM 里 ol 下面没有顶层段落带引用', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [{ type: 'orderedList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'acc-list-item' }] }] }] }],
    });
    const next = appendQuoteToComposerDocument(editor.getJSON(), { text: 'acc-quoted' });
    editor.commands.setContent(next);

    // 用编辑器的 HTML 输出看结构（引用的 node view 要挂 React 才会进 DOM，这里不挂）
    const root = new DOMParser().parseFromString(editor.getHTML(), 'text/html').body;
    expect(root.querySelectorAll(':scope > ol').length).toBe(1);
    expect(root.querySelectorAll(':scope > ol [data-composer-quote]').length).toBe(1);
    const topLevelQuoteParagraphs = Array.from(root.children).filter((child) => child.matches('p') && child.querySelector('[data-composer-quote]'));
    expect(topLevelQuoteParagraphs).toHaveLength(0);
    expect(root.querySelector(':scope > ol > li')?.textContent).toContain('acc-list-item');
  });
});
