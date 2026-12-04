/**
 * ThinkingText
 * ---------------------------------------------------------------------------
 * Lightweight inline presentation for model reasoning. Codex commonly wraps
 * short reasoning updates in Markdown strong markers; rendering those markers
 * literally is noisy, while the full chat Markdown pipeline is too heavy and
 * allows block layouts that do not belong inside compact activity rows.
 *
 * Supported syntax is intentionally narrow and deterministic:
 *   - blank-line separated paragraphs → one line each with a small gap
 *     (Codex reasoning summaries are a list of short sections joined this way);
 *   - paired `**text**` → medium-weight text (500, per docs/design-rules/cindy-design-system.md);
 *   - paired backtick runs → inline monospace text;
 *   - malformed / unmatched delimiters remain literal text.
 *
 * Lists, headings, links, images, and HTML are never interpreted here.
 */
// Modified by the Kwork project.

import { Fragment, memo, useMemo } from 'react';
import { THINKING_PARAGRAPH_BREAK, tokenizeThinkingText } from '@cindy/maker-shared/thinking-text';

import { cn } from '@/lib/utils';

export { thinkingPreviewText, tokenizeThinkingText } from '@cindy/maker-shared/thinking-text';
export type { ThinkingTextToken } from '@cindy/maker-shared/thinking-text';

function InlineThinkingText({ content }: { content: string }) {
  const tokens = useMemo(() => tokenizeThinkingText(content), [content]);
  return (
    <>
      {tokens.map((token, index) => {
        if (token.kind === 'strong') {
          return (
            <span key={`strong-${index}`} data-thinking-markup="strong" className="font-medium">
              {token.value}
            </span>
          );
        }
        if (token.kind === 'code') {
          return (
            <code
              key={`code-${index}`}
              data-thinking-markup="code"
              className="font-mono not-italic [overflow-wrap:anywhere]"
            >
              {token.value}
            </code>
          );
        }
        return <Fragment key={`text-${index}`}>{token.value}</Fragment>;
      })}
    </>
  );
}

/** Shared compact renderer for live, expanded, and standalone thinking views. */
export const ThinkingText = memo(function ThinkingText({ content }: { content: string }) {
  const paragraphs = useMemo(
    () => content.split(THINKING_PARAGRAPH_BREAK).filter((paragraph) => paragraph.trim()),
    [content],
  );
  if (paragraphs.length <= 1) return <InlineThinkingText content={paragraphs[0] ?? ''} />;
  return (
    <>
      {paragraphs.map((paragraph, index) => (
        <span key={index} data-thinking-paragraph="" className={cn('block', index > 0 && 'mt-1')}>
          <InlineThinkingText content={paragraph} />
        </span>
      ))}
    </>
  );
});
