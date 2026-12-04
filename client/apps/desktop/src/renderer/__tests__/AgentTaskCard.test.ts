// @vitest-environment jsdom
// Modified by the Kwork project.

import React from 'react';
import { act, render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => {
      if (key === 'chat.agentTask.provider.claude') return 'Claude Code';
      if (key === 'chat.agentTask.provider.codex') return 'Codex';
      if (key === 'chat.agentTask.status.completed') return 'Completed';
      if (key === 'chat.agentTask.status.running') return 'Running';
      if (key === 'chat.agentTask.tokens') return `${vars?.count} tokens`;
      if (key === 'chat.agentTask.toolUses') return `${vars?.count} tool uses`;
      if (key === 'chat.agentTask.workflowProgressLine') {
        return `${vars?.phase} · ${vars?.done}/${vars?.total} Agent`;
      }
      if (key === 'chat.agentTask.workflowProgressCount') {
        return `${vars?.done}/${vars?.total} Agent`;
      }
      return key;
    },
  }),
}));

const { openBackgroundTasksTabMock } = vi.hoisted(() => ({
  openBackgroundTasksTabMock: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/features/right-sidebar/lib/openBackgroundTasksTab', () => ({
  openBackgroundTasksTab: openBackgroundTasksTabMock,
}));

const { openSubagentsTabMock } = vi.hoisted(() => ({
  openSubagentsTabMock: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/features/right-sidebar/lib/openSubagentsTab', () => ({
  openSubagentsTab: openSubagentsTabMock,
}));

const { getWorkflowProgressForMock } = vi.hoisted(() => ({
  getWorkflowProgressForMock: vi.fn().mockResolvedValue(null),
}));
vi.mock('@/lib/makerTransport', () => ({
  isRemoteSessionSticky: () => false,
  getWorkflowProgressFor: getWorkflowProgressForMock,
}));

import { AgentTaskCard } from '@/components/chat/AgentTaskCard';
import { SessionNavigationModeProvider } from '@/features/cc-agent/embeddedSessionNavigation';

/**
 * 面板入口的 affordance 判据是「本会话的右栏 bucket 通过当前交互可达」，由路由
 * 主实例或可见 split pane 经 SessionNavigationModeProvider 声明（见
 * useSidebarPanelReachable）。默认 fail closed：没声明 = 打不开 = 不给假入口。
 */
const withPanelHost = (
  hostSessionId: string,
  element: React.ReactElement,
  mode: 'route-owner' | 'split-pane' = 'route-owner',
) =>
  React.createElement(SessionNavigationModeProvider, {
    mode,
    sidebarPanelHostSessionId: hostSessionId,
    children: element,
  });

describe('AgentTaskCard', () => {
  it.each([
    ['failed', 'chat.agentTask.status.failed'],
    ['stopped', 'chat.agentTask.status.stopped'],
  ] as const)('keeps a persisted %s status when replaying a non-empty result', (status, label) => {
    const { container } = render(
      React.createElement(AgentTaskCard, {
        result: 'terminal task output',
        persistedStatus: status,
        toolCall: {
          clientId: `tool-${status}`,
          role: 'tool_use',
          content: '',
          toolName: 'Agent',
        },
      }),
    );

    expect(container.textContent).toContain(label);
    expect(container.textContent).not.toContain('Completed');
  });

  it('never renders the reply or the launch receipt on the card', () => {
    // 卡片只有标题 + 状态 + meta;任务原文与回传结果都在右栏子代理详情里看。
    // Claude 的回执是 harness 内部元数据,原文明确要求不要外传。
    const { container } = render(
      React.createElement(AgentTaskCard, {
        result: 'Async agent launched successfully. (This tool result is internal metadata)',
        update: {
          provider: 'claude-code',
          taskId: 'task-1',
          status: 'completed',
          title: 'Inspect files',
          description: 'ASSIGNMENT_NOT_ON_CARD',
          summary: 'Task notification summary only',
        },
      }),
    );

    expect(container.textContent).not.toContain('Async agent launched successfully');
    expect(container.textContent).not.toContain('Task notification summary only');
    expect(container.textContent).not.toContain('ASSIGNMENT_NOT_ON_CARD');
    expect(container.querySelector('[aria-expanded]')).toBeNull();
  });

  it('shows the status as an icon, keeping visible text only for failures', () => {
    const statusText = (status: 'running' | 'failed') => {
      const { container } = render(
        React.createElement(AgentTaskCard, {
          update: { provider: 'claude-code', taskId: `task-${status}`, status, title: 'Inspect files' },
        }),
      );
      const el = container.querySelector<HTMLElement>(`[data-agent-task-status="${status}"]`)!;
      const text = el.querySelector(':scope > span:last-child')!;
      // 文字始终留给读屏与悬停提示。
      expect(text.textContent).toBeTruthy();
      expect(el.getAttribute('title')).toBe(text.textContent);
      return text;
    };
    expect(statusText('running').className).toContain('sr-only');
    expect(statusText('failed').className).not.toContain('sr-only');
  });

  // subagent-model-chip --------------------------------------------------------
  const modelChip = (container: HTMLElement) =>
    container.querySelector('[data-agent-task-model-chip="true"]');

  it('renders the subagent model chip from update.model (live)', () => {
    const { container } = render(
      React.createElement(AgentTaskCard, {
        update: {
          provider: 'claude-code',
          taskId: 'task-1',
          status: 'running',
          title: 'Explore the codebase',
          model: 'claude-haiku-4-5-20251001',
        },
      }),
    );
    expect(modelChip(container)?.textContent).toBe('Haiku 4.5');
  });

  it('falls back to subagentModel prop when update is absent (history reload)', () => {
    const { container } = render(
      React.createElement(AgentTaskCard, {
        toolCall: {
          clientId: 'c1',
          role: 'tool_use',
          content: '',
          toolName: 'Agent',
          toolUseId: 'toolu_AGENT',
        },
        result: 'done',
        subagentModel: 'claude-haiku-4-5-20251001',
      }),
    );
    expect(modelChip(container)?.textContent).toBe('Haiku 4.5');
  });

  it('renders no chip when neither update.model nor subagentModel is present', () => {
    const { container } = render(
      React.createElement(AgentTaskCard, {
        update: {
          provider: 'codex',
          taskId: 'task-1',
          status: 'running',
          title: 'Worker task',
        },
      }),
    );
    expect(modelChip(container)).toBeNull();
  });

  it('does not fall back to stale history or spawn input after an explicit model clear', () => {
    const { container } = render(
      React.createElement(AgentTaskCard, {
        toolCall: {
          clientId: 'c-clear',
          role: 'tool_use',
          content: '',
          toolName: 'collab:spawn',
          toolUseId: 'toolu_CLEAR',
          toolInput: { model: 'gpt-5.6-terra' },
        },
        update: {
          provider: 'codex',
          taskId: 'task-clear',
          status: 'running',
          model: null,
        },
        subagentModel: 'codex/gpt-5.5',
      }),
    );
    expect(modelChip(container)).toBeNull();
  });

  // bash-task-card + 停止按钮 ---------------------------------------------------
  const cardButton = (container: HTMLElement) =>
    container.querySelector<HTMLButtonElement>('button[data-agent-task-open-panel="true"]');
  const stopButton = (container: HTMLElement) =>
    container.querySelector<HTMLButtonElement>('[data-agent-task-stop="true"]');

  it('renders local_bash tasks as a background command with a stop button while running', async () => {
    const stopAgentTask = vi.fn().mockResolvedValue({ ok: true });
    (window as unknown as { electronAPI?: unknown }).electronAPI = {
      maker: { stopAgentTask },
    };
    try {
      const { container } = render(
        React.createElement(AgentTaskCard, {
          sessionId: 'session-1',
          update: {
            provider: 'claude-code',
            taskId: 'bash-1',
            status: 'running',
            title: 'pnpm test:unit',
            taskType: 'local_bash',
          },
        }),
      );
      expect(container.textContent).toContain('chat.agentTask.provider.shell');
      const btn = stopButton(container);
      expect(btn).not.toBeNull();
      // stop 的 finally(setStopping)在微任务里落地,await 到位避免 act 泄漏警告。
      await act(async () => {
        btn!.click();
        await Promise.resolve();
      });
      expect(stopAgentTask).toHaveBeenCalledWith('session-1', 'bash-1');
    } finally {
      delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    }
  });

  it('hides the stop button for terminal tasks and when sessionId is missing', () => {
    const terminal = render(
      React.createElement(AgentTaskCard, {
        sessionId: 'session-1',
        update: {
          provider: 'claude-code',
          taskId: 'bash-1',
          status: 'completed',
          taskType: 'local_bash',
        },
      }),
    );
    expect(stopButton(terminal.container)).toBeNull();

    const noSession = render(
      React.createElement(AgentTaskCard, {
        update: {
          provider: 'claude-code',
          taskId: 'bash-1',
          status: 'running',
          taskType: 'local_bash',
        },
      }),
    );
    expect(stopButton(noSession.container)).toBeNull();
  });

  it('stops a running codex subagent card through the same stopAgentTask channel', async () => {
    // Codex 子代理卡与 Claude 共用 AgentTaskCard;停止走 main 的 stopAgentTask,由
    // agent handle 把它翻成对子线程的 turn/interrupt。
    const stopAgentTask = vi.fn().mockResolvedValue({ ok: true });
    (window as unknown as { electronAPI?: unknown }).electronAPI = {
      maker: { stopAgentTask },
    };
    try {
      const { container } = render(
        React.createElement(AgentTaskCard, {
          sessionId: 'session-1',
          update: {
            provider: 'codex',
            taskId: 'collab-1',
            status: 'running',
            title: 'scan the repo',
          },
        }),
      );
      const btn = stopButton(container);
      expect(btn).not.toBeNull();
      await act(async () => {
        btn!.click();
        await Promise.resolve();
      });
      expect(stopAgentTask).toHaveBeenCalledWith('session-1', 'collab-1');
    } finally {
      delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    }
  });

  it('keeps the stop button away from PI subagents, whose stop is a different channel', () => {
    const { container } = render(
      React.createElement(AgentTaskCard, {
        sessionId: 'session-1',
        update: { provider: 'pi', taskId: 'pi-1', status: 'running' },
      }),
    );
    expect(stopButton(container)).toBeNull();
  });

  it('opens the background tasks panel when a bash card is clicked, and stop does not', async () => {
    openBackgroundTasksTabMock.mockClear();
    const stopAgentTask = vi.fn().mockResolvedValue({ ok: true });
    (window as unknown as { electronAPI?: unknown }).electronAPI = { maker: { stopAgentTask } };
    try {
      const { container } = render(
        withPanelHost(
          'session-1',
          React.createElement(AgentTaskCard, {
            sessionId: 'session-1',
            toolCall: {
              clientId: 'bash-call-1',
              role: 'tool_use',
              content: '',
              toolUseId: 'tu-bash-1',
              toolName: 'Bash',
              toolInput: { command: 'pnpm test:unit', run_in_background: true },
            },
            update: {
              provider: 'claude-code',
              taskId: 'bash-1',
              status: 'running',
              title: 'pnpm test:unit',
              taskType: 'local_bash',
            },
          }),
        ),
      );
      expect(container.querySelector('[aria-expanded]')).toBeNull();
      expect(container.querySelector('.lucide-panel-right')).toBeNull();
      await act(async () => {
        stopButton(container)!.click();
        await Promise.resolve();
      });
      expect(stopAgentTask).toHaveBeenCalledWith('session-1', 'bash-1');
      expect(openBackgroundTasksTabMock).not.toHaveBeenCalled();

      act(() => {
        cardButton(container)!.click();
      });
      expect(openBackgroundTasksTabMock).toHaveBeenCalledWith('session-1', { focusTaskId: 'bash-1' });
    } finally {
      delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    }
  });

  it('opens the subagents panel when a subagent card is clicked', () => {
    openSubagentsTabMock.mockClear();
    openBackgroundTasksTabMock.mockClear();
    const { container } = render(
      withPanelHost(
        'session-1',
        React.createElement(AgentTaskCard, {
          sessionId: 'session-1',
          update: {
            provider: 'claude-code',
            taskId: 'task-1',
            status: 'running',
            title: 'Inspect files',
          },
        }),
      ),
    );
    expect(container.querySelector('[aria-expanded]')).toBeNull();
    const btn = cardButton(container);
    expect(btn).not.toBeNull();
    expect(btn!.getAttribute('title')).toBe('chat.agentTask.openInSubagentsPanel');
    act(() => {
      btn!.click();
    });
    expect(openSubagentsTabMock).toHaveBeenCalledWith('session-1', {
      focusRunId: 'task-1',
      focusProvider: 'claude-code',
    });
    expect(openBackgroundTasksTabMock).not.toHaveBeenCalled();
  });


  it('opens the background tasks panel focused on the task when a workflow card is clicked', () => {
    openBackgroundTasksTabMock.mockClear();
    const { container } = render(
      withPanelHost(
        'session-1',
        React.createElement(AgentTaskCard, {
          sessionId: 'session-1',
          update: {
            provider: 'claude-code',
            taskId: 'wf-1',
            status: 'running',
            taskType: 'local_workflow',
            workflowName: 'Release pipeline',
          },
        }),
      ),
    );
    const btn = cardButton(container);
    expect(btn).not.toBeNull();
    expect(btn!.getAttribute('title')).toBe('chat.agentTask.openInPanel');
    act(() => {
      btn!.click();
    });
    expect(openBackgroundTasksTabMock).toHaveBeenCalledWith('session-1', { focusTaskId: 'wf-1' });
  });

  it('opens the background tasks panel on the first click from a split pane', () => {
    openBackgroundTasksTabMock.mockClear();
    const { container } = render(
      withPanelHost(
        'session-b',
        React.createElement(AgentTaskCard, {
          sessionId: 'session-b',
          update: {
            provider: 'claude-code',
            taskId: 'wf-split',
            status: 'running',
            taskType: 'local_workflow',
            workflowName: 'Split workflow',
          },
        }),
        'split-pane',
      ),
    );

    const btn = cardButton(container);
    expect(btn).not.toBeNull();
    act(() => {
      btn!.click();
    });
    expect(openBackgroundTasksTabMock).toHaveBeenCalledWith('session-b', {
      focusTaskId: 'wf-split',
    });
  });

  it('renders a static card when sessionId is missing', () => {
    // 历史重载卡没有 sessionId:面板定位不到,卡片只展示,不做假入口。
    openBackgroundTasksTabMock.mockClear();
    const { container } = render(
      React.createElement(AgentTaskCard, {
        update: {
          provider: 'claude-code',
          taskId: 'wf-1',
          status: 'completed',
          taskType: 'local_workflow',
          summary: 'WORKFLOW_HISTORY_SUMMARY',
        },
      }),
    );
    expect(container.querySelector('button')).toBeNull();
    expect(container.textContent).not.toContain('WORKFLOW_HISTORY_SUMMARY');
  });

  it('corrects a restored workflow card to the file terminal status (failed not painted green)', async () => {
    // tool_result 只是启动回执(失败也存在):历史卡不得据此断言 completed,
    // 与面板列表行同源读 wf 文件终态修正。
    getWorkflowProgressForMock.mockResolvedValueOnce({
      runId: 'wf_hist1',
      status: 'failed',
      phases: [],
      agents: [],
    });
    const { container } = render(
      React.createElement(AgentTaskCard, {
        sessionId: 'session-1',
        toolCall: {
          clientId: 'wf-hist-1',
          role: 'tool_use',
          content: '',
          toolUseId: 'tu-wf-hist',
          toolName: 'Workflow',
          toolInput: {},
        },
        result: 'Workflow launched in background. Task ID: wf_hist1',
      }),
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(getWorkflowProgressForMock).toHaveBeenCalledWith('session-1', 'wf_hist1');
    expect(container.textContent).toContain('chat.agentTask.status.failed');
  });

  it('recovers the panel-entry task id from the tool result on history reload', () => {
    // 重载后 update 清空,但持久化 tool_result 里有 CLI 任务 id —— 卡片必须仍是
    // 面板入口(与面板 listSessionTasks 的提取同源,focusTaskId 才配得上)。
    openBackgroundTasksTabMock.mockClear();
    const { container } = render(
      withPanelHost(
        'session-1',
        React.createElement(AgentTaskCard, {
          sessionId: 'session-1',
          toolCall: {
            clientId: 'wf-call-1',
            role: 'tool_use',
            content: '',
            toolUseId: 'tu-wf-1',
            toolName: 'Workflow',
            toolInput: { script: 'export const meta = {}' },
          },
          result: 'Workflow launched in background. Task ID: wf_restored42',
        }),
      ),
    );
    const btn = cardButton(container);
    expect(btn).not.toBeNull();
    act(() => {
      btn!.click();
    });
    expect(openBackgroundTasksTabMock).toHaveBeenCalledWith('session-1', {
      focusTaskId: 'wf_restored42',
    });
  });

  it('renders no inline expand region for workflow cards', () => {
    const { container } = render(
      withPanelHost(
        'session-1',
        React.createElement(AgentTaskCard, {
          sessionId: 'session-1',
          update: {
            provider: 'claude-code',
            taskId: 'wf-1',
            status: 'completed',
            taskType: 'local_workflow',
            workflowName: 'Release pipeline',
            description: 'WORKFLOW_DESCRIPTION_HIDDEN',
            summary: 'WORKFLOW_SUMMARY_HIDDEN',
          },
        }),
      ),
    );
    expect(container.textContent).not.toContain('WORKFLOW_DESCRIPTION_HIDDEN');
    expect(container.textContent).not.toContain('WORKFLOW_SUMMARY_HIDDEN');
    expect(container.querySelector('[aria-expanded]')).toBeNull();
  });

  it.each([
    ['workflow', { taskId: 'wf-1', taskType: 'local_workflow' as const, workflowName: 'Release pipeline' }],
    ['subagent', { taskId: 'task-1', title: 'Inspect files' }],
  ])('renders a static %s card in embedded hosts where the panel bucket is invisible', (_kind, extra) => {
    // 协同 worker 面板 / workdir-browse 窄 rail:右栏显示的是别的会话(这里 lead),
    // 往本会话 bucket 写 tab 用户看不到 —— 卡片只展示,不给「点了没反应」的假入口。
    const { container } = render(
      withPanelHost(
        'lead-session',
        React.createElement(AgentTaskCard, {
          sessionId: 'worker-session',
          update: { provider: 'claude-code', status: 'running', ...extra },
        }),
      ),
    );
    expect(cardButton(container)).toBeNull();
    expect(container.querySelector('[aria-expanded]')).toBeNull();
  });

  const progressLine = (container: HTMLElement) =>
    container.querySelector('[data-workflow-progress-line="true"]');

  it('renders the live progress line from workflowProgress entries', () => {
    const { container } = render(
      React.createElement(AgentTaskCard, {
        sessionId: 'session-1',
        update: {
          provider: 'claude-code',
          taskId: 'wf-1',
          status: 'running',
          taskType: 'local_workflow',
          workflowProgress: [
            { type: 'workflow_phase', index: 0, title: 'Build' },
            { type: 'workflow_agent', index: 1, label: 'a', phaseTitle: 'Build', state: 'done' },
            { type: 'workflow_agent', index: 2, label: 'b', phaseTitle: 'Test', state: 'progress' },
            { type: 'workflow_agent', index: 3, label: 'c', phaseTitle: 'Test', state: 'error' },
          ],
        },
      }),
    );
    expect(progressLine(container)?.textContent).toBe('Test · 2/3 Agent');
  });

  it("counts 'completed' agents as settled in the progress line (visual-state vocab)", () => {
    const { container } = render(
      React.createElement(AgentTaskCard, {
        sessionId: 'session-1',
        update: {
          provider: 'claude-code',
          taskId: 'wf-1',
          status: 'running',
          taskType: 'local_workflow',
          workflowProgress: [
            { type: 'workflow_agent', index: 0, label: 'a', state: 'completed' },
            { type: 'workflow_agent', index: 1, label: 'b', state: 'stopped' },
            { type: 'workflow_agent', index: 2, label: 'c', state: 'start' },
          ],
        },
      }),
    );
    expect(progressLine(container)?.textContent).toBe('2/3 Agent');
  });

  it('falls back to counts only when no running agent carries a phaseTitle', () => {
    const { container } = render(
      React.createElement(AgentTaskCard, {
        sessionId: 'session-1',
        update: {
          provider: 'claude-code',
          taskId: 'wf-1',
          status: 'completed',
          taskType: 'local_workflow',
          workflowProgress: [
            { type: 'workflow_agent', index: 0, label: 'a', state: 'done' },
            { type: 'workflow_agent', index: 1, label: 'b', state: 'done' },
          ],
        },
      }),
    );
    expect(progressLine(container)?.textContent).toBe('2/2 Agent');
  });

  it('renders no progress line when workflowProgress is absent', () => {
    const workflow = render(
      React.createElement(AgentTaskCard, {
        sessionId: 'session-1',
        update: {
          provider: 'claude-code',
          taskId: 'wf-1',
          status: 'running',
          taskType: 'local_workflow',
        },
      }),
    );
    expect(progressLine(workflow.container)).toBeNull();
  });
});
