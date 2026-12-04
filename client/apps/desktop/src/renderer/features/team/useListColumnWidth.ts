import { useHorizontalResize } from '@/hooks/useHorizontalResize';

/**
 * 团队模式「列表栏」（收件箱、对话）共用一个宽度，拖一处两处一起变，照 Multica 的 list 档。
 * 主导航宽度仍是 useSidebarResize（与 Solo 共用），设置二级菜单跟它走。
 */
const LIST_WIDTH_KEY = 'team.listWidth';
/** 旧版各页各存一份的 key，首次读取时并入 LIST_WIDTH_KEY 后删掉 */
const LEGACY_KEYS = ['team.inbox.listWidth', 'team.chat.listWidth'];

const LIST_WIDTH = { storageKey: LIST_WIDTH_KEY, defaultWidth: 320, minWidth: 280, maxWidth: 480 };

function migrateLegacyListWidth() {
  try {
    if (localStorage.getItem(LIST_WIDTH_KEY) === null) {
      // 收件箱原默认 360，优先沿用它的存档；都没有就走默认
      const legacy = LEGACY_KEYS.map((k) => localStorage.getItem(k)).find((v) => v !== null);
      if (legacy !== undefined && legacy !== null) localStorage.setItem(LIST_WIDTH_KEY, legacy);
    }
    LEGACY_KEYS.forEach((k) => localStorage.removeItem(k));
  } catch {
    // localStorage 不可用就用默认宽度
  }
}

export function useListColumnWidth() {
  migrateLegacyListWidth();
  return useHorizontalResize(LIST_WIDTH);
}
