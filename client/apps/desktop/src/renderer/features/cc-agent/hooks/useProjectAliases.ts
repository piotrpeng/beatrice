// Modified by the Kwork project.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { createLogger } from '@/lib/logger';
import type { ProjectAlias, ProjectIcon } from '../../../../shared/projectAliases';
import { listProjectAliases, onProjectAliasesChanged, setProjectAlias } from '@/lib/projectAliasService';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

const log = createLogger('useProjectAliases');
const emptyRows: ProjectAlias[] = [];

function toAliasMap(rows: readonly ProjectAlias[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const row of rows) {
    if (!row.projectKey || !row.alias) continue;
    map.set(row.projectKey, row.alias);
  }
  return map;
}

export function useProjectAliases(): {
  aliases: ReadonlyMap<string, string>;
  icons: ReadonlyMap<string, ProjectIcon>;
  ready: boolean;
  updateAlias: (projectKey: string, alias: string, icon?: ProjectIcon | null) => Promise<void>;
} {
  const owner = getDataOwnerGeneration();
  const [snapshot, setSnapshot] = useState<{ owner: DataOwnerGeneration; rows: ProjectAlias[] }>();
  const request = useRef(0);
  const rows = snapshot?.owner === owner ? snapshot.rows : emptyRows;

  const refresh = useCallback(async () => {
    const scope = getDataOwnerGeneration();
    const sequence = ++request.current;
    try {
      const rows = await listProjectAliases();
      if (sequence === request.current && isDataOwnerGenerationCurrent(scope)) {
        setSnapshot({ owner: scope, rows });
      }
    } catch (err) {
      log.warn('failed to load project aliases', err);
    }
  }, []);

  useEffect(() => {
    void refresh();
    return onProjectAliasesChanged(() => {
      void refresh();
    });
  }, [owner, refresh]);

  const aliases = useMemo(() => toAliasMap(rows), [rows]);
  const icons = useMemo(() => {
    const next = new Map<string, ProjectIcon>();
    for (const row of rows) if (row.icon) next.set(row.projectKey, row.icon);
    return next;
  }, [rows]);

  const updateAlias = useCallback(async (projectKey: string, alias: string, icon?: ProjectIcon | null) => {
    const scope = getDataOwnerGeneration();
    const saved = await setProjectAlias(projectKey, alias.trim(), icon);
    if (isDataOwnerGenerationCurrent(scope)) {
      request.current += 1;
      setSnapshot((previous) => ({
        owner: scope,
        rows: [
          ...(saved ? [saved] : []),
          ...(previous?.owner === scope ? previous.rows.filter((row) => row.projectKey !== projectKey) : []),
        ],
      }));
      void refresh();
    }
  }, [refresh]);

  return { aliases, icons, ready: snapshot?.owner === owner, updateAlias };
}
