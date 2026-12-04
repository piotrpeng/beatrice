import { describe, expect, it } from 'vitest';

import type { UnifiedCommand } from '@/lib/slashCommands';
import {
  addSideChatComposerCommand,
  isSideChatComposerCommandText,
} from '../sideChatComposerCommand';

const realSide: UnifiedCommand = {
  kind: 'project',
  name: 'side',
  description: '会话侧真实存在的同名命令',
} as unknown as UnifiedCommand;

describe('addSideChatComposerCommand', () => {
  it('可用时插到候选列表最前面', () => {
    const out = addSideChatComposerCommand([], '开一条辅助对话');
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ kind: 'desktop', name: 'side' });
  });

  it('不可用（草稿页没有会话）时不插', () => {
    expect(addSideChatComposerCommand([], null)).toHaveLength(0);
  });

  it('会话侧已有同名命令时让位，不覆盖真命令', () => {
    const out = addSideChatComposerCommand([realSide], '开一条辅助对话');
    expect(out).toEqual([realSide]);
  });
});

describe('isSideChatComposerCommandText', () => {
  it('整条输入就是 /side 才算命令', () => {
    expect(isSideChatComposerCommandText('/side', true, [])).toBe(true);
    expect(isSideChatComposerCommandText('  /SIDE  ', true, [])).toBe(true);
    expect(isSideChatComposerCommandText('/side 帮我看看', true, [])).toBe(false);
    expect(isSideChatComposerCommandText('聊聊 /side', true, [])).toBe(false);
  });

  it('不可用、或命令还没加载完时不认', () => {
    expect(isSideChatComposerCommandText('/side', false, [])).toBe(false);
    expect(isSideChatComposerCommandText('/side', true, null)).toBe(false);
  });

  it('会话侧有真 /side 命令时交给它，不本地消费', () => {
    expect(isSideChatComposerCommandText('/side', true, [realSide])).toBe(false);
  });
});
