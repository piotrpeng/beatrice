import { commentDrafts, draftKeys } from '../comments/drafts';

/**
 * 在「对话」页的新对话草稿最前面写上 `lead`（已经写在开头就不重复），原来没发出的字接在后面；
 * 调用方随后进对话页，由用户决定发不发。命令面板「问数字员工」、任务页空态「用对话拆解需求」共用。
 */
export function prefillNewChat(spaceId: string, lead: string): void {
  const key = draftKeys.chat(spaceId, 'new');
  const rest = commentDrafts.get(key).content;
  commentDrafts.setContent(key, !rest.trim() ? `${lead}\n\n` : rest.startsWith(lead) ? rest : `${lead}\n\n${rest}`);
}
