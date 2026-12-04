// Modified by the Kwork project.
import { expect, it, vi } from 'vitest';

vi.mock('electron', () => ({}));

import { createEmptyAgentIslandPillSnapshot } from '../../../shared/agentIsland';
import { agentIslandLiveActivityStateFromPill, AgentIslandLiveActivity } from '../liveActivity';

const labels = {
  needsInput: 'Waiting',
  running: 'Running',
  completed: 'Complete',
  error: 'Error',
  runningCount: () => '',
  alsoRunningCount: () => '',
  waitingCount: () => '',
};

it('keeps ActivityKit inactive without work and links a waiting task back to Kwork', () => {
  const empty = createEmptyAgentIslandPillSnapshot();
  expect(agentIslandLiveActivityStateFromPill(empty, 'kwork', labels)).toBeNull();
  expect(agentIslandLiveActivityStateFromPill({
    ...empty, priorityStatus: 'needs-interaction', priorityCompactTitle: 'Task',
    activeSessionCount: 2, pendingInteractionCount: 1, attentionCount: 1,
  }, 'kwork', labels, undefined, 'kwork://session/task')).toMatchObject({
    status: 'attention', runningCount: 1, attentionCount: 1, mascot: 'kwork',
    taskUrl: 'kwork://session/task',
  });
});

it('leaves the existing island available below macOS 27.3', () => {
  const load = vi.fn();
  const activity = new AgentIslandLiveActivity({ platform: 'darwin', darwinRelease: '27.2.9', load });
  expect(activity.isSupported()).toBe(false);
  expect(load).not.toHaveBeenCalled();
});
