import { useSyncExternalStore } from 'react';
import {
  getSelectedTaskTagFilter,
  setSelectedTaskTagFilter,
  subscribeTaskTagFilter,
} from './taskTagFilter';

export function useTaskTagFilter(): {
  selectedTagId: string | null;
  setSelectedTagId: (tagId: string | null) => void;
} {
  const selectedTagId = useSyncExternalStore(
    subscribeTaskTagFilter,
    getSelectedTaskTagFilter,
    () => null,
  );
  return { selectedTagId, setSelectedTagId: setSelectedTaskTagFilter };
}
