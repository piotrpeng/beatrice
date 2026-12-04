import { describe, expect, it } from 'vitest';

import { issueQuery } from '../../issues/useIssues';
import { activeDimensions, clearDimension, configToFilters, DEFAULT_CONFIG } from '../viewConfig';

describe('已读状态筛选', () => {
  it('shows as a filter dimension and clears on its own', () => {
    const f = { read_state: ['unread' as const] };
    expect(activeDimensions(f)).toEqual(['read_state']);
    expect(clearDimension(f, 'read_state').read_state).toEqual([]);
  });

  it('goes to the list request as read_state, and is dropped when empty', () => {
    const on = configToFilters({ ...DEFAULT_CONFIG, filters: { read_state: ['unread', 'read'] } });
    expect(issueQuery(on)).toMatch(/read_state=unread(%2C|,)read/);
    const off = configToFilters({ ...DEFAULT_CONFIG, filters: { read_state: [] } });
    expect(issueQuery(off)).not.toContain('read_state');
  });
});

describe('含已归档筛选', () => {
  it('shows as a filter dimension and clears on its own', () => {
    const f = { archived: true };
    expect(activeDimensions(f)).toEqual(['archived']);
    expect(clearDimension(f, 'archived').archived).toBe(false);
  });

  it('asks the list for archived=include only when on', () => {
    expect(issueQuery(configToFilters({ ...DEFAULT_CONFIG, filters: { archived: true } }))).toContain('archived=include');
    expect(issueQuery(configToFilters({ ...DEFAULT_CONFIG, filters: {} }))).not.toContain('archived');
  });
});
