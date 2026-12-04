import { expect, it, vi } from 'vitest';

const { asking, workers } = vi.hoisted(() => ({
  asking: new Map<string, { hasPendingAskUser: boolean }>(),
  workers: [{ sessionId: 'worker-one' }, { sessionId: 'worker-two' }],
}));
vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: { getRunningSnapshot: () => asking },
}));
vi.mock('@/lib/makerTransport', () => ({
  isRemoteSessionSticky: (id: string) => id === 'device-link-lead',
}));
vi.mock('../../hooks/workerProjectionStore', () => ({
  getWorkerProjectionSnapshot: () => ({ workers }),
}));

import { pendingOrcaWorkerQuestion } from '../orcaLeadWorkerAttention';

it('selects one asking Worker and leaves the Lead in view for its own question or multiple Workers', () => {
  asking.set('worker-one', { hasPendingAskUser: true });
  expect(pendingOrcaWorkerQuestion('lead')).toBe('worker-one');
  expect(pendingOrcaWorkerQuestion('device-link-lead')).toBeUndefined();
  asking.set('lead', { hasPendingAskUser: true });
  expect(pendingOrcaWorkerQuestion('lead')).toBeUndefined();
  asking.delete('lead');
  asking.set('worker-two', { hasPendingAskUser: true });
  expect(pendingOrcaWorkerQuestion('lead')).toBeUndefined();
});
