// Modified by the Kwork project.
import { describe, expect, it, vi } from 'vitest';

import {
  getOrcaWorkspaceInfoReadOnly,
  getOrcaWorkerDiagnosticStatusReadOnly,
  projectOrcaTurnErrorSummary,
  readOrcaWorkerOutputReadOnly,
  type OrcaDiagnosticsDeps,
} from '../orcaDiagnostics';

function createDeps(overrides: Partial<OrcaDiagnosticsDeps> = {}): OrcaDiagnosticsDeps {
  return {
    readActiveTeam: vi.fn(async () => ({
      id: 'team-1',
      leadSessionId: 'lead-1',
      status: 'active',
    })),
    listWorkersByLead: vi.fn(async () => [{
      id: 'worker-1',
      sessionId: 'worker-session-1',
      status: 'done',
      label: 'dev',
      role: 'developer',
      focused: true,
      idleSince: null,
      updatedAt: new Date(Date.now() - 1000).toISOString(),
      session: {
        agentKind: 'codex' as const,
        model: 'gpt-5.5',
        effort: 'high',
        workingDir: '/repo',
      },
    }]),
    getSessionStatus: vi.fn((sessionId) => sessionId === 'worker-session-1' ? 'not_running' : 'active'),
    readLatestAssistantMessage: vi.fn(async () => 'latest assistant output'),
    ...overrides,
  };
}

describe('orca diagnostics read-only helpers', () => {
  it('returns empty workspace info without reading workers when there is no active team', async () => {
    const deps = createDeps({
      readActiveTeam: vi.fn(async () => null),
      listWorkersByLead: vi.fn(async () => {
        throw new Error('listWorkersByLead should not be called without active team');
      }),
    });

    await expect(getOrcaWorkspaceInfoReadOnly(deps, 'lead-without-active-team')).resolves.toEqual({
      ok: true,
      workflow: null,
      ui_capacity: 1,
      worker_count: 0,
      workers: [],
    });

    expect(deps.readActiveTeam).toHaveBeenCalledWith('lead-without-active-team');
    expect(deps.listWorkersByLead).not.toHaveBeenCalled();
  });

  it('matches legacy workspace diagnostic fields', async () => {
    const deps = createDeps();

    const result = await getOrcaWorkspaceInfoReadOnly(deps, 'lead-1');

    expect(result).toMatchObject({
      ok: true,
      workflow: {
        workflow_id: 'team-1',
        lead_session_id: 'lead-1',
        status: 'active',
      },
      ui_capacity: 1,
      worker_count: 1,
      workers: [{
        worker_id: 'worker-1',
        session_id: 'worker-session-1',
        status: 'done',
        session_status: 'not_running',
        restored_from_storage: true,
        label: 'dev',
        role: 'developer',
        agent_kind: 'codex',
        model: 'gpt-5.5',
        effort: 'high',
        focused: true,
        working_dir: '/repo',
      }],
    });
    if (!result.ok) throw new Error('expected ok result');
    expect(result.workers[0]?.idle_ms).toEqual(expect.any(Number));
  });

  it('returns worker_status fields and accepts worker session id as diagnostic ref', async () => {
    const deps = createDeps();

    await expect(getOrcaWorkerDiagnosticStatusReadOnly(
      deps,
      'lead-1',
      'worker-session-1',
    )).resolves.toMatchObject({
      ok: true,
      worker_id: 'worker-1',
      session_id: 'worker-session-1',
      status: 'done',
      session_status: 'not_running',
      restored_from_storage: true,
    });
  });

  it('reads latest assistant output for read_worker', async () => {
    const deps = createDeps();

    await expect(readOrcaWorkerOutputReadOnly(deps, 'lead-1', 'worker-1')).resolves.toMatchObject({
      ok: true,
      worker_id: 'worker-1',
      session_id: 'worker-session-1',
      status: 'done',
      session_status: 'not_running',
      result: 'latest assistant output',
    });
    expect(deps.readLatestAssistantMessage).toHaveBeenCalledWith('worker-session-1');
  });

  it('returns a redacted current-turn error with an ISO timestamp', async () => {
    const deps = createDeps({
      readLatestTurnError: vi.fn(async () => ({
        message: 'provider refused key=sk-liveabcdef123456',
        reason: 'provider-upstream-error',
        sdkError: 'Bearer eyJhbGciOiJIUzI1NiJ9',
        createdAt: 1_770_000_000_000,
      })),
    });

    await expect(readOrcaWorkerOutputReadOnly(deps, 'lead-1', 'worker-1')).resolves.toMatchObject({
      ok: true,
      turnError: {
        message: 'provider refused key=[REDACTED_KEY]',
        sdkError: 'Bearer [REDACTED]',
        createdAt: '2026-02-02T02:40:00.000Z',
      },
    });
  });

  it('redacts every diagnostic field again at the read_worker exit', async () => {
    const deps = createDeps({ readLatestTurnError: vi.fn(async () => ({
      message: 'api_key=secret-value',
      reason: 'token=secret-value',
      sdkError: 'Bearer secret-value',
      toolLoop: JSON.stringify({ nested: [{ token: 'secret-value', detail: 'password=secret-value' }] }),
      createdAt: 1_770_000_000_000,
    })) });
    const result = await readOrcaWorkerOutputReadOnly(deps, 'lead-1', 'worker-1');
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('secret-value');
    expect(serialized).toContain('[REDACTED]');
    expect(deps.readLatestTurnError).toHaveBeenCalledWith('worker-session-1');
    expect(deps.readLatestAssistantMessage).toHaveBeenCalledWith('worker-session-1');
  });

  it('returns null turnError when there is no current error', async () => {
    const deps = createDeps({ readLatestTurnError: vi.fn(async () => null) });
    await expect(readOrcaWorkerOutputReadOnly(deps, 'lead-1', 'worker-1')).resolves.toMatchObject({ turnError: null });
  });

  it('projects only usable string fields and redacts nested tool-loop details', () => {
    expect(projectOrcaTurnErrorSummary({
      message: 'boom key=sk-liveabcdef123456',
      reason: 42,
      toolLoop: { detail: 'token=secret' },
    }, 7)).toEqual({
      message: 'boom key=[REDACTED_KEY]',
      toolLoop: '{"detail":"token=[REDACTED]"}',
      createdAt: 7,
    });
    expect(projectOrcaTurnErrorSummary({ reason: 'missing message' }, 7)).toBeNull();
  });
});
