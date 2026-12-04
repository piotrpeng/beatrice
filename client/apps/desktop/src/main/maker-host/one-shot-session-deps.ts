/**
 * Default routing deps for the one-shot channel (session titles, commit
 * messages): which provider a session belongs to, and which providers are
 * connected right now.
 *
 * Without these the one-shot path has no provider to route to and returns null,
 * so every caller wires the same pair — hence one place for it.
 */

import { eq } from 'drizzle-orm';

import type { AgentKind } from '@cindy/maker-core';
import { connectedProvidersForAgent, type ProviderView } from '@cindy/model-providers';

import { getDbClient } from '../localDb/client/current.js';
import { sessions } from '../localDb/schema.js';
import { getDesktopProviderService } from './createDesktopProviderService.js';

/** `sessions.provider_id` (race-free explicit source). Missing/empty → null. */
export async function readSessionProviderIdFromDb(sessionId: string): Promise<string | null> {
  if (!sessionId) return null;
  try {
    const [row] = await getDbClient()
      .drizzle.select({ providerId: sessions.providerId })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1);
    return row?.providerId ?? null;
  } catch {
    return null;
  }
}

/** Providers connected for this agent right now. Failure → [] (skip one-shot). */
export async function listConnectedProvidersForAgent(agentKind: AgentKind): Promise<ProviderView[]> {
  try {
    const all = await getDesktopProviderService().listProviders({ allowSideEffects: true });
    return connectedProvidersForAgent(all, agentKind);
  } catch {
    return [];
  }
}

export function oneShotSessionDeps() {
  return {
    readSessionProviderId: readSessionProviderIdFromDb,
    listConnectedProviders: listConnectedProvidersForAgent,
  };
}
