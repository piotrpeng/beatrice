// @vitest-environment jsdom
// Modified by the Kwork project.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import HookTaskCard from '../components/chat/HookTaskCard';
import { readQuoteText } from '../components/chat/SelectionQuoteButton';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

// Windows checkout(core.autocrlf)下源码是 CRLF;统一归一成 LF,含 \n 的多行片段断言才跨平台成立。
const readTextLf = (path: string): string => readFileSync(path, 'utf8').replace(/\r\n/g, '\n');

const userMessageSource = readTextLf(
  resolve(__dirname, '..', 'components', 'chat', 'UserMessage.tsx'),
);

afterEach(() => {
  window.getSelection()?.removeAllRanges();
  document.body.replaceChildren();
});

describe('SelectionQuoteButton — shared user and assistant selections', () => {
  it('marks the sent message scope and body for quoting', () => {
    expect(userMessageSource).toContain('data-selection-quote-scope=""');
    expect(userMessageSource).toContain('data-selection-quote-body=""');
  });

  it('renders sent quotes with the same compact chip as the composer', () => {
    expect(userMessageSource).toContain('<QuoteChip quote={segment.quote} />');
    expect(userMessageSource).toContain(
      'mx-1 inline-flex max-w-[min(240px,55vw)] select-none align-middle',
    );
    expect(userMessageSource).not.toContain('min-w-0 rounded-lg border px-3 py-2');
  });

  it('keeps long-message collapse enabled for mixed quote and prose messages', () => {
    const collapseGuard = userMessageSource.slice(
      userMessageSource.indexOf('const collapseMeasureEnabled ='),
      userMessageSource.indexOf(
        'const { mirrorRef:',
        userMessageSource.indexOf('const collapseMeasureEnabled ='),
      ),
    );
    expect(collapseGuard).not.toContain('inlineQuoteCount === 0');
    expect(userMessageSource).toMatch(
      /longMessageCollapsed\s*&&\s*\(automationOrigin \? 'line-clamp-3' : 'line-clamp-10'\)/,
    );
    expect(userMessageSource).toMatch(/\{renderContent\(\n\s+segment\.text,/);
    expect(userMessageSource).toContain('!longMessageCollapsed,');
  });

  it('uses the same selection path for right-click and the floating action', () => {
    const buttonSource = readTextLf(
      resolve(__dirname, '..', 'components', 'chat', 'SelectionQuoteButton.tsx'),
    );
    expect(buttonSource).toContain('container.dataset.selectionQuoteContext = quoteContext;');
    expect(buttonSource).toContain('const currentSelection = readSelectionInStream();');
    expect(buttonSource).toContain('setAnchor(readSelectionInStream())');
  });

  it('keeps the floating action at its intrinsic width near either viewport edge', () => {
    const buttonSource = readTextLf(
      resolve(__dirname, '..', 'components', 'chat', 'SelectionQuoteButton.tsx'),
    );

    expect(buttonSource).toContain('w-max');
    expect(buttonSource).toContain('whitespace-nowrap');
    expect(buttonSource).toContain('const BUTTON_MIN_X_PX = 100;');
    expect(buttonSource).toContain('const BUTTON_RIGHT_MARGIN_PX = 100;');
  });

  it('quotes the selected sent text without its timestamp or editing controls', () => {
    document.body.innerHTML = '<div data-selection-quote-scope><time>10:30</time><div data-selection-quote-body>Previous message</div><button>Edit</button></div>';
    const range = document.createRange();
    range.selectNodeContents(document.body.firstElementChild!);
    const selection = window.getSelection()!;
    selection.addRange(range);
    expect(readQuoteText(selection, range)).toBe('Previous message');
  });

  it('quotes the body of a sent channel message without its source or thread controls', () => {
    document.body.innerHTML = renderToStaticMarkup(
      createElement('div', { 'data-selection-quote-scope': '' }, createElement(HookTaskCard, {
        im: 'telegram',
        userText: 'Please check the report',
        threadContext: [{ author: 'Teammate', text: 'Earlier context' }],
      })),
    );
    const range = document.createRange();
    range.selectNodeContents(document.body.firstElementChild!);
    const selection = window.getSelection()!;
    selection.addRange(range);
    expect(readQuoteText(selection, range)).toBe('Please check the report');
  });

  it('keeps just the selected part of each message in a cross-message quote', () => {
    document.body.innerHTML = '<div data-selection-quote-scope><div data-selection-quote-body>First message</div><span>10:30</span></div><div data-selection-quote-scope><div data-selection-quote-body>Second message</div><button>Copy</button></div>';
    const [first, second] = document.querySelectorAll('[data-selection-quote-body]');
    const range = document.createRange();
    range.setStart(first.firstChild!, 6);
    range.setEnd(second.firstChild!, 6);
    const selection = window.getSelection()!;
    selection.addRange(range);
    expect(readQuoteText(selection, range)).toBe('message\nSecond');
  });
});
