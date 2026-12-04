import type { IssueCatalog } from './catalog';

interface Execution {
  employee_id: string;
  employee_name: string;
  usage_squad_id?: string | null;
  status?: string;
}

export interface ExecutionActor {
  id: string;
  name: string;
  type: 'squad' | 'employee';
  working: boolean;
}

export function executionActors(runs: readonly Execution[], catalog: Pick<IssueCatalog, 'squads' | 'actorName'>) {
  const actors = new Map<string, ExecutionActor>();
  for (const run of runs) {
    const squad = run.usage_squad_id ? catalog.squads.find((row) => row.id === run.usage_squad_id) : undefined;
    const type = squad ? 'squad' : 'employee';
    const id = squad?.id ?? run.employee_id;
    const name = catalog.actorName(type, id) || squad?.name || run.employee_name;
    const key = `${type}:${id}`;
    const working = run.status === undefined || run.status === 'running' || !!actors.get(key)?.working;
    actors.set(key, { id, name, type, working });
  }
  return [...actors.values()].sort((a, b) => Number(b.working) - Number(a.working));
}
