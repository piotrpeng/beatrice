import { afterEach, expect, it } from 'vitest';

import { _resetStore, getBucket } from '../../store';
import { openBackgroundTasksTab } from '../openBackgroundTasksTab';

afterEach(_resetStore);

it('shows auxiliary workflows in the host sidebar and restores the host tasks on the next host request', async () => {
  await openBackgroundTasksTab('aux', { hostSessionId: 'host', focusTaskId: 'workflow-1' });

  const [tab] = getBucket('host').tabs;
  expect(tab).toMatchObject({
    kind: 'background-tasks',
    state: { targetSessionId: 'aux', focusTaskId: 'workflow-1' },
  });
  expect(getBucket('host').activeTabId).toBe(tab.id);
  expect(getBucket('aux').tabs).toEqual([]);

  await openBackgroundTasksTab('host');
  expect(getBucket('host').tabs).toMatchObject([
    { id: tab.id, state: { targetSessionId: null, focusTaskId: null } },
  ]);
});
