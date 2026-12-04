/** 对话缓存的 key 和形状。单独成文件：实时同步（realtime → chatSync）只要它，不能顺带把 chat/model 拖进 `query/` 的加载链。 */
import type { ChatMessage } from '../chat/model';

export const chatDetailKeys = {
  messages: (chatId: string) => ['chat', 'messages', chatId] as const,
  pending: (chatId: string) => ['chat', 'pending', chatId] as const,
  restores: (chatId: string) => ['chat', 'restores', chatId] as const,
  wakeups: (chatId: string) => ['chat', 'wakeups', chatId] as const,
};

export interface ChatMessagesData {
  messages: ChatMessage[];
  /** 更早一页的游标；翻完了是 null */
  cursor: string | null;
}
