import {
  captureOrcaDeliveryBaselines,
  evaluateOrcaDeliveryScope,
  type OrcaDeliveryLiveSnapshot,
  type OrcaDeliverySessionRowSnapshot,
} from './orcaTeamService.js';

/** Host-only callback; never serialize it into an IPC/MCP request. */
export type OrcaTaskActionGuard = () => Promise<void>;

export interface OrcaTaskActionAuthorityDeps {
  /** Bound to the captured DB epoch; checks account boundary before and after I/O. */
  assertOwnerCurrent(): void;
  readSessionRow(sessionId: string): Promise<OrcaDeliverySessionRowSnapshot | null>;
  getLiveSession(sessionId: string): OrcaDeliveryLiveSnapshot | null;
  getActiveTeamByLead(sessionId: string): Promise<{ id: string } | null>;
}

/** Uses the same persisted/runtime permission baselines as delayed Orca delivery. */
export function createOrcaTaskActionAuthority(deps: OrcaTaskActionAuthorityDeps) {
  return {
    async capture(leadSessionId: string, options: { requireActiveTeam?: boolean } = {}): Promise<OrcaTaskActionGuard> {
      deps.assertOwnerCurrent();
      const row = await deps.readSessionRow(leadSessionId);
      deps.assertOwnerCurrent();
      if (!row || row.status === 'deleted' || row.status === 'archived') {
        throw new Error('PERMISSION_DENIED: Orca task is no longer active');
      }
      const baselines = captureOrcaDeliveryBaselines({ row, live: deps.getLiveSession(leadSessionId) });
      const team = await deps.getActiveTeamByLead(leadSessionId);
      deps.assertOwnerCurrent();
      if (options.requireActiveTeam !== false && !team) {
        throw new Error('PERMISSION_DENIED: Orca team is no longer active');
      }
      const guard = async () => {
        deps.assertOwnerCurrent();
        if (options.requireActiveTeam !== false) {
          const currentTeam = await deps.getActiveTeamByLead(leadSessionId);
          deps.assertOwnerCurrent();
          if (currentTeam?.id !== team?.id) throw new Error('PERMISSION_DENIED: Orca team ownership changed');
        }
        const currentRow = await deps.readSessionRow(leadSessionId);
        deps.assertOwnerCurrent();
        if (currentRow?.status === 'archived') throw new Error('PERMISSION_DENIED: Orca task is archived');
        const verdict = evaluateOrcaDeliveryScope({ ...baselines, row: currentRow, live: deps.getLiveSession(leadSessionId) });
        if (verdict !== 'ok') throw new Error(`PERMISSION_DENIED: Orca task authority changed (${verdict})`);
      };
      await guard();
      return guard;
    },
  };
}
