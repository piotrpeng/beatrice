/**
 * 子代理的 tool_use 与主 agent 正在流的文本交错进同一条事件流时,不能把主 agent 的
 * 一句话切成两个气泡;主 agent 自己的 tool_use 仍然是消息边界。纯 reducer,node env。
 */

import { describe, it, expect } from 'vitest';

import { handleStreamEvent, EMPTY_SESSION_STATE } from '@/lib/makerChatStore';

function textDelta(text: string, persistId?: string): CCAgentStreamEvent {
  return { type: 'text', data: { text, isFinal: false }, persistId } as CCAgentStreamEvent;
}

function toolUse(toolUseId: string, parentUuid?: string): CCAgentStreamEvent {
  return {
    type: 'tool_use',
    data: { toolUseId, toolName: 'Bash', input: { command: 'ls' } },
    persistId: `row-${toolUseId}`,
    ...(parentUuid ? { agentMeta: { parentUuid } } : {}),
  } as unknown as CCAgentStreamEvent;
}

const assistantTexts = (state: ReturnType<typeof handleStreamEvent>) =>
  state.messages.filter((m) => m.role === 'assistant').map((m) => m.content);

describe('tool_use 对在飞主流文本的边界语义', () => {
  it('子代理 tool_use 夹在主 agent 文本中间,主文本仍是一个气泡', () => {
    let s = handleStreamEvent(EMPTY_SESSION_STATE, textDelta('已回来 2 组共', 'p1'));
    s = handleStreamEvent(s, toolUse('toolu_child1', 'toolu_parent1'));
    s = handleStreamEvent(s, textDelta(' 17 条，还有 6 组在跑。'));

    expect(assistantTexts(s)).toEqual(['已回来 2 组共 17 条，还有 6 组在跑。']);
    expect(s.messages.some((m) => m.role === 'tool_use' && m.toolUseId === 'toolu_child1')).toBe(true);
  });

  it('主 agent 自己的 tool_use 仍然收口在飞文本,之后的文本另起气泡', () => {
    let s = handleStreamEvent(EMPTY_SESSION_STATE, textDelta('先看一下', 'p1'));
    s = handleStreamEvent(s, toolUse('toolu_main1'));
    s = handleStreamEvent(s, textDelta('看完了', 'p2'));

    expect(assistantTexts(s)).toEqual(['先看一下', '看完了']);
  });
});
