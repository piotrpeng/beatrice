// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { canDeleteIssue } from '../deletePermission';
import type { TeamIssue, TeamMember } from '../types';

const me = (role: TeamMember['role']): TeamMember => ({ user_id: 'me', role, username: 'me', display_name: 'me', avatar: '' });
const employees = [{ id: 'emp-mine', owner_id: 'me' }, { id: 'emp-other', owner_id: 'someone' }];

describe('canDeleteIssue', () => {
  it.each<[string, TeamMember | undefined, Pick<TeamIssue, 'creator_type' | 'creator_id'>, boolean]>([
    ['owner deletes anyone\'s issue', me('owner'), { creator_type: 'member', creator_id: 'other' }, true],
    ['admin deletes anyone\'s issue', me('admin'), { creator_type: 'employee', creator_id: 'emp-other' }, true],
    ['member deletes own issue', me('member'), { creator_type: 'member', creator_id: 'me' }, true],
    ['member deletes issue created by own employee', me('member'), { creator_type: 'employee', creator_id: 'emp-mine' }, true],
    ['member denied others\' issue', me('member'), { creator_type: 'member', creator_id: 'other' }, false],
    ['member denied other\'s employee issue', me('member'), { creator_type: 'employee', creator_id: 'emp-other' }, false],
    ['no membership row, no rights', undefined, { creator_type: 'member', creator_id: 'me' }, false],
  ])('%s', (_name, member, issue, want) => {
    expect(canDeleteIssue(issue, member, employees)).toBe(want);
  });
});
