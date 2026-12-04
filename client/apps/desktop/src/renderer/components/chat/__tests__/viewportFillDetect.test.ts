import { describe, expect, it } from 'vitest';

import { decideAutoFillAction } from '../viewportFillDetect';

const shortSession = {
  scrollHeight: 400,
  clientHeight: 400,
  windowAtTop: true,
  hasMoreMessages: true,
  isLoadingMore: false,
  attemptCount: 0,
};

describe('decideAutoFillAction', () => {
  it('首次历史未拉回来时不自动补页(新会话发首条不转圈)', () => {
    expect(decideAutoFillAction({ ...shortSession, historyLoaded: false })).toBe('none');
  });

  it('历史已加载且内容撑不满视口时仍会补页', () => {
    expect(decideAutoFillAction({ ...shortSession, historyLoaded: true })).toBe('load-from-db');
  });
});
