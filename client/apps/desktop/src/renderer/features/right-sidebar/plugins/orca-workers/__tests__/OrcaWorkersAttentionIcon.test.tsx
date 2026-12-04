// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ kinds: new Map<string, 'error' | 'awaiting'>(), done: new Set<string>() }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/features/cc-agent/hooks/workerProjectionStore', () => ({ useWorkerProjection: () => ({ workers: [{ workerId: 'w', sessionId: 's' }] }) }));
vi.mock('@/features/cc-agent/lib/workerAttentionStore', () => ({ useWorkerAttentionSnapshot: () => state.done }));
vi.mock('@/features/cc-agent/lib/orcaWorkerTaskAttention', () => ({ localOrcaWorkerSessionIds: () => ['s'], useOrcaWorkerTaskAttentionKinds: () => state.kinds }));
import { OrcaWorkersAttentionIcon } from '../OrcaWorkersAttentionIcon';
afterEach(() => { cleanup(); state.kinds.clear(); state.done.clear(); });
describe('collaboration tab attention rendering', () => {
  it.each(['error', 'awaiting'] as const)('keeps %s visible while the tab is active', (kind) => {
    state.kinds.set('s', kind); state.done.add('w');
    const view = render(<OrcaWorkersAttentionIcon sessionId="lead" active />);
    expect(view.container.innerHTML).toContain(`card-status-${kind}`);
    expect(view.container.innerHTML).not.toContain('card-status-done');
  });
  it('hides completion when active and gives error priority over awaiting', () => {
    state.done.add('w');
    const view = render(<OrcaWorkersAttentionIcon sessionId="lead" active={false} />);
    expect(view.container.innerHTML).toContain('card-status-done');
    view.rerender(<OrcaWorkersAttentionIcon sessionId="lead" active />);
    expect(view.container.innerHTML).not.toContain('card-status-done');
    state.kinds.set('s', 'awaiting'); state.kinds.set('other', 'error');
    view.rerender(<OrcaWorkersAttentionIcon sessionId="lead" active />);
    expect(view.container.innerHTML).toContain('card-status-error');
    expect(view.container.innerHTML).not.toContain('card-status-awaiting');
  });
});
