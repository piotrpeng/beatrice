// Modified by the Kwork project.
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { knownNonOrcaSessionIds } from '../orcaMcpHydrationCache';
import { preparePersistedOrcaSessionStart } from '../orcaSessionStartOptions';
import type { MakerSessionCreateOpts } from '../sessionRequest';

function baseOpts(id: string): MakerSessionCreateOpts {
  return {
    id,
    agentKind: 'codex',
    workingDir: '/repo',
    model: 'gpt-5',
  };
}

describe('persisted Orca session start options', () => {
  beforeEach(() => {
    knownNonOrcaSessionIds.clear();
  });

  it('reconstructs persisted Lead vendor options and instructions', async () => {
    const opts = baseOpts('lead-session');
    const getWorkerLink = vi.fn();

    await expect(preparePersistedOrcaSessionStart('lead-session', opts, {
      getSessionRole: vi.fn().mockResolvedValue('lead'),
      getWorkerLink,
      warn: vi.fn(),
    })).resolves.toBe(true);

    expect(opts.orcaRole).toBe('lead');
    expect(opts.vendorOptions).toMatchObject({
      orcaRole: 'lead',
      orcaLeadSessionId: 'lead-session',
    });
    expect(opts.userPrompt).toEqual(expect.any(String));
    expect(opts.userPrompt).not.toHaveLength(0);
    expect(getWorkerLink).not.toHaveBeenCalled();
  });

  it.each(['codex', 'claude-code'] as const)('uses the active Worker when a %s Lead is restored', async (agentKind) => {
    const opts = { ...baseOpts('lead-session'), agentKind };
    const deps = {
      getSessionRole: vi.fn().mockResolvedValue('lead'),
      getWorkerLink: vi.fn(),
      listWorkersByLead: vi.fn().mockResolvedValue([{ id: 'worker-one', sessionId: 'task-one' }]),
      warn: vi.fn(),
    };

    await preparePersistedOrcaSessionStart('lead-session', opts, deps);
    expect(opts.userPrompt).toContain('Verified Worker address at startup: worker_id=worker-one, target_session_id=task-one.');
    await preparePersistedOrcaSessionStart('lead-session', opts, deps);
    expect(opts.userPrompt?.match(/Verified Worker address/g)).toHaveLength(1);
    expect(deps.listWorkersByLead).toHaveBeenCalledTimes(1);
  });

  it('does not advertise an old Worker address even if a different Worker is active', async () => {
    const opts: MakerSessionCreateOpts = {
      ...baseOpts('lead-session'),
      vendorOptions: {
        orcaRole: 'lead',
        initialWorker: { workerId: 'archived-worker', sessionId: 'archived-task' },
      },
    };
    await preparePersistedOrcaSessionStart('lead-session', opts, {
      getSessionRole: vi.fn(),
      getWorkerLink: vi.fn(),
      listWorkersByLead: vi.fn().mockResolvedValue([{ id: 'worker-one', sessionId: 'task-one' }]),
      warn: vi.fn(),
    });
    expect(opts.userPrompt).not.toContain('Verified Worker address');
    expect(opts.userPrompt).not.toContain('archived-worker');
  });

  it('reconstructs persisted Worker link, vendor options, and instructions', async () => {
    const opts = baseOpts('worker-session');

    await expect(preparePersistedOrcaSessionStart('worker-session', opts, {
      getSessionRole: vi.fn().mockResolvedValue('worker'),
      getWorkerLink: vi.fn().mockResolvedValue({
        workerId: 'worker-1',
        teamId: 'team-1',
        leadSessionId: 'lead-session',
      }),
      warn: vi.fn(),
    })).resolves.toBe(true);

    expect(opts.orcaRole).toBe('worker');
    expect(opts.vendorOptions).toMatchObject({
      orcaRole: 'worker',
      orcaWorkflowId: 'team-1',
      orcaLeadSessionId: 'lead-session',
      orcaWorkerId: 'worker-1',
      orcaWorkerSessionId: 'worker-session',
    });
    expect(opts.userPrompt).toEqual(expect.any(String));
    expect(opts.userPrompt).not.toHaveLength(0);
  });

  it('does not cache an explicit Orca role as non-Orca before its row is persisted', async () => {
    const opts = {
      ...baseOpts('worker-session'),
      orcaRole: 'worker' as const,
    };
    knownNonOrcaSessionIds.add('worker-session');
    const getSessionRole = vi.fn().mockResolvedValue(null);

    await expect(preparePersistedOrcaSessionStart('worker-session', opts, {
      getSessionRole,
      getWorkerLink: vi.fn(),
      warn: vi.fn(),
    })).resolves.toBe(false);

    expect(getSessionRole).toHaveBeenCalledWith('worker-session');
    expect(knownNonOrcaSessionIds.has('worker-session')).toBe(false);
  });

  it('does not duplicate instructions when project context follows the Orca prompt', async () => {
    const opts = baseOpts('lead-session');
    const deps = {
      getSessionRole: vi.fn().mockResolvedValue('lead' as const),
      getWorkerLink: vi.fn(),
      warn: vi.fn(),
    };

    await preparePersistedOrcaSessionStart('lead-session', opts, deps);
    opts.userPrompt = `${opts.userPrompt}\n\n<project-context-toc>project context</project-context-toc>`;
    const promptWithProjectContext = opts.userPrompt;
    await preparePersistedOrcaSessionStart('lead-session', opts, deps);

    expect(opts.userPrompt).toBe(promptWithProjectContext);
    expect(deps.getSessionRole).toHaveBeenCalledTimes(1);
  });
});
