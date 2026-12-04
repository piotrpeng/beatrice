import { describe, expect, it } from 'vitest';

import { dropMissingSkills } from '../manualDraft';
import { draftPayload, EMPTY_DRAFT } from '../types';

describe('draftPayload', () => {
  it('描述去首尾空白；只填了一半的开场建议不提交', () => {
    const payload = draftPayload({
      ...EMPTY_DRAFT,
      name: ' Ada ',
      description: '  写代码  ',
      starters: [
        { label: ' 总结 ', prompt: ' 总结今天 ' },
        { label: '只有标题', prompt: '' },
        { label: '', prompt: '只有内容' },
        { label: '', prompt: '' },
      ],
    });
    expect(payload.name).toBe('Ada');
    expect(payload.description).toBe('写代码');
    expect(payload.starters).toEqual([{ label: '总结', prompt: '总结今天' }]);
  });
});

describe('dropMissingSkills', () => {
  it('去掉已经删掉的 skill，其余原样保留；没有要去掉的时返回同一个对象', () => {
    const draft = { ...EMPTY_DRAFT, skill_ids: ['sk_a', 'sk_gone', 'sk_b'] };
    expect(dropMissingSkills(draft, ['sk_a', 'sk_b']).skill_ids).toEqual(['sk_a', 'sk_b']);
    expect(dropMissingSkills(draft, ['sk_a', 'sk_b', 'sk_gone'])).toBe(draft);
    expect(dropMissingSkills({ ...EMPTY_DRAFT, skill_ids: ['sk_gone'] }, []).skill_ids).toEqual([]);
  });
});
