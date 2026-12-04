// Modified by the Kwork project.
import { and, desc, eq, gte, isNull, sql } from 'drizzle-orm';

import { normalizeDbAgentKind } from '../../shared/agentKindConversion.js';
import { isAwbBackedSession } from '../../shared/awbProfile.js';
import { isAwbProductModeEnabled } from '../../shared/awbProductMode.js';
import type { InterruptedResumeCandidate } from '../../shared/interruptedTurn.js';
import { formatIslandToolDetail } from '../agent-island/toolDetail.js';
import { createLocalizedToolRowWording } from '../agent-island/toolWording.js';
import { createAwbNodeClient } from '../awb/controlPlane.js';
import { decodeAwbSdkSessionId } from '../awb/chatTransport.js';
import { getDbClient } from './client/current.js';
import { messages, sessions } from './schema.js';
import { interruptedPendingSessionConditions } from './sessionActiveTurn.js';

const AWB_BATCH_LIMIT = 100;

function startupCandidateConditions() {
  return [...interruptedPendingSessionConditions(), isNull(sessions.hiddenAt)];
}

export async function isStartupResumeCandidate(sessionId: string, startedAt: number): Promise<boolean> {
  const [row] = await getDbClient().drizzle
    .select({ id: sessions.id })
    .from(sessions)
    .where(and(...startupCandidateConditions(), eq(sessions.id, sessionId), eq(sessions.activeTurnStartedAt, startedAt)))
    .limit(1);
  return row !== undefined;
}

export async function listInterruptedResumeCandidates(
  isBusy: (sessionId: string) => boolean,
  isOwnerCurrent: () => boolean,
): Promise<InterruptedResumeCandidate[]> {
  const db = getDbClient().drizzle;
  const rows = (await db.select({
    id: sessions.id,
    title: sessions.title,
    workingDir: sessions.workingDir,
    remoteHostId: sessions.remoteHostId,
    agentKind: sessions.agentKind,
    startedAt: sessions.activeTurnStartedAt,
    awbSessionId: sessions.awbSessionId,
    sdkSessionId: sessions.sdkSessionId,
  }).from(sessions).where(and(...startupCandidateConditions())))
    .filter((row) => row.startedAt !== null && row.workingDir && !isBusy(row.id));
  if (!isOwnerCurrent()) return [];

  const ownedServerRows = new Map<string, string>();
  for (const row of rows) {
    if (!isAwbBackedSession(row.workingDir, row.remoteHostId)) continue;
    const binding = row.awbSessionId || decodeAwbSdkSessionId(row.sdkSessionId);
    if (binding) ownedServerRows.set(row.id, binding);
  }
  const serverIds = [...new Set(ownedServerRows.values())];
  const allowedBindings = new Set<string>();
  if (serverIds.length > 0) {
    const client = createAwbNodeClient();
    for (let i = 0; i < serverIds.length && isOwnerCurrent(); i += AWB_BATCH_LIMIT) {
      const { session_ids } = await client.rpc<{ session_ids: string[] }>(
        'session_interrupted_resume_candidates',
        { session_ids: serverIds.slice(i, i + AWB_BATCH_LIMIT) },
        { timeoutMs: 8_000 },
      );
      for (const id of session_ids) allowedBindings.add(id);
    }
  }
  if (!isOwnerCurrent()) return [];

  const wording = createLocalizedToolRowWording();
  const candidates = await Promise.all(rows.map(async (row) => {
    const { id, title, workingDir, remoteHostId, startedAt } = row;
    if (startedAt === null || isBusy(row.id)) return null;
    const serverBacked = isAwbBackedSession(row.workingDir, row.remoteHostId);
    if (serverBacked) {
      const binding = ownedServerRows.get(row.id);
      if (!binding || !allowedBindings.has(binding)) return null;
    } else if (isAwbProductModeEnabled()) {
      return null;
    }

    const inTurn = and(
      eq(messages.sessionId, row.id),
      isNull(messages.rewindAt),
      gte(messages.createdAt, startedAt),
    );
    // The latest row gives the interruption time. A separate indexed read finds
    // the last tool even when progress or an assistant message was written later.
    const [latest] = await db.select({ time: messages.createdAt }).from(messages)
      .where(inTurn).orderBy(desc(messages.createdAt), desc(sql`rowid`)).limit(1);
    const [tool] = await db.select({ content: messages.content }).from(messages)
      .where(and(inTurn, eq(messages.role, 'tool_use')))
      .orderBy(desc(messages.createdAt), desc(sql`rowid`)).limit(1);

    let activity: string | null = null;
    if (tool?.content) {
      try {
        const details = JSON.parse(tool.content) as { toolName?: unknown; input?: unknown } | null;
        if (typeof details?.toolName === 'string') {
          activity = formatIslandToolDetail(details.toolName, details.input, { wording });
        }
      } catch {
        // An old tool row without structured content does not affect eligibility.
      }
    }
    return {
      session: { id, title, workingDir, remoteHostId, agentKind: normalizeDbAgentKind(row.agentKind) },
      startedAt,
      interruptedAt: latest?.time ?? startedAt,
      activity,
    };
  }));
  return isOwnerCurrent()
    ? candidates.filter((candidate) => candidate !== null).sort((a, b) => b.interruptedAt - a.interruptedAt)
    : [];
}
