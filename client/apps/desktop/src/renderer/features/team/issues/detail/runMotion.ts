/**
 * 时间线里执行卡片（InlineRunBlock）的浮现动效（照 Multica use-run-comment-motion）：
 * 进页面时已有的卡片不动；这次会话里新到的一张浮上来一次，同一张卡片状态变了只闪状态那一小块。
 * 时间线是虚拟列表，行第一次挂载（含滚回来重新挂载）永远不动，只有已挂着的卡片观察到变化才动。
 */
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { reveal } from '../../components/motion';
import type { TeamRun } from '../types';

const EMPTY_IDS: ReadonlySet<string> = new Set();

/** 这次会话里新到的运行 id（Timeline 提供，InlineRunBlock 读） */
export const NewRunIdsContext = createContext<ReadonlySet<string>>(EMPTY_IDS);

/** 首批数据记为已知，之后新增的运行 id 才算新到；换任务重新记。runs 为 undefined = 还没取回来 */
export function useNewRunIds(
  issueId: string,
  runs: readonly Pick<TeamRun, 'id'>[] | undefined,
): ReadonlySet<string> {
  const known = useRef<{ issueId: string; ids: Set<string> } | null>(null);
  const [arrivals, setArrivals] = useState<{ issueId: string; ids: ReadonlySet<string> }>({
    issueId,
    ids: EMPTY_IDS,
  });
  useEffect(() => {
    if (!runs) return;
    if (!known.current || known.current.issueId !== issueId) {
      known.current = { issueId, ids: new Set(runs.map((r) => r.id)) };
      setArrivals((prev) => (prev.ids === EMPTY_IDS ? prev : { issueId, ids: EMPTY_IDS }));
      return;
    }
    const seen = known.current.ids;
    const added = runs.filter((r) => !seen.has(r.id));
    if (!added.length) return;
    for (const r of added) seen.add(r.id);
    setArrivals((prev) => ({
      issueId,
      ids: new Set([
        ...(prev.issueId === issueId ? prev.ids : EMPTY_IDS),
        ...added.map((r) => r.id),
      ]),
    }));
  }, [issueId, runs]);
  return arrivals.issueId === issueId ? arrivals.ids : EMPTY_IDS;
}

/**
 * 卡片根节点的 ref：新到那一刻 `reveal(根, 'fast', 4)`；状态变了 `reveal([data-run-status], 'instant')`。
 * 只在已挂载的卡片上观察到变化才动，所以首次挂载（虚拟行滚回来）不会触发。
 */
export function useRunCardMotion(runId: string, status: string) {
  const entering = useContext(NewRunIdsContext).has(runId);
  const ref = useRef<HTMLElement>(null);
  const prev = useRef({ entering, status });
  useLayoutEffect(() => {
    const before = prev.current;
    prev.current = { entering, status };
    let animation: Animation | undefined;
    if (entering && !before.entering) animation = reveal(ref.current, 'fast', 4);
    else if (status !== before.status)
      animation = reveal(ref.current?.querySelector('[data-run-status]'), 'instant');
    return () => animation?.cancel();
  }, [entering, status]);
  return ref;
}
