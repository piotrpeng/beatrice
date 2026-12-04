// @vitest-environment jsdom
import { getSchema } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import HardBreak from '@tiptap/extension-hard-break';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { ComposerBulletList, ComposerListItem, ComposerOrderedList } from '@/components/new-chat/ComposerListNodes';

import { markdownToDoc, TeamMention } from '../CommentEditor';
import { RICH_EXTENSIONS, richToMarkdown } from '../richMarkdown';

const schema = getSchema([Document, Paragraph, Text, HardBreak, TeamMention, ComposerListItem, ComposerBulletList, ComposerOrderedList, ...RICH_EXTENSIONS]);
const rt = (md: string) => richToMarkdown(schema.nodeFromJSON(markdownToDoc(md, true)).content);
const types = (md: string) => markdownToDoc(md, true).content?.map((n) => n.type);

describe('所见即所得 Markdown 往返', () => {
  it.each([
    '# 一级\n\n## 二级\n\n### 三级',
    '**加粗** *斜体* ~~删除~~ `代码`',
    '[链接](https://example.com/a?b=1&c=2)',
    '<https://example.com>'.replace(/[<>]/g, ''),
    '> 引用一行\n>\n> 引用第二段',
    '- [ ] 待办\n- [x] 已办',
    '1. 一\n2. 二',
    '---',
    '```ts\nconst a = 1;\n```',
    '![截图](attachment://abc123)',
    '[spec.pdf](attachment://f_1-2)',
    '段落里有 [@Eve](mention://employee/e1) 和 ![x](https://a.b/c.png)',
    '| a | b |\n| :--- | ---: |\n| 1 | 2 |',
  ])('往返不变：%s', (md) => {
    expect(rt(md)).toBe(md);
  });

  it('块类型', () => {
    expect(types('# a\n\n> b\n\n- [ ] c\n\n---\n\n| a |\n| --- |\n| 1 |\n\n[f](attachment://x)')).toEqual([
      'heading',
      'blockquote',
      'bulletList',
      'horizontalRule',
      'table',
      'fileCard',
    ]);
    // 句子里的附件链接是普通链接，不是卡片
    expect(types('见 [f](attachment://x) 这个')).toEqual(['paragraph']);
  });

  it('任务项带 checked', () => {
    const list = markdownToDoc('- [ ] a\n- [x] b\n- c', true).content![0];
    expect(list.content?.map((li) => li.attrs?.checked ?? null)).toEqual([false, true, null]);
  });

  it('不认识的块原样写回', () => {
    const md = '<div align="center">\n  x\n</div>\n\n[ref]: https://example.com';
    expect(rt(md)).toBe(md);
  });

  it('shows a stored HTML image in the editor while preserving its original markup', () => {
    const raw = '<img width="80" height="40" alt="note" src="https://example.test/photo?x=1&amp;y=2">';
    const doc = markdownToDoc(raw, true);
    expect(doc.content?.[0].content?.[0]).toMatchObject({
      type: 'image',
      attrs: { src: 'https://example.test/photo?x=1&y=2', alt: 'note', sourceHtml: raw, imageWidth: 80, imageHeight: 40 },
    });
    expect(rt(raw)).toBe(raw);
  });

  it('特殊字符转义后再读回不变形', () => {
    for (const text of ['1 * 2 * 3', 'a_b_c', '#不是标题', '[不是链接]', '前 <b> 后', '~~', '\\反斜杠']) {
      const doc = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] };
      const md = richToMarkdown(schema.nodeFromJSON(doc).content);
      const back = schema.nodeFromJSON(markdownToDoc(md, true));
      expect(back.textContent).toBe(text);
    }
  });

  it('加粗的边缘空白移到标记外面', () => {
    const doc = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: ' 粗 ', marks: [{ type: 'bold' }] }] }] };
    expect(richToMarkdown(schema.nodeFromJSON(doc).content)).toBe(' **粗** ');
  });
});
