/**
 * 侧栏「对话」的未读数（照 Multica countUnreadChatMessages）：我的进行中对话里未读的数字员工回复总数。
 * 正在看的那个对话不算（对话页自己会把它标已读，不扣的话数字会闪一下又没了）。
 * 服务端只给聚合（`GET /spaces/{id}/chats/unread-count`），`chat:*` 事件由实时同步失效这份缓存。
 */
import { useQuery } from '@tanstack/react-query';

import { teamQueryClient } from '../query/client';
import { chatUnreadOptions } from '../query/queries';

export function useChatUnread(spaceId: string, viewingChatId: string | null): number {
  const unread = useQuery(chatUnreadOptions(spaceId), teamQueryClient).data;
  if (!unread) return 0;
  return Math.max(0, unread.count - (viewingChatId ? (unread.by_chat[viewingChatId] ?? 0) : 0));
}
