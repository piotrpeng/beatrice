/**
 * 对话窗的 key 工厂和 queryOptions（照 Multica packages/core/chat/queries.ts：消息一份缓存，按对话分）。
 *
 * - 消息 `["chat","messages",chatId]`：`{ messages, cursor }`，最新一页在前面取，往上翻一页就把更早的并到头部；
 *   重取只换最新这一页，翻出来的更早消息和它的游标留着（`mergeNewestPage`，挂在 structuralSharing 上，setQueryData 也走它）
 * - 对话自己的在跑 / 排队 `["chat","pending",chatId]`、待恢复的输入 `["chat","restores",chatId]`
 * - key 第二位是 "messages" / "pending" / "restores"，不会和 `["chat", spaceId, ...]` 的空间级缓存相撞
 * 实时更新见 `chatSync.ts`。
 */
import { queryOptions, replaceEqualDeep } from '@tanstack/react-query';

import { chatApi, type ChatPending } from '../chat/model';
import { chatDetailKeys, type ChatMessagesData } from './chatKeys';

export { chatDetailKeys, type ChatMessagesData } from './chatKeys';

/** 刚取到的最新一页并进缓存：页首已经在缓存里（并且不是第一条）就只换它之后的部分，更早的和游标留着 */
export function mergeNewestPage(old: ChatMessagesData | undefined, next: ChatMessagesData): ChatMessagesData {
  if (!old || !next.messages.length) return next;
  const at = old.messages.findIndex((m) => m.id === next.messages[0].id);
  if (at <= 0) return next;
  return { messages: [...old.messages.slice(0, at), ...next.messages], cursor: old.cursor };
}

export const chatMessagesOptions = (chatId: string) =>
  queryOptions({
    queryKey: chatDetailKeys.messages(chatId),
    queryFn: async (): Promise<ChatMessagesData> => {
      const page = await chatApi.messages(chatId);
      return { messages: page.messages, cursor: page.has_more ? page.next_cursor : null };
    },
    // 内容没变的消息沿用旧对象，气泡的 memo 才挡得住整串重画
    structuralSharing: (old, next) => replaceEqualDeep(old, mergeNewestPage(old as ChatMessagesData | undefined, next as ChatMessagesData)),
    enabled: !!chatId,
  });

export const chatPendingOptions = (chatId: string) =>
  queryOptions({
    queryKey: chatDetailKeys.pending(chatId),
    queryFn: () => chatApi.pending(chatId),
    enabled: !!chatId,
  });

export const chatRestoresOptions = (chatId: string) =>
  queryOptions({
    queryKey: chatDetailKeys.restores(chatId),
    queryFn: async () => {
      const res = await chatApi.draftRestores(chatId);
      return Array.isArray(res?.restores) ? res.restores : [];
    },
    // 取消 / 断线期间服务端留下的记录：每次打开都问一次
    staleTime: 0,
    enabled: !!chatId,
  });

export type { ChatPending };
