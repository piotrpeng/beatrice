/**
 * 新建任务对话框没提交的草稿：每个团队空间一份，手动 / 数字员工两种模式共用（只在内存里，重启客户端就没了）。
 * 可订阅：侧栏「新建任务」据此在有草稿时亮小圆点（照 Multica DraftDot）。
 */
import { useSyncExternalStore } from 'react';

import type { UploadedBlob } from './attachments';
import type { IssueDraft } from './CreateIssueDialog';

/** savedAt 是最后一次改动的时间 */
export interface SpaceDraft {
  manual: IssueDraft | null;
  pickedAssignee?: string;
  prompt: string;
  /** 已上传的附件（含正文里嵌的图），两种模式共用一池；恢复草稿后创建，图才绑得到新任务 */
  files: UploadedBlob[];
  savedAt: number;
}

const map = new Map<string, SpaceDraft>();
const listeners = new Set<() => void>();
// 下一个微任务再通知：save 常在 setState 的更新函数里调，那时同步通知会在渲染中去更新别的组件
const notify = () => queueMicrotask(() => listeners.forEach((fn) => fn()));

export const manualWords = (d: IssueDraft | null | undefined) => !!(d?.title.trim() || d?.description.trim());
/** 写了字才算草稿：只改过状态之类的不算 */
export const hasWords = (d: SpaceDraft | undefined) => !!(d && (manualWords(d.manual) || d.prompt.trim()));

export const issueDrafts = {
  get: (spaceId: string) => map.get(spaceId),
  save(spaceId: string, patch: Partial<Omit<SpaceDraft, 'savedAt'>>) {
    map.set(spaceId, { manual: null, prompt: '', files: [], ...map.get(spaceId), ...patch, savedAt: Date.now() });
    notify();
  },
  delete(spaceId: string) {
    if (map.delete(spaceId)) notify();
  },
  clearAll() {
    if (map.size === 0) return;
    map.clear();
    notify();
  },
  subscribe(fn: () => void) {
    listeners.add(fn);
    return () => void listeners.delete(fn);
  },
};

export function useHasIssueDraft(spaceId: string): boolean {
  return useSyncExternalStore(issueDrafts.subscribe, () => hasWords(map.get(spaceId)));
}
