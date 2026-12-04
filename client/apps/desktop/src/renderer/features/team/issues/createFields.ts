/**
 * 新建任务对话框工具栏上常驻哪些字段（照 Multica issue-create-settings-store）：手动创建和「用数字员工创建」各一份，
 * 存在这台电脑上、每个团队空间各一份（项目、标签各空间不同）。没勾的字段收进对话框的「⋯」菜单，有值时照样显示，所以隐藏不会丢东西。
 * 没设置过时手动创建是全部字段、数字员工创建是项目 / 优先级 / 截止日期。
 * 入口在团队空间设置「个人 · 偏好设置」。
 */
import { useSyncExternalStore } from 'react';

export type ManualCreateField = 'status' | 'priority' | 'assignee' | 'labels' | 'project' | 'due_date' | 'start_date';
export type QuickCreateField = 'project' | 'priority' | 'due_date';
export type CreateFieldMode = 'manual' | 'quick';

/** 设置页逐行显示的顺序，也是写进存储前的规范顺序 */
export const MANUAL_CREATE_FIELDS: ManualCreateField[] = ['status', 'priority', 'assignee', 'labels', 'project', 'due_date', 'start_date'];
export const QUICK_CREATE_FIELDS: QuickCreateField[] = ['project', 'priority', 'due_date'];

export interface CreateFields {
  manual: ManualCreateField[];
  quick: QuickCreateField[];
}

const ALL: Record<CreateFieldMode, readonly string[]> = { manual: MANUAL_CREATE_FIELDS, quick: QUICK_CREATE_FIELDS };
const DEFAULTS: CreateFields = { manual: MANUAL_CREATE_FIELDS, quick: QUICK_CREATE_FIELDS };
const key = (spaceId: string) => `kwork.team.createFields.${spaceId}`;

const cache = new Map<string, CreateFields>();
const listeners = new Set<() => void>();

/** 只认已知字段，按规范顺序排；存的不是数组就用默认 */
function pick<F extends string>(raw: unknown, all: readonly F[], fallback: readonly F[]): F[] {
  return Array.isArray(raw) ? all.filter((f) => raw.includes(f)) : [...fallback];
}

function read(spaceId: string): CreateFields {
  let hit = cache.get(spaceId);
  if (!hit) {
    let raw: Partial<Record<CreateFieldMode, unknown>> = {};
    try {
      raw = JSON.parse(localStorage.getItem(key(spaceId)) || '{}') ?? {};
    } catch {
      /* 读不了就用默认 */
    }
    hit = { manual: pick(raw.manual, MANUAL_CREATE_FIELDS, DEFAULTS.manual), quick: pick(raw.quick, QUICK_CREATE_FIELDS, DEFAULTS.quick) };
    cache.set(spaceId, hit);
  }
  return hit;
}

export function setCreateFieldVisible(spaceId: string, mode: CreateFieldMode, field: string, visible: boolean): void {
  const cur = read(spaceId);
  const next = { ...cur, [mode]: ALL[mode].filter((f) => (f === field ? visible : (cur[mode] as string[]).includes(f))) } as CreateFields;
  cache.set(spaceId, next);
  try {
    localStorage.setItem(key(spaceId), JSON.stringify(next));
  } catch {
    /* 存不了就只在本次生效 */
  }
  listeners.forEach((fn) => fn());
}

export function useCreateFields(spaceId: string): CreateFields {
  return useSyncExternalStore((fn) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }, () => read(spaceId));
}

/** 测试用：丢掉内存缓存，下次从 localStorage 重读。 */
export function resetCreateFieldsForTest(): void {
  cache.clear();
}
