import { isDialogueWorkdir } from '@cindy/maker-shared/dialogue-workdir';

const IM_MANAGED_DIR = /[/\\]im-working-dir[/\\][^/\\]+[/\\]?$/;

/**
 * IM 会话是否「对话」:通用对话目录判据,加上渠道托管目录 `…/im-working-dir/<leaf>`。
 * `/project` 切进项目目录的会话不在其中。
 */
export function isImDialogueWorkdir(
  workingDir: string | null | undefined,
  sessionId?: string | null,
): boolean {
  return isDialogueWorkdir(workingDir, sessionId) || IM_MANAGED_DIR.test((workingDir ?? '').trim());
}
