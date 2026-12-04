import type { WebContents } from 'electron';
import { sameDataOwnerPushStamp, type DataOwnerPushStamp } from '../../shared/dataOwnerPush';

type Reason = 'draft' | 'viewed';
type Protection = { owner: DataOwnerPushStamp; draft?: ReadonlySet<string>; viewed?: ReadonlySet<string> };
const byWindow = new Map<number, Protection>();
const hooked = new Set<number>();

export function reportSoloArchiveProtection(
  sender: WebContents, owner: DataOwnerPushStamp, reason: Reason, ids: readonly string[],
): void {
  let entry = byWindow.get(sender.id);
  if (!entry || !sameDataOwnerPushStamp(entry.owner, owner)) {
    entry = { owner };
    byWindow.set(sender.id, entry);
  }
  if (!hooked.has(sender.id)) {
    hooked.add(sender.id);
    sender.once('destroyed', () => {
      byWindow.delete(sender.id);
      hooked.delete(sender.id);
    });
  }
  entry[reason] = new Set(ids);
}

export function hasSoloArchiveProtection(sessionId: string, owner: DataOwnerPushStamp): boolean {
  for (const entry of byWindow.values()) {
    if (sameDataOwnerPushStamp(entry.owner, owner) &&
      (entry.draft?.has(sessionId) || entry.viewed?.has(sessionId))) return true;
  }
  return false;
}

export function isSoloArchiveProtectionReady(sender: WebContents, owner: DataOwnerPushStamp): boolean {
  const url = sender.getURL();
  if (!url) return false;
  const needsViewed = /#\/(?:cc-agent|settings|issues|skillhub|plugins)(?:[/#?]|$)/.test(url);
  const entry = byWindow.get(sender.id);
  if (!entry) {
    // Cold task windows must publish their account before maintenance can start.
    return !needsViewed && !/#\/team(?:[/#?]|$)/.test(url);
  }
  return sameDataOwnerPushStamp(entry.owner, owner) && entry.draft !== undefined &&
    (!needsViewed || entry.viewed !== undefined);
}
