/**
 * 从主任务分叉出的辅助对话首启时,Claude CLI 会扫继承来的转录,把主任务还在跑的
 * 后台命令当成孤儿报 stopped(task_notification 只带 task_id + tool_use_id,不带
 * task_type)。这些任务的父调用不在辅助对话里,不能变成无名的「Subagent 任务」卡。
 */

import { describe, expect, it } from 'vitest';
import { buildRenderItems } from '../components/chat/MessageStream';
import type { AgentTaskUpdate, ChatMessage } from '@/lib/makerChatStore';

const user: ChatMessage = { clientId: 'u1', role: 'user', content: '放我本地' };

const inherited = (taskId: string, provider: AgentTaskUpdate['provider'] = 'claude-code'): AgentTaskUpdate => ({
  provider,
  taskId,
  parentToolUseId: `toolu-host-${taskId}`,
  status: 'stopped',
  createdAt: '2026-11-11T07:43:38.000Z',
  updatedAt: '2026-11-11T07:43:38.000Z',
});

const taskCards = (messages: ChatMessage[], updates: AgentTaskUpdate[], historyWindowIncomplete = false) =>
  buildRenderItems(
    messages,
    new Map(updates.map((u) => [u.taskId, u])),
    undefined,
    { historyWindowIncomplete },
  ).items.filter((i) => i.type === 'agent_task');

describe('继承来的任务不出卡', () => {
  it('Claude 任务的父调用不在本会话、又没带类型:不出卡', () => {
    expect(taskCards([user], [inherited('bbsf1gn4m'), inherited('bcxyqgdz8')])).toHaveLength(0);
  });

  it('父调用就在本会话:照常出卡', () => {
    const agentCall: ChatMessage = {
      clientId: 'a1',
      role: 'tool_use',
      content: '',
      toolUseId: 'toolu-host-t1',
      toolName: 'Agent',
      toolInput: { description: '查调用点', prompt: 'x' },
    };
    expect(taskCards([user, agentCall], [inherited('t1')])).toHaveLength(1);
  });

  it('历史没加载全时父调用可能还没翻到:不丢', () => {
    expect(taskCards([user], [inherited('t1')], true)).toHaveLength(1);
  });

  it('Codex 的父 id 是 collab item、不是工具调用行:不受影响', () => {
    expect(taskCards([user], [inherited('c1', 'codex')])).toHaveLength(1);
  });
});
