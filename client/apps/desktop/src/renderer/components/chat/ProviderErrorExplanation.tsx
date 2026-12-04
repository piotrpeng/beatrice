// Modified by the Kwork project.
import { readProviderErrorExplanation } from '@cindy/maker-shared/error-redaction';
import { toast } from '@/lib/toast';
import type { TFunction } from 'i18next';
import type { ReactNode } from 'react';
import { findLinkifyMatches } from './userMessageLinkify';

export function renderProviderErrorExplanation(error: string, summary: string, t: TFunction) {
  const text = readProviderErrorExplanation(error);
  if (!text || text === summary) return null;

  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const match of findLinkifyMatches(text)) {
    if (match.kind !== 'url' || !/^https?:\/\//i.test(match.text) || !URL.canParse(match.text)) continue;
    const url = new URL(match.text);
    const end = match.index + match.length;
    if (url.username || url.password || match.text.includes('REDACTED')
        || text.slice(end).startsWith('[REDACTED')) continue;
    parts.push(
      text.slice(cursor, match.index),
      <a
        key={match.index}
        className="break-all underline"
        href={url.href}
        target="_blank"
        rel="noopener noreferrer"
        onClick={async (event) => {
          event.preventDefault();
          event.stopPropagation();
          try {
            const result = await window.electronAPI.openExternal(url.href);
            if (!result.success) toast.error(t('chat.markdownRenderer.openLinkFailed'));
          } catch {
            toast.error(t('chat.markdownRenderer.openLinkFailed'));
          }
        }}
      >{match.text}</a>,
    );
    cursor = end;
  }
  return <span className="whitespace-pre-wrap">{parts}{text.slice(cursor)}</span>;
}
