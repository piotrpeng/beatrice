/**
 * Session agent kind for the review panel's one-shot routing.
 *
 * The one-shot channel picks a provider per agent, so a commit-message request
 * needs the session's agent. Unknown / missing sessions fall back to
 * the sessions table's own default (`cc`).
 */

import { eq } from 'drizzle-orm';

import type { AgentKind } from '@cindy/maker-core';

import { dbToMakerAgentKind } from '../../shared/agentKindConversion.js';
import { getDbClient } from '../localDb/client/current.js';
import { sessions } from '../localDb/schema.js';

export async function readSessionAgentKind(sessionId: string): Promise<AgentKind> {
  const fallback = dbToMakerAgentKind('cc');
  if (!sessionId) return fallback;
  try {
    const [row] = await getDbClient()
      .drizzle.select({ agentKind: sessions.agentKind })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1);
    return row ? dbToMakerAgentKind(row.agentKind) : fallback;
  } catch {
    return fallback;
  }
}
