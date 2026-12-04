import { isDialogueWorkdir } from '@cindy/maker-shared/dialogue-workdir';

import type { Session } from '@/lib/ccAgent.types';

/**
 * 会话是不是「对话」(而非用户项目下的任务):由工作目录推出 —— 无目录、AWB `default`、
 * 本机老对话的托管目录(需要会话 id 才认得出);或侧边栏把隐藏项目的任务按对话呈现。
 */
export function isDialogueSession(
  session: Pick<Session, 'id' | 'workingDir' | 'sidebarAsDialogue'>,
): boolean {
  return session.sidebarAsDialogue === true || isDialogueWorkdir(session.workingDir, session.id);
}
