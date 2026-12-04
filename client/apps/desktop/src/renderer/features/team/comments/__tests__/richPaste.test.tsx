// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn() } }));

import { CommentEditor, type CommentEditorHandle } from '../CommentEditor';
import { classifyPaste, LARGE_PASTE_TEXT_THRESHOLD } from '../richPaste';

afterEach(cleanup);

describe('classifyPaste (Multica markdown-paste)', () => {
  const base = { text: 'x', html: '', insideCode: false };
  it('plain text is Markdown', () => expect(classifyPaste({ ...base, text: '# hi\n- a' })).toBe('markdown'));
  it('semantic html (bold / link / list / table) is native', () => {
    expect(classifyPaste({ ...base, html: '<p>a <strong>b</strong></p>' })).toBe('native');
    expect(classifyPaste({ ...base, html: '<a href="https://x.y">x</a>' })).toBe('native');
    expect(classifyPaste({ ...base, html: '<ul><li>a</li></ul>' })).toBe('native');
    expect(classifyPaste({ ...base, html: '<span style="font-weight:700">a</span>' })).toBe('native');
  });
  it('VS Code / terminal <pre><span> highlight shell is source: Markdown from text/plain', () => {
    const html = '<meta charset="utf-8"><div style="color:#ccc"><div><span style="color:#569cd6">const</span><span> a = 1;</span></div></div>';
    expect(classifyPaste({ ...base, text: 'const a = 1;', html })).toBe('markdown');
    expect(classifyPaste({ ...base, text: '- a', html: '<pre><code><span class="x">- a</span></code></pre>' })).toBe('markdown');
  });
  it('a cursor inside a code block always pastes literally', () => {
    expect(classifyPaste({ ...base, text: '# not a heading', html: '<b>x</b>', insideCode: true })).toBe('literal');
  });
  it('a JSON document and over-long text are literal', () => {
    expect(classifyPaste({ ...base, text: '{"a": [1, 2]}' })).toBe('literal');
    expect(classifyPaste({ ...base, text: '[1,2,3]' })).toBe('literal');
    expect(classifyPaste({ ...base, text: '[link](https://x.y)' })).toBe('markdown');
    expect(classifyPaste({ ...base, text: 'a'.repeat(LARGE_PASTE_TEXT_THRESHOLD + 1) })).toBe('literal');
  });
  it('empty text is left to the editor', () => expect(classifyPaste({ ...base, text: '', html: '<img src="x">' })).toBe('native'));
});

type Ed = HTMLElement & { editor: { getJSON: () => unknown; commands: { insertContent: (c: unknown) => void; focus: () => void } } };

function paste(target: Element, data: { text: string; html?: string }) {
  const event = new Event('paste', { bubbles: true, cancelable: true }) as Event & { clipboardData: unknown };
  event.clipboardData = {
    files: [],
    types: data.html ? ['text/plain', 'text/html'] : ['text/plain'],
    getData: (type: string) => (type === 'text/html' ? (data.html ?? '') : type === 'text/plain' ? data.text : ''),
  };
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

const renderEditor = async () => {
  render(<CommentEditor lists label="box" initial="" onChange={() => {}} onTrigger={() => {}} onKeyDown={() => false} />);
  return (await screen.findByLabelText('box')) as Ed;
};
const types = (ed: Ed) => ((ed.editor.getJSON() as { content: { type: string }[] }).content ?? []).map((n) => n.type);

describe('paste in the rich editor', () => {
  it('text copied from VS Code (html is only a highlight shell) becomes Markdown blocks, not code blocks', async () => {
    const ed = await renderEditor();
    paste(ed, { text: '# Title\n\n- one\n- two', html: '<div style="color:#ccc"><div><span style="color:#569cd6"># Title</span></div></div>' });
    await waitFor(() => expect(types(ed)).toEqual(['heading', 'bulletList']));
  });

  it('a cursor inside a code block pastes the text literally', async () => {
    const ed = await renderEditor();
    act(() => ed.editor.commands.insertContent({ type: 'codeBlock' }));
    paste(ed, { text: '# not a heading\n- not a list' });
    await waitFor(() => expect(JSON.stringify(ed.editor.getJSON())).toContain('# not a heading\\n- not a list'));
    expect(types(ed)).toEqual(['codeBlock']);
  });

  it('a JSON document is inserted literally (no Markdown parsing)', async () => {
    const ed = await renderEditor();
    paste(ed, { text: '[\n  "- a",\n  "# b"\n]' });
    await waitFor(() => expect(JSON.stringify(ed.editor.getJSON())).toContain('- a'));
    expect(types(ed)).toEqual(['paragraph']);
  });

  it('semantic html keeps its own structure', async () => {
    const ed = await renderEditor();
    paste(ed, { text: 'a bold word', html: '<p>a <strong>bold</strong> word</p>' });
    await waitFor(() => expect(JSON.stringify(ed.editor.getJSON())).toContain('bold'));
    expect(JSON.stringify(ed.editor.getJSON())).toContain('"type":"bold"');
  });

  it('a Word-style list split into one <ol> per item is joined back into one list', async () => {
    const ed = await renderEditor();
    paste(ed, { text: 'a\nb\nc', html: '<ol><li>a</li></ol><ol><li>b</li></ol><ol><li>c</li></ol>' });
    await waitFor(() => expect(types(ed)).toEqual(['orderedList']));
    const list = (ed.editor.getJSON() as { content: { content: unknown[] }[] }).content[0];
    expect(list.content).toHaveLength(3);
  });
});

void (null as unknown as CommentEditorHandle);
