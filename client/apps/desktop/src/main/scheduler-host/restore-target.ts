// Modified by the Kwork project.
import type { SessionRowSnapshot } from '../localDb/ipc/sessions.js';

/**
 * Review 任务和 Orca worker 的归档由各自流程管理:定时输入不替用户恢复,
 * 仍按原规则退役。普通任务归档后,定时输入像用户发消息一样先恢复原任务。
 */
export function isManagedScheduledTarget(
  target: Pick<SessionRowSnapshot, 'source' | 'orcaRole'>,
): boolean {
  return target.source === 'review' || target.orcaRole === 'worker';
}
