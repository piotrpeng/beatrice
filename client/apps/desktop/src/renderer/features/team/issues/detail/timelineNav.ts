/**
 * 时间线虚拟化后，要跳的评论 / 运行块可能没挂在 DOM 里：Timeline 挂上时按任务登记跳转，
 * 小地图、头部「N 个数字员工工作中」在 DOM 里找不到锚点时调它（照 Multica：按索引 scrollToIndex，让 Virtuoso 把那一段画出来）。
 */
import { LOCATE_FLASH_MS, motionEase, teamScrollBehavior } from '../../components/motion';

interface TimelineNav {
  comment: (commentId: string) => void;
  /** 跳到这次运行在时间线里的运行块；这次运行不显示在时间线时回 false。 */
  run: (runId: string, flash?: boolean) => boolean;
}

const navs = new Map<string, TimelineNav>();

export function registerTimelineNav(issueId: string, nav: TimelineNav): () => void {
  navs.set(issueId, nav);
  return () => {
    if (navs.get(issueId) === nav) navs.delete(issueId);
  };
}

export const jumpToTimelineComment = (issueId: string, commentId: string) => navs.get(issueId)?.comment(commentId);

export const jumpToTimelineRun = (issueId: string, runId: string, flash = true): boolean =>
  navs.get(issueId)?.run(runId, flash) ?? false;

/** 落到一个运行块：滚到视口中间，描边闪一下（照 Multica jumpToRun 的高亮） */
export function landOnRun(el: HTMLElement): void {
  el.scrollIntoView({ block: 'center', behavior: teamScrollBehavior() });
  el.animate?.([{ boxShadow: '0 0 0 2px var(--accent-cta-bg)' }, { boxShadow: '0 0 0 2px transparent' }],
    { duration: LOCATE_FLASH_MS, easing: motionEase('ease-out') });
}

/** 头部「N 个数字员工工作中」点到某次运行：已挂在 DOM 里就直接落过去，否则让时间线滚过去画出来；时间线里没有它时回 false */
export function jumpToRun(issueId: string, runId: string): boolean {
  const el = [...document.querySelectorAll<HTMLElement>('[data-inline-run]')].find((x) => x.dataset.inlineRun === runId);
  if (el) {
    landOnRun(el);
    return true;
  }
  return jumpToTimelineRun(issueId, runId);
}
