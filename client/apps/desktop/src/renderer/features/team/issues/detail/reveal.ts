/**
 * 任务详情里「做完一个动作，结果落在视口外」时把结果带进视口（comments / 回复 / 重试 / 唤醒 / 快捷操作）。
 * 靠 DOM 标记找目标（讨论 `data-thread`、时间线末尾 `data-timeline-end`），右栏按钮和时间线里的按钮都能直接调；
 * 吸底评论框（`data-comment-dock` 且 `data-sticky`）盖住的高度会让出来。
 */
import { revealBottom } from '../../components/scrollFollow';

let cancel: (() => void) | null = null;

const dockInset = () => document.querySelector<HTMLElement>('[data-comment-dock][data-sticky]')?.offsetHeight ?? 0;

function run(find: () => HTMLElement | null, afterGrowth: boolean) {
  cancel?.();
  cancel = revealBottom(find, dockInset, afterGrowth);
}

/** 新发出的评论 / 回复已并进时间线：把它所在的讨论带进视口；时间线是虚拟列表，讨论还没画出来时先带到时间线末尾，画出来后逐帧对齐 */
export const revealThread = (rootId: string) =>
  run(
    () =>
      [...document.querySelectorAll<HTMLElement>('[data-thread]')].find((x) => x.dataset.thread === rootId) ??
      document.querySelector<HTMLElement>('[data-timeline-end]'),
    false,
  );

/** 动作的结果（新运行、新评论卡）要等服务端事件才出现在时间线末尾：长出来了再带进视口 */
export const revealTimelineEnd = () => run(() => document.querySelector<HTMLElement>('[data-timeline-end]'), true);

/** 重试：新运行落在触发它的评论那一讨论里，没有触发评论（指派、唤醒、定时）就在时间线末尾 */
export function revealRetry(triggerCommentId?: string | null) {
  const thread = triggerCommentId
    ? [...document.querySelectorAll<HTMLElement>('[data-comment-id]')].find((x) => x.dataset.commentId === triggerCommentId)?.closest<HTMLElement>('[data-thread]')
    : null;
  run(() => (thread?.isConnected ? thread : document.querySelector<HTMLElement>('[data-timeline-end]')), true);
}
