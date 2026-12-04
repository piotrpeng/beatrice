// @vitest-environment jsdom
// Modified by the Kwork project.

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createElement } from 'react';

import { ThinkingCard } from '@/components/chat/ThinkingCard';
import { ThinkingText, tokenizeThinkingText } from '@/components/chat/ThinkingText';
import { __test_internals as expandMemory } from '@/hooks/useExpandedBlockMemory';

afterEach(cleanup);
beforeEach(() => expandMemory.reset());

describe('ThinkingText — limited inline markup', () => {
  it('parses paired strong markers and backtick code without a block Markdown renderer', () => {
    expect(tokenizeThinkingText('**Inspecting files** with `git status`')).toEqual([
      { kind: 'strong', value: 'Inspecting files' },
      { kind: 'text', value: ' with ' },
      { kind: 'code', value: 'git status' },
    ]);

    const { container } = render(
      createElement(ThinkingText, {
        content: '**Inspecting files** with `git status` and [docs](https://example.com)',
      }),
    );
    expect(screen.getByText('Inspecting files').classList.contains('font-medium')).toBe(true);
    expect(screen.getByText('git status').tagName).toBe('CODE');
    expect(container.querySelector('a')).toBeNull();
    expect(container.textContent).toContain('[docs](https://example.com)');
    expect(container.textContent).not.toContain('**');
  });

  it('keeps unmatched, escaped, glob, and triple-star delimiters literal', () => {
    const literalCases = [
      '**unfinished',
      String.raw`\**escaped**`,
      '**/*.ts',
      '***nested***',
      '2 ** 3',
    ];
    for (const content of literalCases) {
      expect(tokenizeThinkingText(content)).toEqual([{ kind: 'text', value: content }]);
    }
  });

  it('normalizes code-span line breaks but preserves ordinary multi-line text', () => {
    const { container } = render(
      createElement(ThinkingText, {
        content: 'first line\nsecond line with `git\nstatus`',
      }),
    );
    expect(container.textContent).toBe('first line\nsecond line with git status');
  });
});

describe('ThinkingText — paragraphs', () => {
  it('puts each blank-line separated paragraph on its own line without an empty line between', () => {
    const { container } = render(
      createElement(ThinkingText, {
        content: '**Checking image dimensions**\n\n**Cropping source image**',
      }),
    );
    const paragraphs = container.querySelectorAll('[data-thinking-paragraph]');
    expect([...paragraphs].map((p) => p.textContent)).toEqual([
      'Checking image dimensions',
      'Cropping source image',
    ]);
    expect(paragraphs[0].className).toContain('block');
    expect(paragraphs[1].className).toContain('mt-1');
    expect(container.textContent).not.toContain('\n');
    expect(screen.getByText('Cropping source image').classList.contains('font-medium')).toBe(true);
  });

  it('renders a single paragraph inline', () => {
    const { container } = render(createElement(ThinkingText, { content: 'one\nparagraph' }));
    expect(container.querySelector('[data-thinking-paragraph]')).toBeNull();
    expect(container.textContent).toBe('one\nparagraph');
  });
});

describe('ThinkingCard — shared thinking presentation', () => {
  it('uses the same marker rendering after the standalone card is expanded', () => {
    const { container } = render(
      createElement(ThinkingCard, {
        blockKey: 'standalone-thinking',
        content: '**Reviewing the implementation**',
        durationMs: 1_000,
      }),
    );

    fireEvent.click(screen.getByRole('button'));
    expect(screen.getByText('Reviewing the implementation')).toBeTruthy();
    expect(container.textContent).not.toContain('**');
  });
});
