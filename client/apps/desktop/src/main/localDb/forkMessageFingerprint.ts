import { createHash } from 'node:crypto';

interface ForkMessageContent {
  clientId: string;
  role: string;
  content: string;
  toolUseId: string | null;
  agentMeta: string | null;
  agentKind: string | null;
  createdAt: number;
}

export function fingerprintForkMessages(rows: readonly ForkMessageContent[]): string {
  const hash = createHash('sha256');
  for (const row of rows) {
    hash.update(JSON.stringify([
      row.clientId, row.role, row.content, row.toolUseId, row.agentMeta, row.agentKind, row.createdAt,
    ]));
    hash.update('\n');
  }
  return hash.digest('hex');
}
