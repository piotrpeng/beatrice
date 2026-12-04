// @vitest-environment jsdom
import { Editor, Mark, Node } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import History from '@tiptap/extension-history';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { issueAutolink, type IssueRefResolver } from '../issueAutolink';

const Mention = Node.create({
  name: 'mention',
  group: 'inline',
  inline: true,
  atom: true,
  addAttributes: () => ({ kind: {}, id: {}, label: {} }),
  renderHTML: () => ['span'],
});

let editor: Editor | null = null;
const flush = () => new Promise((r) => setTimeout(r, 0));
const mentions = (e: Editor) => JSON.stringify(e.getJSON()).split('"type":"mention"').length - 1;

function make(resolver: IssueRefResolver) {
  editor = new Editor({
    extensions: [Document, Paragraph, Text, History, Mention, issueAutolink('mention', { current: resolver })],
    content: '<p></p>',
  });
  return editor;
}
afterEach(() => editor?.destroy());

describe('issueAutolink', () => {
  it('turns a finished identifier into a mention', async () => {
    const e = make(async () => ({ id: 'i1', identifier: 'ACM-1' }));
    e.commands.insertContent('ACM-1 ');
    await flush();
    expect(mentions(e)).toBe(1);
  });

  it('a transaction from undo / redo (history meta) that brings the plain identifier back does not link it', async () => {
    const resolve = vi.fn<IssueRefResolver>().mockResolvedValue({ id: 'i1', identifier: 'ACM-1' });
    const e = make(resolve);
    e.view.dispatch(e.state.tr.insertText('ACM-1 ', 1).setMeta('history$', { redo: false }));
    await flush();
    await flush();
    expect(resolve).not.toHaveBeenCalled();
    expect(mentions(e)).toBe(0);
  });

  it('a failed lookup is not remembered: typing the identifier again looks it up again', async () => {
    const resolve = vi.fn<IssueRefResolver>().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ id: 'i1', identifier: 'ACM-1' });
    const e = make(resolve);
    e.commands.insertContent('ACM-1 ');
    await flush();
    expect(mentions(e)).toBe(0);
    e.commands.insertContent('ACM-1 ');
    await flush();
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(mentions(e)).toBe(1);
  });
});

describe('issueAutolink in code', () => {
  it('leaves identifiers inside a code block or inline code alone', async () => {
    const CodeBlock = Node.create({ name: 'codeBlock', group: 'block', content: 'text*', code: true, marks: '',
      parseHTML: () => [{ tag: 'pre' }], renderHTML: () => ['pre', 0] });
    const Code = Mark.create({ name: 'code', code: true, parseHTML: () => [{ tag: 'code' }], renderHTML: () => ['code', 0] });
    const resolve = vi.fn<IssueRefResolver>().mockResolvedValue({ id: 'i1', identifier: 'ACM-1' });
    editor = new Editor({
      extensions: [Document, Paragraph, Text, History, Mention, CodeBlock, Code, issueAutolink('mention', { current: resolve })],
      content: '<pre>git log ACM-1 </pre><p><code>ACM-1 </code></p>',
    });
    const e = editor;
    e.commands.focus('end');
    e.commands.insertContent(' ');
    e.view.dispatch(e.state.tr.setMeta('paste', true).insertText('ACM-1 ', 1));
    await flush();
    await flush();
    expect(resolve).not.toHaveBeenCalled();
    expect(mentions(e)).toBe(0);
  });
});
