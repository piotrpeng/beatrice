// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { useActivitySentence } from '../detail/Timeline';
import type { ActivityEntry } from '../types';

vi.mock('../catalog', () => ({
  useIssueCatalog: () => ({
    actorName: (type: string, id: string) => (type === 'member' && id === 'u2' ? 'Alice' : 'Reviewer'),
    status: () => undefined,
  }),
}));
vi.mock('../pickers', () => ({ useStatusLabel: () => (_status: unknown, key?: string) => key ?? '' }));

describe('member_role_changed 活动文案', () => {
  it('写明成员名、原角色、新角色（角色名用团队角色的译文，测试环境为 en）', () => {
    const { result } = renderHook(() => useActivitySentence());
    const entry = {
      type: 'activity', id: 'a3', issue_id: null, actor_type: 'system', actor_id: '', action: 'member_role_changed',
      details: { user_id: 'u2', from_role: 'member', to_role: 'admin' }, created_at: '2026-11-17T00:00:00Z',
    } as unknown as ActivityEntry;
    const text = result.current(entry);
    expect(text).toContain('Alice');
    expect(text).toContain('from Member to Admin');
    expect(text).not.toContain('member_role_changed');
  });
});
