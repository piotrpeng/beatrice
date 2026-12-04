/**
 * 归档前的自动化提醒:绑定的自动化仍会运行,并像用户发送消息一样恢复原任务,归档入口据此
 * 升级到确认弹窗,让用户先知道。读本机
 * schedulesStore(调度器跑在桌面,AWB / SSH 任务的绑定也在这里);读取失败按「无绑定」处理。
 */
// Modified by the Kwork project.
import type { Schedule } from '@cindy/maker-scheduler';
import type { TFunction } from 'i18next';

import { buildBindingMap } from './scheduleSessionBinding';
import { schedulesStore } from './schedulesStore';

export interface ArchiveTarget {
  id: string;
  /** device-link 远程任务的绑定不在本机,按无绑定处理。 */
  deviceLinkDeviceId?: string | null;
}

/** 冷启动且缓存未就绪时,最多等这么久;超时按「无绑定」处理,不让普通任务的归档卡在列表请求上。 */
export const COLD_SCHEDULE_LOAD_WAIT_MS = 1500;

/**
 * 缓存存在且没有刷新在途时直接用(侧栏行常驻订阅,通常已就绪);缓存缺失,或有刷新在途
 * (缓存可能刚被创建 / 恢复 / 改绑作废)时,有限等待那次请求,超时退回已有缓存(没有则当无绑定)。
 */
async function readLocalSchedules() {
  const cached = schedulesStore.getSnapshot();
  const pending = schedulesStore.pendingRefresh() ?? (cached ? null : schedulesStore.ensure());
  if (!pending) return cached;
  const timeout = new Promise<Schedule[] | null>((resolve) =>
    setTimeout(() => resolve(cached), COLD_SCHEDULE_LOAD_WAIT_MS),
  );
  return Promise.race([pending.catch(() => cached), timeout]);
}

/** 每个任务绑定的 active 自动化名称;包含持续任务,没有的任务不出现在结果里。 */
export async function loadActiveBoundScheduleNames(
  targets: readonly ArchiveTarget[],
): Promise<Map<string, string[]>> {
  const localTargets = targets.filter((target) => !target.deviceLinkDeviceId);
  const result = new Map<string, string[]>();
  if (localTargets.length === 0) return result;
  const bindingMap = buildBindingMap(await readLocalSchedules());
  for (const target of localTargets) {
    const names = (bindingMap.get(target.id) ?? [])
      .filter((schedule) => schedule.status === 'active')
      .map((schedule) => schedule.name);
    if (names.length > 0) result.set(target.id, names);
  }
  return result;
}

/** 单个任务的提醒句;无绑定时返回空串。 */
export function archiveScheduleWarning(t: TFunction, names: readonly string[]): string {
  if (names.length === 0) return '';
  return t('ccAgent.sidebar.confirmArchive.scheduleWarning', {
    count: names.length,
    names: names
      .map((name) => t('ccAgent.sidebar.confirmArchive.scheduleName', { name }))
      .join(t('ccAgent.sidebar.confirmArchive.scheduleNameSeparator')),
  });
}

/** 批量归档的提醒句:绑定了 active 自动化的任务数;为 0 时返回空串。 */
export async function archiveScheduleWarningMany(
  t: TFunction,
  targets: readonly ArchiveTarget[],
): Promise<string> {
  const count = (await loadActiveBoundScheduleNames(targets)).size;
  return count > 0 ? t('ccAgent.sidebar.confirmArchive.scheduleWarningMany', { count }) : '';
}

/** 单个任务归档确认的完整说明:基础句 + worktree 警告 + 自动化提醒。 */
export function archiveConfirmDescription(
  t: TFunction,
  { dirtyWorktree, scheduleNames }: { dirtyWorktree: boolean; scheduleNames: readonly string[] },
): string {
  return [
    t('ccAgent.sidebar.confirmArchive.description'),
    dirtyWorktree ? t('ccAgent.sidebar.confirmArchive.dirtyWorktreeWarning') : '',
    archiveScheduleWarning(t, scheduleNames),
  ]
    .filter(Boolean)
    .join(' ');
}
