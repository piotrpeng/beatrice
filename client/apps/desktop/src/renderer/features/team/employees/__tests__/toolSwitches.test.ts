import { describe, expect, it } from 'vitest';

import { EMPTY_DRAFT, draftOf, draftPayload, type TeamEmployee } from '../types';

describe('数字员工的 SSH / 文档工具开关', () => {
  it('新建默认都开', () => {
    expect(EMPTY_DRAFT).toMatchObject({ ssh_enabled: true, docs_enabled: true, host_enabled: true });
  });

  it('设置里读出的值原样带回保存的 body', () => {
    const employee = {
      name: 'Reviewer', avatar: '', description: '', instructions: '', starters: [], engine: 'claude', model: 'm1',
      effort: '', access: 'private', access_members: [], memory_enabled: true, ssh_enabled: false, docs_enabled: true, host_enabled: true,
      max_concurrent: 6, allow_manage_employees: false,
    } as unknown as TeamEmployee;
    const draft = draftOf(employee);
    expect(draft).toMatchObject({ ssh_enabled: false, docs_enabled: true, host_enabled: true });
    expect(draftPayload({ ...draft, docs_enabled: false, host_enabled: false })).toMatchObject({ ssh_enabled: false, docs_enabled: false, host_enabled: false });
  });
});
