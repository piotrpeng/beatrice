// Modified by the Kwork project.
import type { DbClient } from '../localDb/client/DbClient.js';
import {
  assertViewStateCard,
  viewStateCardSql,
  type ViewStateBinding,
  type ViewStateRow,
} from '../localDb/worker/opHandlers/mcpAppViewState.js';
import {
  VIEW_STATE_CAPABILITY,
  viewStateError,
  viewStateSnapshot,
  type ViewStateStorage,
} from './viewState.js';

/** Keep the user-scoped DB client captured for writes that outlive their iframe. */
export function createViewStateStorage(
  client: DbClient,
  binding: ViewStateBinding,
  assertCurrent: () => void,
): ViewStateStorage {
  const storageError = (cause: unknown): never => {
    const code = cause && typeof cause === 'object' && 'code' in cause ? cause.code : undefined;
    throw viewStateError(code === 'MCP_APP_CARD_UNAVAILABLE' || code === 'CINDY_VIEW_STATE_QUOTA_EXCEEDED'
      ? code : 'CINDY_VIEW_STATE_STORAGE_UNAVAILABLE');
  };
  return {
    async read() {
      try {
        assertCurrent();
        const row = await client.queryOne<ViewStateRow>(viewStateCardSql(), [
          binding.sessionId, binding.clientId,
        ]);
        assertCurrent();
        assertViewStateCard(row, binding);
        const state: unknown = row.stateJson === null ? null : JSON.parse(row.stateJson);
        viewStateSnapshot(state);
        return state;
      } catch (error) {
        return storageError(error);
      }
    },
    async save(snapshot) {
      try {
        assertCurrent();
        await client.tx('mcpApps.viewState.save', {
          binding, ...snapshot, maxSessionBytes: VIEW_STATE_CAPABILITY.maxSessionBytes,
        });
      } catch (error) {
        storageError(error);
      }
    },
  };
}
