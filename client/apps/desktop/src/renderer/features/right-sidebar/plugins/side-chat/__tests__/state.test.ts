import { describe, expect, it } from 'vitest';

import { hydrateSideChatState } from '../state';

describe('hydrateSideChatState', () => {
  it('保留选中文字带进来的引用，丢掉不成形的', () => {
    expect(
      hydrateSideChatState({ sessionId: null, pendingQuote: { text: 'q', sourcePath: 'a.md', startLine: 1 } })
        .pendingQuote,
    ).toEqual({ text: 'q', sourcePath: 'a.md', startLine: 1 });
    expect(hydrateSideChatState({ pendingQuote: { text: '' } }).pendingQuote).toBeNull();
    expect(hydrateSideChatState({ sessionId: 's1' }).pendingQuote).toBeNull();
  });
});
