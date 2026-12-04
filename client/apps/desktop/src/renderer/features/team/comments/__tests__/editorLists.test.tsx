// @vitest-environment jsdom
import { getSchema } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import HardBreak from '@tiptap/extension-hard-break';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import type { EditorView } from '@tiptap/pm/view';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('../../api', async (orig) => {
  const m = await orig<typeof import('../../api')>();
  return { ...m, teamApi: { ...m.teamApi, get: vi.fn().mockResolvedValue([]) } };
});
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { ComposerBulletList, ComposerListItem, ComposerOrderedList } from '@/components/new-chat/ComposerListNodes';

import { IssueCatalogProvider } from '../../issues/catalog';
import { TeamMarkdown } from '../../issues/mentions';
import { CommentEditor, fragmentToMarkdown, markdownToDoc, TeamMention } from '../CommentEditor';
import { RICH_EXTENSIONS, richToMarkdown } from '../richMarkdown';

const schema = getSchema([Document, Paragraph, Text, HardBreak, TeamMention, ComposerListItem, ComposerBulletList, ComposerOrderedList, ...RICH_EXTENSIONS]);
const richRoundTrip = (md: string) => richToMarkdown(schema.nodeFromJSON(markdownToDoc(md, true)).content);

afterEach(cleanup);

/** 编辑器里或详情页上的块结构：段落、列表项、代码块各记一条（列表项里的 <p> 不另算），再加行内代码 */
function shape(root: Element): string[] {
  const blocks = [...root.querySelectorAll('p, li, pre')]
    .filter((el) => !(el.tagName === 'P' && el.parentElement?.tagName === 'LI'))
    .map((el) => `${el.tagName.toLowerCase()}:${(el.tagName === 'LI' ? (el.firstChild?.textContent ?? '') : el.textContent ?? '').trim()}`);
  const codes = [...root.querySelectorAll('code')].filter((el) => !el.closest('pre')).map((el) => `code:${el.textContent}`);
  return [...blocks, ...codes];
}

/** 像真人一样一个字一个字打（走输入规则），回车走按键处理 */
function type(view: EditorView, keys: string) {
  for (const ch of keys) {
    if (ch === '\n') {
      const ev = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
      if (!view.someProp('handleKeyDown', (f) => f(view, ev))) throw new Error('Enter not handled');
      continue;
    }
    const { from, to } = view.state.selection;
    if (!view.someProp('handleTextInput', (f) => f(view, from, to, ch, () => view.state.tr.insertText(ch, from, to)))) {
      view.dispatch(view.state.tr.insertText(ch, from, to));
    }
  }
}

describe('CommentEditor lists（任务描述）', () => {
  it('reads Markdown blocks and writes them back with a blank line between blocks', () => {
    const md = '目标：\n- 写清楚\n- 带上 [@Eve](mention://employee/e1)\n  - 嵌套\n\n1. 第一步\n2. 用 `npm test`\n\n```sh\nnpm test\n\nnpm run lint\n```\n\n收尾一段';
    const doc = markdownToDoc(md, true);
    expect(doc.content?.map((n) => n.type)).toEqual(['paragraph', 'bulletList', 'orderedList', 'codeBlock', 'paragraph']);
    expect(richRoundTrip(md)).toBe(md);
  });

  it('a paragraph right under a list stays its own paragraph, two paragraphs stay two', () => {
    // 以前写成「- b\n命令」，详情页把「命令」并进了最后一项
    expect(richRoundTrip('- a\n- b\n\n命令\n\n第二段')).toBe('- a\n- b\n\n命令\n\n第二段');
    // 段内软换行变成硬换行：编辑器里是两行，详情页也是两行
    expect(richRoundTrip('第一行\n第二行')).toBe('第一行  \n第二行');
  });

  it('keeps blocks the editor has no node for as text', () => {
    expect(richRoundTrip('# 标题\n\n> 引用')).toBe('# 标题\n\n> 引用');
    expect(richRoundTrip('- [ ] 待办\n- [x] 已办')).toBe('- [ ] 待办\n- [x] 已办');
  });

  it('keeps list rows as plain paragraphs when lists are off (comments)', () => {
    expect(markdownToDoc('- a\n- b').content?.map((n) => n.type)).toEqual(['paragraph', 'paragraph']);
    expect(fragmentToMarkdown(schema.nodeFromJSON(markdownToDoc('- a\n- b')).content)).toBe('- a\n- b');
  });

  it('typed list + blank line + paragraph + code block: saved Markdown renders the same structure as the editor', async () => {
    let md = '';
    const { container } = render(
      <CommentEditor lists initial="" label="desc" onChange={(v) => (md = v)} onTrigger={() => {}} onKeyDown={() => false} />,
    );
    const dom = await waitFor(() => {
      const el = container.querySelector('[aria-label="desc"]') as (HTMLElement & { editor?: { view: EditorView } }) | null;
      if (!el?.editor) throw new Error('editor not ready');
      return el;
    });
    const view = dom.editor!.view;
    act(() => {
      type(view, '要检查：\n- 列表视图\n- 看板拖拽\n');
      // 已经在列表项里再打「- 」：只吞掉标记，不出「• •」
      type(view, '- 表格批量\n\n命令示例：`bun run`\n第二段\n```\ngit fetch\n\n\n收尾');
    });
    // 代码块末尾连按两次回车出来，接着写下一段
    // 编辑器里：代码块是灰底等宽的 <pre>（React 节点视图晚一拍挂上），行内代码是 <code>
    await waitFor(() => expect(dom.querySelector('pre code')?.textContent).toBe('git fetch'));
    expect(md).toBe('要检查：\n- 列表视图\n- 看板拖拽\n- 表格批量\n\n命令示例：`bun run`\n\n第二段\n\n```\ngit fetch\n```\n\n收尾');

    const editorShape = shape(dom);
    const rendered = render(<IssueCatalogProvider spaceId="s1"><TeamMarkdown content={md} /></IssueCatalogProvider>);
    expect(shape(rendered.container)).toEqual(editorShape);
    expect(editorShape).toEqual([
      'p:要检查：',
      'li:列表视图',
      'li:看板拖拽',
      'li:表格批量',
      'p:命令示例：bun run',
      'p:第二段',
      'pre:git fetch',
      'p:收尾',
      'code:bun run',
    ]);
  });

  it('Enter in an empty paragraph adds no blank paragraph, so the editor shows what gets saved', async () => {
    let md = '';
    const { container } = render(
      <CommentEditor lists initial="" label="desc" onChange={(v) => (md = v)} onTrigger={() => {}} onKeyDown={() => false} />,
    );
    const dom = await waitFor(() => {
      const el = container.querySelector('[aria-label="desc"]') as (HTMLElement & { editor?: { view: EditorView } }) | null;
      if (!el?.editor) throw new Error('editor not ready');
      return el;
    });
    act(() => type(dom.editor!.view, '第一段\n\n\n第二段'));
    expect(md).toBe('第一段\n\n第二段');
    expect(shape(dom)).toEqual(['p:第一段', 'p:第二段']);
    expect(dom.className).toContain('text-15');
  });

  it('任务描述里打「## 」「> 」「```」当场变成标题、引用、代码块，存成对应 Markdown', async () => {
    let md = '';
    const { container } = render(
      <CommentEditor lists initial="" label="desc" onChange={(v) => (md = v)} onTrigger={() => {}} onKeyDown={() => false} />,
    );
    const dom = await waitFor(() => {
      const el = container.querySelector('[aria-label="desc"]') as (HTMLElement & { editor?: { view: EditorView } }) | null;
      if (!el?.editor) throw new Error('editor not ready');
      return el;
    });
    act(() => type(dom.editor!.view, '## 小标题\n- 条目\n\n\n> 引一句\n\n```\ngit fetch'));
    expect(dom.querySelector('h2')?.textContent).toBe('小标题');
    expect(dom.querySelectorAll('li')).toHaveLength(1);
    expect(dom.querySelectorAll('blockquote')).toHaveLength(1);
    await waitFor(() => expect(dom.querySelector('pre')?.textContent).toBe('git fetch'));
    expect(md).toContain('## 小标题');
    expect(md).toContain('- 条目');
    expect(md).toContain('> 引一句');
    expect(md).toContain('```\ngit fetch\n```');
  });

  it('评论框里「- 」成列表，回车续项而不交给发送', async () => {
    let md = '';
    const onKeyDown = vi.fn(() => false);
    const { container } = render(
      <CommentEditor lists initial="" label="comment" onChange={(v) => (md = v)} onTrigger={() => {}} onKeyDown={onKeyDown} />,
    );
    const dom = await waitFor(() => {
      const el = container.querySelector('[aria-label="comment"]') as (HTMLElement & { editor?: { view: EditorView } }) | null;
      if (!el?.editor) throw new Error('editor not ready');
      return el;
    });
    act(() => type(dom.editor!.view, '- acc 甲\nacc 乙'));
    expect(dom.querySelectorAll('li')).toHaveLength(2);
    expect(md).toBe('- acc 甲\n- acc 乙');
  });
});
