// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';

import { buildLanes, mergeLaneOrder } from '../issue-views/IssueSwimlaneView';
import { normalizeConfig } from '../issue-views/viewConfig';
import type { TeamIssue } from '../issues/types';
import { filterMembers, matchesRow } from '../search/TeamSearch';
import type { SpaceMember } from '../employees/types';

const issue = (id: string, assignee?: string) =>
  ({ id, assignee_type: assignee ? 'member' : null, assignee_id: assignee ?? null }) as unknown as TeamIssue;

describe('拼音搜索', () => {
  it('命令面板的成员、命令行认拼音首字母和全拼', () => {
    const m = { user_id: '1', display_name: '张三', username: 'zhangsan-x', role: 'member', kind: 'human' } as SpaceMember;
    expect(filterMembers([m], 'zs').map((x) => x.user_id)).toEqual(['1']);
    expect(filterMembers([m], 'zhangs').map((x) => x.user_id)).toEqual(['1']);
    expect(matchesRow('切换空间', [], 'qhkj')).toBe(true);
    expect(matchesRow('切换空间', [], 'zz')).toBe(false);
  });
});

describe('泳道顺序', () => {
  const issues = [issue('1', 'a'), issue('2', 'b'), issue('3', 'c'), issue('4')];

  it('存了顺序就照它排，没存的接在后面，「无负责人」固定最后', () => {
    expect(buildLanes(issues, 'assignee').map((l) => l.key)).toEqual(['member:a', 'member:b', 'member:c', 'none']);
    expect(buildLanes(issues, 'assignee', ['member:c', 'member:a']).map((l) => l.key)).toEqual([
      'member:c',
      'member:a',
      'member:b',
      'none',
    ]);
  });

  it('拖动只重排看得见的，被筛掉的泳道在存的顺序里原位不动', () => {
    // 存的是 x a y b，a、b 可见：把 b 拖到 a 前面，a、b 互换位置，x、y 不动
    expect(mergeLaneOrder(['a', 'b'], ['x', 'a', 'y', 'b'], 'b', 'a')).toEqual(['x', 'b', 'y', 'a']);
    // 没存过顺序：整条可见顺序写进去
    expect(mergeLaneOrder(['a', 'b', 'c'], [], 'c', 'a')).toEqual(['c', 'a', 'b']);
    expect(mergeLaneOrder(['a', 'b'], [], 'a', 'none')).toBeNull();
  });

  it('保存的视图里的泳道顺序读回来只留字符串数组', () => {
    const c = normalizeConfig({ swimlane_order: { assignee: ['a', 'b'], project: 'bad', parent: [1] } });
    expect(c.swimlane_order).toEqual({ assignee: ['a', 'b'] });
    expect(normalizeConfig({}).swimlane_order).toBeUndefined();
  });
});
