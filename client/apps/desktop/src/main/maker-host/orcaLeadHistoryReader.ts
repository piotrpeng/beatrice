import type { OrcaLeadHistoryPage, OrcaLeadHistoryReader } from '@cindy/orca-workflow';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';

interface HistoryRow {
  cursor_valid: number;
  id: string | null;
  client_id: string;
  role: string;
  content: string;
  created_at: number;
}

/** Pin the account before any asynchronous worker-link resolution. */
export function captureOrcaLeadHistoryReader(): OrcaLeadHistoryReader {
  const snapshot = getCurrentDbClientSnapshot();
  const boundaryPending = isAppSessionBoundaryPending();
  const ownerKey = activeOwnerScopeKey();
  const assertOwner = (): void => {
    if (!snapshot || boundaryPending || isAppSessionBoundaryPending()
      || getCurrentDbClientSnapshot() !== snapshot || activeOwnerScopeKey() !== ownerKey) {
      throw new Error('Lead history owner changed or unavailable');
    }
  };
  return async (params): Promise<OrcaLeadHistoryPage> => {
    assertOwner();
    const limit = params.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('history limit must be an integer from 1 to 100');
    if (params.cursor !== undefined && (typeof params.cursor !== 'string' || !params.cursor)) throw new Error('invalid history cursor');
    if (![params.workerId, params.workerSessionId, params.workflowId, params.leadSessionId]
      .every(value => typeof value === 'string' && value.length > 0)) throw new Error('invalid history ownership');
    const rows = await snapshot!.client.query<HistoryRow>(`
      WITH owned AS (
        SELECT lead.id AS lead_id, lead.cleared_at
        FROM orca_workers worker
        JOIN orca_teams team ON team.id = worker.team_id
        JOIN sessions worker_session ON worker_session.id = worker.session_id
        JOIN sessions lead ON lead.id = team.lead_session_id
        WHERE worker.id = ? AND worker.session_id = ? AND team.id = ? AND lead.id = ?
          AND team.status = 'active' AND lead.orca_role = 'lead' AND worker_session.orca_role = 'worker'
          AND lead.status NOT IN ('deleted', 'archived') AND worker_session.status NOT IN ('deleted', 'archived')
      ), visible AS (
        SELECT m.id, m.client_id, m.role, m.content, m.created_at, m.rowid AS message_rowid
        FROM messages m JOIN owned ON m.session_id = owned.lead_id
        WHERE m.rewind_at IS NULL AND (owned.cleared_at IS NULL OR m.created_at > owned.cleared_at)
          AND m.role NOT IN ('context_rebuild', 'message_tombstone')
      ), anchor AS (SELECT created_at, message_rowid FROM visible WHERE id = ?),
      page AS (
        SELECT * FROM visible
        WHERE ? IS NULL OR EXISTS (
          SELECT 1 FROM anchor WHERE visible.created_at < anchor.created_at
            OR (visible.created_at = anchor.created_at AND visible.message_rowid < anchor.message_rowid)
        )
        ORDER BY created_at DESC, message_rowid DESC LIMIT ?
      )
      SELECT CASE WHEN ? IS NULL OR EXISTS (SELECT 1 FROM anchor) THEN 1 ELSE 0 END AS cursor_valid,
        page.id, page.client_id, page.role, page.content, page.created_at
      FROM owned LEFT JOIN page ON 1 = 1
      ORDER BY page.created_at DESC, page.message_rowid DESC
    `, [params.workerId, params.workerSessionId, params.workflowId, params.leadSessionId,
      params.cursor ?? null, params.cursor ?? null, limit + 1, params.cursor ?? null]);
    assertOwner();
    if (!rows.length) throw new Error('Lead history ownership no longer matches an active worker/team/Lead');
    if (rows[0].cursor_valid !== 1) throw new Error('history cursor must identify a visible message in this Lead session');
    const visible = rows.filter(row => row.id !== null);
    const hasMore = visible.length > limit;
    const selected = visible.slice(0, limit);
    const nextCursor = hasMore ? selected[selected.length - 1].id : null;
    return {
      worker_id: params.workerId,
      lead_session_id: params.leadSessionId,
      messages: selected.reverse().map(row => {
        let content: unknown = row.content;
        try { content = JSON.parse(row.content); } catch { /* Plain historical text remains readable. */ }
        return { id: row.id!, client_id: row.client_id, role: row.role, content, created_at: row.created_at };
      }),
      next_cursor: nextCursor,
      has_more: hasMore,
    };
  };
}
