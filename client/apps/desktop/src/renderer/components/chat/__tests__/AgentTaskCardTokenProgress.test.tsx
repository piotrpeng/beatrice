// @vitest-environment jsdom
// 子 Agent 卡片的 token 数跟着 update.usage 走：每来一次进度，卡上的数就换成最新的累计值。
// 累计本身在事件进入渲染层之前完成，这里只钉卡片的显示口径。
import { render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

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
vi.mock('@/features/right-sidebar/lib/openBackgroundTasksTab', () => ({ openBackgroundTasksTab: vi.fn() }));
vi.mock('@/features/right-sidebar/plugins/background-tasks/listSessionTasks', () => ({
  extractWorkflowTaskId: () => undefined,
}));
vi.mock('@/features/right-sidebar/plugins/background-tasks/WorkflowAgentStrip', () => ({ WorkflowAgentStrip: () => null }));
vi.mock('@/features/cc-agent/embeddedSessionNavigation', () => ({ useSidebarPanelReachable: () => false }));
vi.mock('@/features/right-sidebar/lib/openSubagentsTab', () => ({ openSubagentsTab: vi.fn(async () => {}) }));
vi.mock('@/lib/modelShortLabel', () => ({ formatModelShortLabel: (model?: string | null) => model ?? undefined }));

import { AgentTaskCard } from '../AgentTaskCard';
import type { AgentTaskUpdate, ChatMessage } from '@/hooks/useCCAgentChat';

const spawn = {
  clientId: 'c1',
  role: 'tool_use',
  content: '',
  toolUseId: 'spawn-1',
  toolName: 'Agent',
  toolInput: { description: 'acc-five' },
} as unknown as ChatMessage;

const update = (totalTokens: number): AgentTaskUpdate => ({
  provider: 'claude-code',
  taskId: 'spawn-1',
  parentToolUseId: 'spawn-1',
  status: 'running',
  title: 'acc-five',
  usage: { totalTokens, toolUses: 1, durationMs: 1000 },
});

describe('AgentTaskCard token 数随进度更新', () => {
  it('每来一次进度就显示最新的累计值，不停在第一次的数', () => {
    const view = render(<AgentTaskCard toolCall={spawn} update={update(1_200)} />);
    expect(view.container.textContent).toContain('chat.agentTask.tokens:{"count":"1.2k"}');

    view.rerender(<AgentTaskCard toolCall={spawn} update={update(4_800)} />);
    expect(view.container.textContent).toContain('chat.agentTask.tokens:{"count":"4.8k"}');
    expect(view.container.textContent).not.toContain('"count":"1.2k"');

    view.rerender(<AgentTaskCard toolCall={spawn} update={update(9_600)} />);
    expect(view.container.textContent).toContain('chat.agentTask.tokens:{"count":"9.6k"}');
  });
});
