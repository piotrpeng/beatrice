// @vitest-environment jsdom
import { getSchema } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import HardBreak from '@tiptap/extension-hard-break';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import type { EditorView } from '@tiptap/pm/view';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mountHtml, unmountHtml } = vi.hoisted(() => ({ mountHtml: vi.fn(), unmountHtml: vi.fn() }));

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { mountHtml, unmountHtml } }));
vi.mock('@/components/chat/MarkdownMermaidBlock', () => ({
  MarkdownMermaidBlock: ({ raw }: { raw: string }) => <div data-testid="mermaid">{raw}</div>,
}));

import { ComposerBulletList, ComposerListItem, ComposerOrderedList } from '@/components/new-chat/ComposerListNodes';

import { CommentEditor, markdownToDoc, TeamMention } from '../CommentEditor';
import { fenceLanguage, highlightSpans } from '../richCode';
import { RICH_EXTENSIONS, richToMarkdown } from '../richMarkdown';

const schema = getSchema([Document, Paragraph, Text, HardBreak, TeamMention, ComposerListItem, ComposerBulletList, ComposerOrderedList, ...RICH_EXTENSIONS]);
const rt = (md: string) => richToMarkdown(schema.nodeFromJSON(markdownToDoc(md, true)).content);
const types = (md: string) => markdownToDoc(md, true).content?.map((n) => n.type);

beforeEach(() => {
  Range.prototype.getClientRects ??= () => document.createElement('span').getClientRects();
  Range.prototype.getBoundingClientRect ??= () => document.createElement('span').getBoundingClientRect();
  mountHtml.mockReset();
  unmountHtml.mockReset();
  mountHtml.mockResolvedValue('cindy-mcp-app://00000000-0000-0000-0000-000000000000-view/resource');
  unmountHtml.mockResolvedValue(true);
});
afterEach(cleanup);

type Dom = HTMLElement & { editor: { view: EditorView; getJSON: () => { content?: { type: string }[] } } };

async function mount(initial = '') {
  let md = initial;
  const { container } = render(<CommentEditor lists initial={initial} label="desc" onChange={(v) => (md = v)} onTrigger={() => {}} onKeyDown={() => false} />);
  const dom = await waitFor(() => {
    const el = container.querySelector('[aria-label="desc"]') as Dom | null;
    if (!el?.editor) throw new Error('editor not ready');
    return el;
  });
  return { dom, md: () => md };
}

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

describe('highlightSpans', () => {
  it('returns offsets into the code text, entities counted as one character', () => {
    const code = 'const a = "x" < 1;';
    const spans = highlightSpans(code, 'js');
    expect(spans.length).toBeGreaterThan(0);
    const byClass = (cls: string) => spans.filter((s) => s[2].includes(cls)).map(([f, t]) => code.slice(f, t));
    expect(byClass('hljs-keyword')).toContain('const');
    expect(byClass('hljs-string')).toContain('"x"');
    expect(byClass('hljs-number')).toContain('1');
  });

  it('is empty for unknown languages, empty code, and oversized code', () => {
    expect(highlightSpans('x', 'nope-lang')).toEqual([]);
    expect(highlightSpans('x', null)).toEqual([]);
    expect(highlightSpans('', 'js')).toEqual([]);
    expect(highlightSpans('a'.repeat(20_001), 'js')).toEqual([]);
  });

  it('takes the first word of the fence info as the language', () => {
    expect(fenceLanguage('HTML title="x"')).toBe('html');
    expect(fenceLanguage(null)).toBe('');
  });
});

describe('公式的 Markdown 往返', () => {
  it.each(['$x^2$', '勾股：$a^2+b^2=c^2$，对吧', '$$\nE = mc^2\n$$', '$$x+y$$', '$$\n\\frac{a}{b}\n$$\n\n后一段'])('往返不变：%s', (md) => {
    expect(rt(md)).toBe(md);
  });

  it('reads $..$ as inline math and $$ as a block, but leaves currency alone', () => {
    expect(types('$$\nx\n$$')).toEqual(['blockMath']);
    expect(markdownToDoc('a $x$ b', true).content?.[0].content?.map((n) => n.type)).toEqual(['text', 'inlineMath', 'text']);
    expect(markdownToDoc('$5 和 $10', true).content?.[0].content?.map((n) => n.type)).toEqual(['text']);
    expect(rt('$5 和 $10')).toBe('$5 和 $10');
  });

  it('keeps code fences containing $$ as code', () => {
    expect(types('```\n$$\nx\n$$\n```')).toEqual(['codeBlock']);
    expect(rt('```\n$$\nx\n$$\n```')).toBe('```\n$$\nx\n$$\n```');
  });
});

describe('编辑器里的公式', () => {
  it('typing $x^2$ turns into an inline formula, saved back as $..$', async () => {
    const { dom, md } = await mount();
    act(() => type(dom.editor.view, '勾股 $x^2$'));
    await waitFor(() => expect(dom.querySelector('[data-math="inline"] .katex')).toBeTruthy());
    expect(md()).toBe('勾股 $x^2$');
  });

  it('click opens the source; Enter commits the change; emptying deletes it', async () => {
    const { dom, md } = await mount('$a$');
    const view = await waitFor(() => {
      const el = dom.querySelector('[data-math="inline"] [role="button"]') as HTMLElement | null;
      if (!el) throw new Error('math not mounted');
      return el;
    });
    fireEvent.click(view);
    const input = dom.querySelector('[data-math="inline"] input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'b+c' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(md()).toBe('$b+c$'));

    fireEvent.click(dom.querySelector('[data-math="inline"] [role="button"]')!);
    const again = dom.querySelector('[data-math="inline"] input') as HTMLInputElement;
    fireEvent.change(again, { target: { value: '  ' } });
    fireEvent.keyDown(again, { key: 'Enter' });
    await waitFor(() => expect(dom.querySelector('[data-math]')).toBeNull());
  });

  it('$$ + Enter makes a block formula; Ctrl+Enter commits the source', async () => {
    const { dom, md } = await mount();
    act(() => type(dom.editor.view, '$$\n'));
    const area = await waitFor(() => {
      const el = dom.querySelector('[data-math="block"] textarea') as HTMLTextAreaElement | null;
      if (!el) throw new Error('block math not editing');
      return el;
    });
    fireEvent.change(area, { target: { value: '\\frac{a}{b}' } });
    fireEvent.keyDown(area, { key: 'Enter', ctrlKey: true });
    await waitFor(() => expect(dom.querySelector('[data-math="block"] .katex-display')).toBeTruthy());
    expect(md()).toBe('$$\n\\frac{a}{b}\n$$');
  });
});

describe('编辑器里的代码块', () => {
  it('filters language suggestions and applies a keyboard selection', async () => {
    const { md } = await mount('```js\nconst a = 1;\n```');
    const input = await screen.findByRole('combobox', { name: 'codeBlock.language' });
    act(() => input.focus());
    fireEvent.change(input, { target: { value: 'type' } });
    expect(await screen.findByRole('option', { name: 'typescript' })).toBeTruthy();
    expect(screen.queryByRole('option', { name: 'python' })).toBeNull();
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(screen.getByRole('option', { name: 'typescript', selected: true })).toBeTruthy();
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(md()).toBe('```typescript\nconst a = 1;\n```'));
  });

  it('keeps the fence caption when editing its language', async () => {
    const { dom, md } = await mount('```js title="Request flow"\nconst a = 1;\n```');
    const input = await waitFor(() => {
      const el = dom.querySelector('input[aria-label="codeBlock.language"]') as HTMLInputElement | null;
      if (!el) throw new Error('header not mounted');
      return el;
    });
    expect(input.value).toBe('js');
    fireEvent.change(input, { target: { value: 'typescript' } });
    fireEvent.blur(input);
    await waitFor(() => expect(md()).toBe('```typescript title="Request flow"\nconst a = 1;\n```'));
  });

  it('shows the language, highlights it, and edits it from the header', async () => {
    const { dom, md } = await mount('```js\nconst a = 1;\n```');
    const input = await waitFor(() => {
      const el = dom.querySelector('input[aria-label="codeBlock.language"]') as HTMLInputElement | null;
      if (!el) throw new Error('header not mounted');
      return el;
    });
    expect(input.value).toBe('js');
    expect(dom.querySelector('pre code .hljs-keyword')?.textContent).toBe('const');

    fireEvent.change(input, { target: { value: 'python' } });
    fireEvent.blur(input);
    await waitFor(() => expect(md()).toBe('```python\nconst a = 1;\n```'));

    const next = dom.querySelector('input[aria-label="codeBlock.language"]') as HTMLInputElement;
    next.value = '';
    fireEvent.blur(next);
    await waitFor(() => expect(md()).toBe('```\nconst a = 1;\n```'));
  });

  it('only recomputes highlighting for the block that changed', async () => {
    const { dom } = await mount('```js\nlet a = 1;\n```\n\n```js\nlet b = 2;\n```');
    await waitFor(() => expect(dom.querySelectorAll('pre code .hljs-keyword').length).toBe(2));
    const second = dom.querySelectorAll('pre code .hljs-keyword')[1];
    const view = dom.editor.view;
    // 在第一个块末尾打字；第二个块的高亮 DOM 不重建
    let pos = 0;
    view.state.doc.descendants((n, p) => {
      if (n.type.name === 'codeBlock' && !pos) pos = p + n.nodeSize - 1;
    });
    act(() => view.dispatch(view.state.tr.insertText('0', pos)));
    await waitFor(() => expect(dom.textContent).toContain('let a = 1;0'));
    expect(dom.querySelectorAll('pre code .hljs-keyword')[1]).toBe(second);
  });

  it('mermaid: preview above the source, toggle hides it', async () => {
    const { dom } = await mount('```mermaid\ngraph TD; A-->B\n```');
    const preview = await waitFor(() => {
      const el = dom.querySelector('[data-code-preview="mermaid"]');
      if (!el) throw new Error('no preview');
      return el;
    });
    expect(preview.textContent).toContain('graph TD; A-->B');
    expect(dom.querySelector('pre code')?.textContent).toBe('graph TD; A-->B');
    fireEvent.click(dom.querySelector('button[aria-pressed="true"]')!);
    expect(dom.querySelector('[data-code-preview]')).toBeNull();
  });

  it('html: preview runs in the sandboxed cindy-mcp-app frame, source stays in the doc, toggle shows it', async () => {
    const { dom, md } = await mount('```html\n<p id="x">hi</p>\n```');
    const frame = await waitFor(() => {
      const f = dom.querySelector('[data-code-preview="html"] iframe');
      if (!f) throw new Error('no frame');
      return f as HTMLIFrameElement;
    });
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame.getAttribute('src')).toMatch(/^cindy-mcp-app:\/\//);
    expect(mountHtml).toHaveBeenCalledWith(expect.stringContaining('<p id="x">hi</p>'));
    expect(dom.querySelector('pre')?.className).toContain('sr-only');
    expect(md()).toBe('```html\n<p id="x">hi</p>\n```');

    fireEvent.click(dom.querySelector('button[aria-pressed="true"]')!);
    expect(dom.querySelector('[data-code-preview]')).toBeNull();
    expect(dom.querySelector('pre')?.className).not.toContain('sr-only');
  });
});

describe('编辑器里的代码块与公式（桌面用例搬入）', () => {
  // 找到第一个含 needle 的文字节点，返回 needle 起点的文档位置
  const at = (view: EditorView, needle: string) => {
    let found = -1;
    view.state.doc.descendants((n, p) => {
      if (found < 0 && n.isText && n.text?.includes(needle)) found = p + n.text.indexOf(needle);
    });
    return found;
  };

  it('mermaid 源码里把「结束」改成「完成」：停笔后预览跟着变，存下来的源码同步', async () => {
    const { dom, md } = await mount('```mermaid\ngraph TD\n  A[开始] --> B[结束]\n```');
    const view = dom.editor!.view;
    await waitFor(() => expect(dom.querySelector('[data-code-preview="mermaid"]')?.textContent).toContain('结束'));
    const from = at(view, '结束');
    act(() => view.dispatch(view.state.tr.insertText('完成', from, from + 2)));
    await waitFor(() => expect(dom.querySelector('[data-code-preview="mermaid"]')?.textContent).toContain('B[完成]'));
    expect(md()).toContain('B[完成]');
  });

  it('描述里的「价格 $5 和 $10」仍是普通文字，接着打字，这段原样保留', async () => {
    const { dom, md } = await mount('价格 $5 和 $10');
    const view = dom.editor!.view;
    expect(dom.querySelector('[data-math]')).toBeNull();
    expect(dom.textContent).toContain('价格 $5 和 $10');
    act(() => view.dispatch(view.state.tr.insertText('。', view.state.doc.content.size - 1)));
    await waitFor(() => expect(md()).toBe('价格 $5 和 $10。'));
    expect(dom.querySelector('[data-math]')).toBeNull();
  });

  it('js 代码块：const 是关键字配色、数字和字符串各自配色；末尾新打的 let 当场上色；语言清空后没有任何配色', async () => {
    const { dom } = await mount('```js\nconst a = 1;\n```');
    await waitFor(() => expect(dom.querySelector('pre code .hljs-keyword')?.textContent).toBe('const'));
    expect(dom.querySelector('pre code .hljs-number')).toBeTruthy();

    const end = at(dom.editor!.view, 'const a = 1;') + 'const a = 1;'.length;
    act(() => dom.editor!.view.dispatch(dom.editor!.view.state.tr.insertText('\nlet b = "x";', end)));
    await waitFor(() => expect([...dom.querySelectorAll('pre code .hljs-keyword')].map((e) => e.textContent)).toEqual(['const', 'let']));
    expect(dom.querySelector('pre code .hljs-string')).toBeTruthy();

    const input = dom.querySelector('input[aria-label="codeBlock.language"]') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.blur(input);
    await waitFor(() => expect(dom.querySelectorAll('pre code [class*="hljs-"]').length).toBe(0));
  });

  it('描述里已有 $a$：点公式、清空源码回车 → 公式整个消失，存下来的内容不再含 $', async () => {
    const { dom, md } = await mount('前 $a$ 后');
    const view = await waitFor(() => {
      const el = dom.querySelector('[data-math="inline"] [role="button"]') as HTMLElement | null;
      if (!el) throw new Error('math not mounted');
      return el;
    });
    fireEvent.click(view);
    const input = dom.querySelector('[data-math="inline"] input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(dom.querySelector('[data-math]')).toBeNull());
    expect(md()).not.toContain('$');
  });

  it('描述里已有 $a$：点公式改成 b+c 回车更新；再点改成 zzz 按 Esc 放弃，内容不变', async () => {
    const { dom, md } = await mount('行内 $a$ 公式');
    await waitFor(() => expect(dom.querySelector('[data-math="inline"] [role="button"]')).toBeTruthy());
    fireEvent.click(dom.querySelector('[data-math="inline"] [role="button"]')!);
    const first = dom.querySelector('[data-math="inline"] input') as HTMLInputElement;
    expect(first.value).toBe('a');
    fireEvent.change(first, { target: { value: 'b+c' } });
    fireEvent.keyDown(first, { key: 'Enter' });
    await waitFor(() => expect(md()).toBe('行内 $b+c$ 公式'));

    await waitFor(() => expect(dom.querySelector('[data-math="inline"] [role="button"]')).toBeTruthy());
    fireEvent.click(dom.querySelector('[data-math="inline"] [role="button"]')!);
    const again = dom.querySelector('[data-math="inline"] input') as HTMLInputElement;
    fireEvent.change(again, { target: { value: 'zzz' } });
    fireEvent.keyDown(again, { key: 'Escape' });
    await waitFor(() => expect(dom.querySelector('[data-math="inline"] .katex')).toBeTruthy());
    expect(md()).toBe('行内 $b+c$ 公式');
  });
});
