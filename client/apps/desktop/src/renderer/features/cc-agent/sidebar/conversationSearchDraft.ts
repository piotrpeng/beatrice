// Modified by the Kwork project.
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

/** Window-local draft shared by the inline and collapsed sidebar search.
 * Keep it across view remounts, without storing search text on disk.
 */
let draft = { ownerId: getDataOwnerGeneration().dataOwnerId, query: '' };
const listeners = new Set<() => void>();

export const getSearchDraft = () =>
  draft.ownerId === getDataOwnerGeneration().dataOwnerId ? draft.query : '';
export function setSearchDraft(next: string): void {
  const { dataOwnerId } = getDataOwnerGeneration();
  if (draft.ownerId === dataOwnerId && draft.query === next) return;
  draft = { ownerId: dataOwnerId, query: next };
  for (const listener of listeners) listener();
}
export function subscribeSearchDraft(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
