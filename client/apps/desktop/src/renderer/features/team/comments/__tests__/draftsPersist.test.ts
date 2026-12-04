// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { commentDrafts, draftKeys, resetCommentDraftsForTest } from '../drafts';

const STORAGE_KEY = 'kwork.team.commentDrafts.v1:test';
const stored = () => JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as Record<string, { content: string }>;

describe('comment drafts persistence', () => {
  beforeEach(() => {
    localStorage.clear();
    resetCommentDraftsForTest();
  });

  it('writes localStorage synchronously on every change (debouncing typing is the editor’s job)', () => {
    const key = draftKeys.new('s1', 'i1');
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    for (const text of ['h', 'he', 'hello']) {
      commentDrafts.setContent(key, text);
      expect(stored()[key].content).toBe(text);
    }
    expect(setItem).toHaveBeenCalledTimes(3);
    setItem.mockRestore();
  });

  it('does not write when the content did not change', () => {
    const key = draftKeys.new('s1', 'i1');
    commentDrafts.setContent(key, 'same');
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    commentDrafts.setContent(key, 'same');
    expect(setItem).not.toHaveBeenCalled();
    setItem.mockRestore();
  });

  it('survives a reload: a fresh read sees the typed draft', () => {
    const key = draftKeys.new('s1', 'i2');
    commentDrafts.setContent(key, 'unsent');
    resetCommentDraftsForTest();
    expect(commentDrafts.get(key).content).toBe('unsent');
  });

  it('clear removes the draft from storage at once', () => {
    const key = draftKeys.new('s1', 'i3');
    commentDrafts.setContent(key, 'to send');
    commentDrafts.clear(key);
    expect(stored()[key]).toBeUndefined();
  });

  it('clearAll and clearSpace persist immediately', () => {
    const a = draftKeys.new('s1', 'i1');
    const b = draftKeys.new('s2', 'i1');
    commentDrafts.setContent(a, 'a');
    commentDrafts.setContent(b, 'b');
    commentDrafts.clearSpace('s1');
    expect(Object.keys(stored())).toEqual([b]);
    commentDrafts.clearAll();
    expect(stored()).toEqual({});
  });
});
