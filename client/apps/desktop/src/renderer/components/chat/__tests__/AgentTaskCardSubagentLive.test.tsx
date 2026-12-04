// @vitest-environment jsdom
//
// Codex 子代理卡与 Claude 子代理卡的形态一致性回归。
//
// Cindy 的子代理 UI 只有一张卡(AgentTaskCard):Claude 靠 SDK 的 task_progress 驱动,
// Codex 此前没有数据源、只能渲染一句「已启动」就地收口。补上子线程实时事件后,两者必须
// 长得一样 —— 同样的 provider·状态·tokens·工具调用数·耗时,且 codex 不多出冗余文案。
// Modified by the Kwork project.

import { fireEvent, render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

const reach = vi.hoisted(() => ({ on: false }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) =>
      vars && Object.keys(vars).length > 0 ? `${key}:${JSON.stringify(vars)}` : key,
  }),
}));

vi.mock('@/lib/makerTransport', () => ({
  getWorkflowProgressFor: vi.fn(async () => null),
  isRemoteSessionSticky: () => false,
}));

vi.mock('@/features/right-sidebar/lib/openBackgroundTasksTab', () => ({
  openBackgroundTasksTab: vi.fn(),
}));

vi.mock('@/features/right-sidebar/plugins/background-tasks/listSessionTasks', () => ({
  extractWorkflowTaskId: () => undefined,
}));

vi.mock('@/features/right-sidebar/plugins/background-tasks/WorkflowAgentStrip', () => ({
  WorkflowAgentStrip: () => null,
}));

vi.mock('@/features/cc-agent/embeddedSessionNavigation', () => ({
  useSidebarPanelReachable: () => reach.on,
}));

vi.mock('@/features/right-sidebar/lib/openSubagentsTab', () => ({
  openSubagentsTab: vi.fn(async () => {}),
}));

vi.mock('@/lib/modelShortLabel', () => ({
  formatModelShortLabel: (model?: string | null) => model ?? undefined,
}));

import { openSubagentsTab } from '@/features/right-sidebar/lib/openSubagentsTab';
import { AgentTaskCard } from '../AgentTaskCard';
import type { AgentTaskUpdate, ChatMessage } from '@/hooks/useCCAgentChat';

function spawnToolCall(): ChatMessage {
  return {
    clientId: 'c1',
    role: 'tool_use',
    content: '',
    toolUseId: 'spawn-1',
    toolName: 'collab:spawn',
    toolInput: { name: '/root/scout', agentThreadId: 't-2' },
  } as unknown as ChatMessage;
}

const liveCodexUpdate: AgentTaskUpdate = {
  provider: 'codex',
  taskId: 'spawn-1',
  parentToolUseId: 'spawn-1',
  status: 'running',
  title: '/root/scout',
  usage: { totalTokens: 143615, toolUses: 25, durationMs: 170_000 },
};

describe('AgentTaskCard codex subagent live state', () => {
  it('shows the same meta row as a claude subagent card', () => {
    const { container } = render(
      <AgentTaskCard toolCall={spawnToolCall()} result="/root/scout" update={liveCodexUpdate} />,
    );
    const text = container.textContent ?? '';

    expect(text).toContain('chat.agentTask.provider.codex');
    expect(text).toContain('chat.agentTask.status.running');
    // tokens / 工具调用数 / 耗时三项都由 update.usage 驱动,与 Claude 卡同一渲染路径。
    expect(text).toContain('chat.agentTask.tokens:{"count":"143.6k"}');
    expect(text).toContain('chat.agentTask.toolUses');
    expect(text).toContain('2m 50s');
  });

  it('never renders the launch receipt, with or without live state', () => {
    // 回执是 harness 的内部元数据:Claude 那份原文明确要求不要外传,Codex 那份与标题 +
    // 状态重复。展开区只放任务原文,所以两种情形都不该出现「已启动」句。
    const live = render(
      <AgentTaskCard toolCall={spawnToolCall()} result="/root/scout" update={liveCodexUpdate} />,
    );
    expect(live.container.textContent ?? '').not.toContain('chat.agentTask.subagentStarted');
    expect(live.container.textContent ?? '').not.toContain('/root/scout');
  });

  it('drops the receipt on history replay too, keeping the title as the only name', () => {
    const { container } = render(<AgentTaskCard toolCall={spawnToolCall()} result="/root/scout" />);
    const text = container.textContent ?? '';
    expect(text).not.toContain('chat.agentTask.subagentStarted');
    expect(text).not.toContain('/root/scout');
    expect(text).toContain('Scout');
  });

  it('renders terminal codex subagent state instead of staying stuck on running', () => {
    const { container } = render(
      <AgentTaskCard
        toolCall={spawnToolCall()}
        result="/root/scout"
        update={{ ...liveCodexUpdate, status: 'completed' }}
      />,
    );
    const text = container.textContent ?? '';
    expect(text).toContain('chat.agentTask.status.completed');
    expect(text).not.toContain('chat.agentTask.status.running');
  });

  it('clicking the card opens that run in the right-sidebar subagent page', () => {
    reach.on = true;
    try {
      const { container } = render(
        <AgentTaskCard sessionId="sess-1" toolCall={spawnToolCall()} result="/root/scout" update={liveCodexUpdate} />,
      );
      const card = container.querySelector('button[data-agent-task-open-panel="true"]') as HTMLButtonElement;
      expect(card).not.toBeNull();
      fireEvent.click(card);
      expect(openSubagentsTab).toHaveBeenCalledWith('sess-1', { focusRunId: 'spawn-1', focusProvider: 'codex' });
    } finally {
      reach.on = false;
    }
  });
});
