/**
 * taskTagFilter — 侧栏「按标签筛选」的选中态。
 *
 * 独立于 useSidebarFilter 的 status/projects/vendor 三维:标签筛选跨项目生效
 * (只看会话是否打了这个标签,不管它属于哪个项目),选中后与项目/状态筛选取交集。
 * 本机持久化,不同步 Server、不跨窗口同步(同一账号的多个窗口各自筛)。
 */
const STORAGE_KEY = 'ccAgent.sidebar.taskTagFilter.v1';

function readStorage(): string | null {
  try {
    return window.localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

let selectedTagId: string | null = readStorage();
const listeners = new Set<() => void>();

export function getSelectedTaskTagFilter(): string | null {
  return selectedTagId;
}

export function setSelectedTaskTagFilter(tagId: string | null): void {
  if (selectedTagId === tagId) return;
  selectedTagId = tagId;
  try {
    if (tagId) window.localStorage.setItem(STORAGE_KEY, tagId);
    else window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // 存储不可用(隐私模式等)不影响本次会话内的筛选。
  }
  for (const listener of listeners) listener();
}

export function subscribeTaskTagFilter(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
