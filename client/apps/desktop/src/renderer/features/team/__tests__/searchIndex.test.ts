import { describe, expect, it } from 'vitest';

import { buildSettingsDocs, searchSettings } from '../pages/settings/searchIndex';

const ZH: Record<string, string> = {
  'team:settings.general': '空间信息',
  'team:settings.members': '成员',
  'teamSpaces:general.icon': '图标',
  'teamSpaces:general.name': '名称',
  'teamSpaces:general.description': '描述',
  'teamSpaces:general.context': '上下文',
  'teamSpaces:general.contextHint': '每次执行都会发给这个空间的数字员工。',
  'teamSpaces:general.slug': '短标识',
  'teamSpaces:general.slugHint': '用在链接里的标识。',
  'teamSpaces:general.prefix': '任务前缀',
  'teamSpaces:general.autoArchive': '自动归档已结束的任务',
  'teamSpaces:members.addTitle': '添加成员',
};
const docs = buildSettingsDocs((k) => ZH[k] ?? k, ['general', 'members']);
const ids = (q: string) => searchSettings(docs, q).map((d) => d.id);

describe('团队空间设置搜索', () => {
  it('每个分区一条，有行锚点的设置行再各一条；没装的分区不进索引', () => {
    expect(docs.map((d) => d.id)).toContain('general#prefix');
    expect(docs.map((d) => d.id)).toContain('general');
    expect(buildSettingsDocs((k) => k, ['labels']).map((d) => d.id)).toEqual(['labels']);
  });

  it('名称包含搜索词命中，名称命中的排在只命中说明的前面', () => {
    expect(ids('任务前缀')[0]).toBe('general#prefix');
    expect(ids('链接里')).toEqual(['general#slug']);
    expect(ids('成员')).toEqual(['members', 'members#add']);
  });

  it('拼音命中：全拼、首字母、混拼', () => {
    expect(ids('renwuqianzhui')[0]).toBe('general#prefix');
    expect(ids('rwqz')[0]).toBe('general#prefix');
    expect(ids('shangxiawen')).toEqual(['general#context']);
  });

  it('搜某个分区名也带出它下面的设置行；空搜索词、乱码没有结果', () => {
    expect(ids('空间信息')).toEqual([
      'general',
      'general#icon',
      'general#name',
      'general#description',
      'general#context',
      'general#slug',
      'general#prefix',
      'general#auto-archive',
    ]);
    expect(ids('  ')).toEqual([]);
    expect(ids('zzzz')).toEqual([]);
  });
});
