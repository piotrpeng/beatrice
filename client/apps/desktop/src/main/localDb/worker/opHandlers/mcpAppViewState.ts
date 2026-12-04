// Modified by the Kwork project.
import type Database from 'better-sqlite3';

export interface ViewStateBinding {
  sessionId: string;
  clientId: string;
  serverId: string;
  serverRevision: string;
  resourceUri: string;
  toolName: string;
}

export interface ViewStateRow {
  id: string;
  content: string;
  meta: string | null;
  stateJson: string | null;
  byteLength: number | null;
  serverId: string | null;
  serverRevision: string | null;
  resourceUri: string | null;
  toolName: string | null;
}

export interface SaveMcpAppViewStateArgs {
  binding: ViewStateBinding;
  json: string | null;
  bytes: number;
  maxSessionBytes: number;
}

// The inline DB worker also embeds these functions.
export function viewStateCardSql(): string {
  return `SELECT m.id, m.content, m.agent_meta AS meta, v.state_json AS stateJson,
    v.byte_length AS byteLength, v.server_id AS serverId, v.server_revision AS serverRevision,
    v.resource_uri AS resourceUri, v.tool_name AS toolName
    FROM messages m JOIN sessions s ON s.id = m.session_id
    LEFT JOIN mcp_app_view_states v ON v.message_id = m.id
    WHERE m.session_id = ? AND m.client_id = ? AND m.role = 'assistant'
    AND m.rewind_at IS NULL AND s.status = 'active'
    AND (s.cleared_at IS NULL OR m.created_at > s.cleared_at) LIMIT 1`;
}

export function assertViewStateCard(
  row: ViewStateRow | undefined,
  binding: ViewStateBinding,
): asserts row is ViewStateRow {
  let valid = false;
  try {
    const card = row && JSON.parse(row.content)?.mcpApp;
    valid = !!row && JSON.parse(row.meta ?? 'null')?.mcpApp === true && card?.version === 1 &&
      card.serverId === binding.serverId && card.serverRevision === binding.serverRevision &&
      card.resourceUri === binding.resourceUri && card.resourceUri.startsWith('ui://') &&
      card.tool?.name === binding.toolName && card.tool.inputSchema?.type === 'object' &&
      card.arguments && typeof card.arguments === 'object' && !Array.isArray(card.arguments) &&
      (!card.result || Array.isArray(card.result.content)) &&
      (row.stateJson === null || (row.serverId === binding.serverId &&
        row.serverRevision === binding.serverRevision && row.resourceUri === binding.resourceUri &&
        row.toolName === binding.toolName));
  } catch { /* Invalid or replaced cards cannot access drafts. */ }
  if (!valid) throw Object.assign(new Error('MCP_APP_CARD_UNAVAILABLE'), { code: 'MCP_APP_CARD_UNAVAILABLE' });
}

export function saveMcpAppViewState(db: Database.Database, args: unknown): void {
  const { binding, json, bytes, maxSessionBytes } = args as SaveMcpAppViewStateArgs;
  db.transaction(() => {
    const row = db.prepare(viewStateCardSql()).get(binding.sessionId, binding.clientId) as
      ViewStateRow | undefined;
    assertViewStateCard(row, binding);
    if (json === null) {
      db.prepare('DELETE FROM mcp_app_view_states WHERE message_id = ?').run(row.id);
      return;
    }
    const total = db.prepare(
      'SELECT COALESCE(SUM(byte_length), 0) AS bytes FROM mcp_app_view_states WHERE session_id = ?',
    ).get(binding.sessionId) as { bytes: number };
    if (total.bytes - (row.byteLength ?? 0) + bytes > maxSessionBytes)
      throw Object.assign(new Error('CINDY_VIEW_STATE_QUOTA_EXCEEDED'), {
        code: 'CINDY_VIEW_STATE_QUOTA_EXCEEDED',
      });
    db.prepare(`INSERT INTO mcp_app_view_states
      (message_id, session_id, server_id, server_revision, resource_uri, tool_name, state_json, byte_length)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(message_id) DO UPDATE SET
      state_json = excluded.state_json, byte_length = excluded.byte_length`).run(
      row.id, binding.sessionId, binding.serverId, binding.serverRevision, binding.resourceUri,
      binding.toolName, json, bytes,
    );
  })();
}
