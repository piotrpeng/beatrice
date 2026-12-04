import { describe, expect, it } from 'vitest';

import { searchLocalIssues, searchLocalProjects } from '../search/localSearch';

const issue = (number: number, title: string, status_category = 'unstarted') => ({
  id: `i${number}`, identifier: `ACM-${number}`, number, title, status_category, assignee_type: null, assignee_id: null,
});

describe('localSearch（排序照 Server issue_extras.search 的 rank）', () => {
  it('编号 > 标题全等 > 标题开头 > 标题包含 > 各词都在；同档按进行中 → 未开始 → 已完成；已取消垫底，直接命中除外', () => {
    const issues = [
      issue(1, 'fix the login bug', 'done'),
      issue(2, 'Login', 'closed'),
      issue(3, 'login page', 'done'),
      issue(4, 'login page v2', 'started'),
      issue(5, 'bug in login', 'closed'),
      issue(6, 'page for LOGIN'),
      issue(7, 'unrelated'),
    ];
    expect(searchLocalIssues(issues, 'login').map((i) => i.number)).toEqual([2, 4, 3, 6, 1, 5]);
    expect(searchLocalIssues(issues, 'page login').map((i) => i.number)).toEqual([4, 6, 3]);
    expect(searchLocalIssues(issues, 'login  PAGE').map((i) => i.number)).toEqual([3, 4, 6]);
  });

  it('编号认 ACM-3、#3、3，前缀不看大小写', () => {
    const issues = [issue(13, 'about 3 things'), issue(3, 'third')];
    for (const q of ['ACM-3', 'acm-3', '#3', '3']) expect(searchLocalIssues(issues, q)[0].number).toBe(3);
  });

  it('空查询不出结果，最多 20 条', () => {
    const issues = Array.from({ length: 30 }, (_, i) => issue(i + 1, 'same title'));
    expect(searchLocalIssues(issues, '  ')).toEqual([]);
    expect(searchLocalIssues(issues, 'same')).toHaveLength(20);
  });

  it('项目只按标题匹配，已取消的垫底（标题全等的除外）', () => {
    const projects = [
      { id: 'a', title: 'Login v0', icon: '', status: 'cancelled' },
      { id: 'b', title: 'Big login revamp', icon: '', status: 'planned' },
      { id: 'c', title: 'Login', icon: '', status: 'cancelled' },
      { id: 'd', title: 'Other', icon: '', status: 'planned' },
    ];
    expect(searchLocalProjects(projects, 'login').map((p) => p.id)).toEqual(['c', 'b', 'a']);
  });
});
