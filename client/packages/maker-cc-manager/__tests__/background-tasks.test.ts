import { describe, expect, it } from 'vitest';

import { trackBackgroundTask } from '../src/session-registry.js';

describe('trackBackgroundTask', () => {
  it('task_started 记上,task_notification / task_updated 终态去掉', () => {
    const tasks = new Set<string>();
    trackBackgroundTask(tasks, { type: 'system', subtype: 'task_started', task_id: 'b1', task_type: 'local_bash' });
    trackBackgroundTask(tasks, { type: 'system', subtype: 'task_started', task_id: 'a1', task_type: 'local_agent' });
    trackBackgroundTask(tasks, { type: 'system', subtype: 'task_progress', task_id: 'a1' });
    trackBackgroundTask(tasks, { type: 'system', subtype: 'task_updated', task_id: 'a1', patch: { status: 'running' } });
    expect([...tasks].sort()).toEqual(['a1', 'b1']);

    trackBackgroundTask(tasks, { type: 'system', subtype: 'task_notification', task_id: 'b1', status: 'completed' });
    trackBackgroundTask(tasks, { type: 'system', subtype: 'task_updated', task_id: 'a1', patch: { status: 'killed' } });
    expect(tasks.size).toBe(0);
  });

  it('别的消息不动它', () => {
    const tasks = new Set<string>(['x']);
    trackBackgroundTask(tasks, { type: 'result', subtype: 'success' });
    trackBackgroundTask(tasks, { type: 'assistant', task_id: 'x' });
    trackBackgroundTask(tasks, null);
    expect([...tasks]).toEqual(['x']);
  });
});
