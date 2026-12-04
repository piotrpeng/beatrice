// Modified by the Kwork project.
import { describe, expect, it } from 'vitest';

import {
  SESSION_LIST_COLLAPSE_MIN_VISIBLE_COUNT,
  getSessionListCollapseView,
} from '../sessionListCollapse.js';

interface TestSessionEntry {
  kind: 'session';
  id: string;
  active?: boolean;
  attention?: boolean;
}

interface TestAutomationEntry {
  kind: 'automation-group';
  id: string;
  sessions: Array<{
    id: string;
    active?: boolean;
    attention?: boolean;
  }>;
}

type TestEntry = TestSessionEntry | TestAutomationEntry;

function session(id: string): TestSessionEntry {
  return { kind: 'session', id };
}

function isActiveEntry(entry: TestEntry): boolean {
  if (entry.kind === 'session') return entry.active === true;
  return entry.sessions.some((item) => item.active === true);
}

function hasAttentionEntry(entry: TestEntry): boolean {
  if (entry.kind === 'session') return entry.attention === true;
  return entry.sessions.some((item) => item.attention === true);
}

function collapse(entries: readonly TestEntry[], overrides = {}) {
  return getSessionListCollapseView({
    entries,
    showAll: false,
    disableCollapse: false,
    isFiltering: false,
    isActiveEntry,
    hasAttentionEntry,
    ...overrides,
  });
}

describe('session list collapse view', () => {
  it('keeps the first five entries visible', () => {
    const entries = ['s1', 's2', 's3', 's4', 's5', 's6'].map((id) => session(id));
    const view = collapse(entries);

    expect(view.isOverflowing).toBe(true);
    expect(view.hiddenCount).toBe(1);
    expect(view.totalCount).toBe(6);
    expect(view.visibleEntries.map((entry) => entry.id)).toEqual(['s1', 's2', 's3', 's4', 's5']);
  });

  // 回归:曾有「最近 24h 内有活动的条目一律不折叠」的豁免,导致当天开的会话越多
  // 侧栏越不折叠。列表本就按活动时间倒序,今天的会话天然落在前 N 条,豁免只会让列表堆长。
  it('collapses past the limit no matter how recent the entries are', () => {
    const entries = Array.from({ length: 100 }, (_, index) => session(`s${index + 1}`));
    const view = collapse(entries);

    expect(view.visibleEntries).toHaveLength(SESSION_LIST_COLLAPSE_MIN_VISIBLE_COUNT);
    expect(view.hiddenCount).toBe(95);
    expect(view.totalCount).toBe(100);
  });

  it('honours a caller-provided limit', () => {
    const entries = ['s1', 's2', 's3', 's4', 's5', 's6'].map((id) => session(id));
    const view = collapse(entries, { minVisibleCount: 2 });

    expect(view.visibleEntries.map((entry) => entry.id)).toEqual(['s1', 's2']);
    expect(view.hiddenCount).toBe(4);
  });

  it('shows all entries after showAll is enabled', () => {
    const entries = ['s1', 's2', 's3', 's4', 's5', 's6'].map((id) => session(id));
    const view = collapse(entries, { showAll: true });

    expect(view.isOverflowing).toBe(false);
    expect(view.hiddenCount).toBe(0);
    expect(view.visibleEntries).toEqual(entries);
  });

  it('does not collapse while content filtering or project search is active', () => {
    const entries = ['s1', 's2', 's3', 's4', 's5', 's6'].map((id) => session(id));

    expect(collapse(entries, { disableCollapse: true })).toMatchObject({
      visibleEntries: entries,
      isOverflowing: false,
      hiddenCount: 0,
    });
    expect(collapse(entries, { isFiltering: true })).toMatchObject({
      visibleEntries: entries,
      isOverflowing: false,
      hiddenCount: 0,
    });
  });

  it('expands all entries when the active entry is in the collapsed region', () => {
    const entries = ['s1', 's2', 's3', 's4', 's5', 's6'].map((id) => session(id));
    entries[5].active = true;
    const view = collapse(entries);

    expect(view.isOverflowing).toBe(false);
    expect(view.hiddenCount).toBe(0);
    expect(view.visibleEntries).toEqual(entries);
  });

  it('keeps attention entries visible even when they sit after the first five', () => {
    const entries = ['s1', 's2', 's3', 's4', 's5', 's6'].map((id) => session(id));
    entries[5].attention = true;
    const view = collapse(entries);

    expect(view.isOverflowing).toBe(false);
    expect(view.hiddenCount).toBe(0);
    expect(view.visibleEntries.map((entry) => entry.id)).toEqual([
      's1',
      's2',
      's3',
      's4',
      's5',
      's6',
    ]);
  });

  it('counts an automation group as one entry', () => {
    const entries: TestEntry[] = [
      session('s1'),
      session('s2'),
      session('s3'),
      session('s4'),
      {
        kind: 'automation-group',
        id: 'group-1',
        sessions: [{ id: 'run-a' }, { id: 'run-b' }],
      },
      session('s5'),
    ];
    const view = collapse(entries);

    expect(view.totalCount).toBe(6);
    expect(view.hiddenCount).toBe(1);
    expect(view.visibleEntries.map((entry) => entry.id)).toEqual([
      's1',
      's2',
      's3',
      's4',
      'group-1',
    ]);
  });

  it('exports the default product policy constant', () => {
    expect(SESSION_LIST_COLLAPSE_MIN_VISIBLE_COUNT).toBe(5);
  });
});
