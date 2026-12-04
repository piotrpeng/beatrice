/**
 * 命令面板的本地秒出：在内存里的任务目录 / 项目列表上按编号、标题匹配，排序照搬 Server `issue_extras.search` 的
 * rank（已取消的垫底 → 命中位置 → 状态分类 → 更新时间）。描述、评论命中只有服务端有，回来后接在这些结果下面。
 */
import type { SearchCatalogIssue } from '../query/queries';

const NUMBER = /^(?:[A-Za-z][A-Za-z0-9]*-|#)?(\d{1,9})$/;
/** 照 Server _STATUS_RANK：进行中 → 未开始 → 已完成 → 已取消 */
const STATUS_RANK: Record<string, number> = { started: 0, unstarted: 1, done: 2, closed: 3 };
export const LOCAL_LIMIT = 20;

export interface LocalProject {
  id: string;
  title: string;
  icon: string;
  status: string;
}

function parse(q: string) {
  const phrase = q.toLowerCase().split(/\s+/).filter(Boolean).join(' ');
  const m = NUMBER.exec(q.trim());
  return { phrase, terms: phrase ? phrase.split(' ') : [], number: m ? Number(m[1]) : null };
}

/** 标题命中档位，同 Server rank 的前几档；不命中返回 -1 */
function titleRelevance(title: string, phrase: string, terms: string[]): number {
  const t = title.toLowerCase();
  if (t === phrase) return 1;
  if (t.startsWith(phrase)) return 2;
  if (t.includes(phrase)) return 3;
  return terms.every((term) => t.includes(term)) ? 4 : -1;
}

/** `issues` 按更新时间倒序（目录接口就是这个顺序），排序稳定所以同档的新改的在前 */
export function searchLocalIssues(issues: SearchCatalogIssue[], query: string): SearchCatalogIssue[] {
  const { phrase, terms, number } = parse(query);
  if (!terms.length) return [];
  const ranked: { issue: SearchCatalogIssue; key: number[] }[] = [];
  for (const issue of issues) {
    const relevance = issue.number === number ? 0 : titleRelevance(issue.title, phrase, terms);
    if (relevance < 0) continue;
    const direct = relevance <= 1;
    const category = issue.status_category ?? '';
    ranked.push({ issue, key: [category === 'closed' && !direct ? 1 : 0, relevance, STATUS_RANK[category] ?? 4] });
  }
  ranked.sort((a, b) => a.key[0] - b.key[0] || a.key[1] - b.key[1] || a.key[2] - b.key[2]);
  return ranked.slice(0, LOCAL_LIMIT).map((r) => r.issue);
}

/** 照 Server project_rank，只看标题（描述命中等服务端） */
export function searchLocalProjects(projects: LocalProject[], query: string): LocalProject[] {
  const { phrase, terms } = parse(query);
  if (!terms.length) return [];
  return projects
    .map((project) => ({ project, relevance: titleRelevance(project.title, phrase, terms) }))
    .filter((r) => r.relevance >= 0)
    .sort((a, b) =>
      Number(a.project.status === 'cancelled' && a.relevance !== 1) - Number(b.project.status === 'cancelled' && b.relevance !== 1) ||
      a.relevance - b.relevance)
    .slice(0, LOCAL_LIMIT)
    .map((r) => r.project);
}
