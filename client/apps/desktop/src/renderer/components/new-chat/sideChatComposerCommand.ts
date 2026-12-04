/**
 * `/side` —— 开一条辅助对话的输入框本地命令。
 *
 * 与 `/plan` 同构:它不发给模型,由桌面自己消费。区别是 `/plan` 切的是一个模式、
 * 要把草稿留住,`/side` 只是触发一次动作,消费完把输入框清空即可。
 */

import type { Transaction } from '@tiptap/pm/state';

import type { UnifiedCommand } from '@/lib/slashCommands';

const SIDE_CHAT_COMPOSER_COMMAND = 'side';

/** 把 `/side` 塞进候选列表。会话侧已有同名命令时让位,不覆盖真命令。 */
export function addSideChatComposerCommand(
  commands: UnifiedCommand[],
  description: string | null,
): UnifiedCommand[] {
  if (
    !description ||
    commands.some((command) => command.name.toLowerCase() === SIDE_CHAT_COMPOSER_COMMAND)
  ) {
    return commands;
  }
  return [
    {
      kind: 'desktop',
      name: SIDE_CHAT_COMPOSER_COMMAND,
      description,
    },
    ...commands,
  ];
}

/** 用户从命令面板选中 `/side`:删掉输入的命令文本,交由调用方执行动作。 */
export function consumeSideChatComposerCommand(
  tr: Transaction,
  from: number,
  to: number,
  command: UnifiedCommand,
  available: boolean,
): boolean {
  if (!available || command.kind !== 'desktop') return false;
  if (command.name.toLowerCase() !== SIDE_CHAT_COMPOSER_COMMAND) return false;
  tr.delete(from, to);
  return true;
}

/** 用户直接敲 `/side` 然后回车:按下发送时识别,不把它当正文发出去。 */
export function isSideChatComposerCommandText(
  text: string,
  available: boolean,
  commands: readonly UnifiedCommand[] | null,
): boolean {
  return (
    available &&
    commands !== null &&
    !commands.some((command) => command.name.toLowerCase() === SIDE_CHAT_COMPOSER_COMMAND) &&
    text.trim().toLowerCase() === `/${SIDE_CHAT_COMPOSER_COMMAND}`
  );
}
