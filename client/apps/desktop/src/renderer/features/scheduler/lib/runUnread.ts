// Modified by the Kwork project.
import type { ScheduleRun } from '@cindy/maker-scheduler';

type RunUnreadFields = Pick<ScheduleRun, 'readAt' | 'status'>;

export function isFailedScheduleRun(run: Pick<ScheduleRun, 'status'>): boolean {
  return run.status === 'failed' || run.status === 'interrupted';
}

/**
 * 仍未恢复的失败：之后的成功（或前置检查类失败之后的健康检查）已证实恢复的失败，
 * 只留在运行历史里，不再亮红点、不再挂失败提示。failureRecovered 由 main 侧
 * 侧栏索引按同一自动化的后续运行算好。
 */
export function isActiveFailedScheduleRun(
  run: Pick<ScheduleRun, 'status'> & { failureRecovered?: boolean },
): boolean {
  return isFailedScheduleRun(run) && run.failureRecovered !== true;
}

export function isUnreadFailedScheduleRun(run: RunUnreadFields): boolean {
  return !run.readAt && isFailedScheduleRun(run);
}

export function isUnreadScheduleRun(run: RunUnreadFields): boolean {
  return (
    !run.readAt &&
    (run.status === 'success' || run.status === 'failed' || run.status === 'interrupted')
  );
}
