import { useCallback, useEffect, useMemo, useState } from 'react';

import { sidebarOwnerStorageKey } from '@/lib/sidebarOwnerStorage';
import type { UseSidebarFilterReturn } from './useSidebarFilter';
import {
  gcProjectsAgainstActive,
  loadLastActivity,
  loadProjects,
  loadVendor,
  nextProjectsAfterToggle,
  removeInboxProjectSelection,
  INBOX_PROJECTS_KEY,
  INBOX_PROJECTS_CHANGED,
  type FilterProjects,
  persistLastActivity,
  persistProjects,
  persistVendor,
} from './helpers/sidebarFilterCore';

export function useInboxFilter(owner: string | null, filter: UseSidebarFilterReturn) {
  const vendorKey = `cc-agent.solo-inbox.filter.vendor:${owner}`;
  const activityKey = `cc-agent.solo-inbox.filter.lastActivity:${owner}`;
  const projectsKey = INBOX_PROJECTS_KEY;
  const [projects, setProjects] = useState(() => loadProjects(owner, projectsKey));
  const [vendor, setVendor] = useState(() => loadVendor(vendorKey));
  const [lastActivity, setLastActivity] = useState(() => loadLastActivity(activityKey));
  const projectsAsSet = useMemo(() => projects === 'all' ? null : new Set(projects), [projects]);
  const isSessionContentFiltered = projects !== 'all' || vendor !== 'all' || lastActivity !== 'all';

  const updateProjects = (next: ReturnType<typeof loadProjects>) => {
    setProjects(next);
    persistProjects(next, owner, projectsKey);
  };
  const updateVendor = (next: ReturnType<typeof loadVendor>) => {
    setVendor(next);
    persistVendor(next, vendorKey);
  };
  const updateActivity = (next: ReturnType<typeof loadLastActivity>) => {
    setLastActivity(next);
    persistLastActivity(next, activityKey);
  };
  useEffect(() => {
    const onRemoved = (event: Event) => {
      const { detail } = event as CustomEvent<{ owner: string | null; projects: FilterProjects }>;
      if (detail.owner === owner) setProjects(detail.projects);
    };
    const onStorage = (event: StorageEvent) => {
      if (owner && event.key === sidebarOwnerStorageKey(projectsKey, owner))
        setProjects(loadProjects(owner, projectsKey));
    };
    window.addEventListener(INBOX_PROJECTS_CHANGED, onRemoved);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(INBOX_PROJECTS_CHANGED, onRemoved);
      window.removeEventListener('storage', onStorage);
    };
  }, [owner, projectsKey]);
  const removeProjects = useCallback((keys: readonly string[]) =>
    removeInboxProjectSelection(owner, keys), [owner]);
  return {
    ...filter,
    status: 'all',
    projects, projectsAsSet, vendor, lastActivity,
    isSessionContentFiltered,
    isFilterActive: isSessionContentFiltered,
    removeProjects,
    setProjectsAll: () => updateProjects('all'),
    toggleProject: (key) => updateProjects(nextProjectsAfterToggle(projects, key, window.electronAPI.platform)),
    setVendor: updateVendor,
    setLastActivity: updateActivity,
    resetContentFilters: () => {
      updateProjects('all');
      updateVendor('all');
      updateActivity('all');
    },
    gc: (keys) => {
      const next = gcProjectsAgainstActive(projects, keys, window.electronAPI.platform);
      if (next !== projects) updateProjects(next);
    },
  } satisfies UseSidebarFilterReturn;
}
