import { createContext, useContext } from 'react';

/** A floating conversation can enter its full view before opening a sidebar panel. */
export const SidebarActionNavigation = createContext<(() => Promise<void>) | null>(null);

export function useSidebarActionNavigation() {
  return useContext(SidebarActionNavigation);
}
