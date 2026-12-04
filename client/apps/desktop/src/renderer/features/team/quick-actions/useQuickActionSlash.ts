/**
 * 评论框 `/` 菜单的快捷操作（照 Multica use-quick-action-menu）：选中只把渲染好的请求放进草稿，
 * 改完再按正常方式发送；直接发出是侧栏按钮的事。候选不按调用权限过滤，没权限的在渲染时报错、不插入。
 *
 *   const slash = useQuickActionSlash(issue.space_id, issue.id);
 *   const match = slash.detect(text, caret);           // 光标前是 `/xxx`（行首或空白后）时给出范围
 *   const items = match ? slash.candidates(match.query) : [];
 *   const next = await slash.pick(items[i], text, match);  // {text, caret}；渲染失败时 toast 并返回 null
 */
import { useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import { toast } from '@/lib/toast';

import { teamApi } from '../api';
import { matchesPinyin } from '../employees/activity';
import { quickActionErrorText, runPath, useQuickActions, type QuickAction } from './model';

export interface SlashMatch {
  /** `/` 后面已经输入的文字 */
  query: string;
  /** `/` 的位置 */
  from: number;
  /** 光标位置（替换到这里） */
  to: number;
}

/** 光标前紧挨着的 `/xxx`，`/` 必须在开头或空白之后，xxx 里没有空白。 */
export function detectSlash(text: string, caret: number): SlashMatch | null {
  const m = /(^|\s)\/(\S*)$/.exec(text.slice(0, caret));
  if (!m) return null;
  return { query: m[2], from: caret - m[2].length - 1, to: caret };
}

export function filterActions(actions: QuickAction[], query: string): QuickAction[] {
  const q = query.trim().toLowerCase();
  const active = actions.filter((a) => a.status === 'active');
  return q ? active.filter((a) => a.name.toLowerCase().includes(q) || matchesPinyin(a.name, q) || a.description.toLowerCase().includes(q)) : active;
}

export function useQuickActionSlash(spaceId: string, issueId: string) {
  const { t } = useTranslation('teamQuickActions');
  const { actions } = useQuickActions(spaceId);

  const candidates = useCallback((query: string) => filterActions(actions, query), [actions]);

  const pick = useCallback(
    async (action: QuickAction, text: string, match: SlashMatch): Promise<{ text: string; caret: number } | null> => {
      try {
        const { content } = await teamApi.post<{ content: string }>(runPath(issueId, action.id, 'render'));
        return { text: text.slice(0, match.from) + content + text.slice(match.to), caret: match.from + content.length };
      } catch (error) {
        toast.error(quickActionErrorText(t, error));
        return null;
      }
    },
    [issueId, t],
  );

  return useMemo(() => ({ actions, detect: detectSlash, candidates, pick }), [actions, candidates, pick]);
}
