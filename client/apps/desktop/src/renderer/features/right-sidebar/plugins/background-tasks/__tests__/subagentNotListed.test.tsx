// @vitest-environment jsdom
// 后台任务页：子 Agent 只在「子代理」页展示，不进本面板的列表；后台 Bash 照常列出。
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { listSessionTasks } = vi.hoisted(() => ({ listSessionTasks: vi.fn() }));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'zh-CN' } }),
}));
vi.mock('./../listSessionTasks', async (orig) => ({ ...((await orig()) as object), listSessionTasks }));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  getSessionDeviceId: () => undefined,
  useRemoteDevices: () => [],
}));
vi.mock('@/hooks/useSubagentRunStatusIndex', () => ({ useSubagentRunStatusIndex: () => undefined }));
vi.mock('@/lib/makerChatStore', () => {
  const taskUpdates = new Map();
  // 快照引用要稳定，否则 useSyncExternalStore 会一直重读
  const snapshot = { messages: [], taskUpdates, isStreaming: false };
  return {
    EMPTY_TASK_UPDATES: taskUpdates,
    makerChatStore: {
      enterView: () => undefined,
      ensureInitialMessages: () => {},
      subscribe: () => () => {},
      getSnapshot: () => snapshot,
      captureRunningClaudeTaskIds: () => new Set(),
      seedBackgroundTaskSnapshots: () => {},
    },
  };
});
vi.mock('@/lib/makerTransport', () => ({
  getWorkflowProgressFor: () => Promise.resolve(null),
  isRemoteSessionSticky: () => false,
  listSessionBackgroundTasksFor: () => Promise.resolve({ tasks: [] }),
}));

import type { TabKindHostContext } from '../../../types';
import { BackgroundTasksBody } from '../BackgroundTasksBody';
import type { SessionTaskItem } from '../listSessionTasks';

const item = (over: Partial<SessionTaskItem>): SessionTaskItem =>
  ({ key: 'k', kind: 'bash', title: '', status: 'running', provider: 'claude-code', orderIndex: 0, ...over }) as SessionTaskItem;

const ctx = { sessionId: 's1' } as unknown as TabKindHostContext;
const subagent = item({ key: 'sub', kind: 'agent', title: 'acc-子代理标题', taskId: 'sub' });
const bash = item({ key: 'bg', kind: 'bash', title: 'acc-后台命令', taskId: 'bg', command: 'sleep 1' });

afterEach(() => {
  cleanup();
  listSessionTasks.mockReset();
});

describe('background tasks panel', () => {
  it('does not list a sub-agent; with nothing else it shows the empty state', () => {
    listSessionTasks.mockReturnValue({ running: [subagent], completed: [] });
    render(<BackgroundTasksBody state={{}} ctx={ctx} />);
    expect(screen.queryByText('acc-子代理标题')).toBeNull();
    expect(screen.getByText('rightSidebar.backgroundTasks.empty')).toBeTruthy();
  });

  it('keeps background bash rows while leaving the sub-agent out of the same list', () => {
    listSessionTasks.mockReturnValue({ running: [subagent, bash], completed: [] });
    render(<BackgroundTasksBody state={{}} ctx={ctx} />);
    expect(screen.getByText('acc-后台命令')).toBeTruthy();
    expect(screen.queryByText('acc-子代理标题')).toBeNull();
  });
});
