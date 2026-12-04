import { useQuery } from '@tanstack/react-query';
import { useCCSessions } from '@/hooks/useCCSessions';
import { useAgentIslandActivities } from '@/state/agentIslandActivity';
import { useSessionAttentionKindsWithOrcaLeads } from '@/features/cc-agent/lib/orcaLeadWorkerAttention';
import { teamPath } from '@/features/team/nav';
import { groupKey } from '@/features/team/inbox/inboxModel';
import { getInboxPage } from '@/features/team/inbox/useInboxList';
import { activeRunsOptions, inboxListKeys } from '@/features/team/query/queries';
import { teamQueryClient } from '@/features/team/query/client';

export interface TrayActivityRow {
  id: string;
  title: string;
  trailing?: string;
  open: () => void;
}

type OpenRoute = (path: string) => void;

export function useSoloTrayActivity(open: OpenRoute) {
  const { sessions, isLoading, error, refreshSessions } = useCCSessions();
  const attention = useSessionAttentionKindsWithOrcaLeads();
  const activity = useAgentIslandActivities();
  const unread: TrayActivityRow[] = [];
  const running: TrayActivityRow[] = [];
  for (const session of sessions) {
    if (session.orcaRole === 'worker' || session.hiddenAt || !session.title.trim()) continue;
    const id = session.id;
    const row = { id, title: session.title, open: () => open(`/cc-agent/${encodeURIComponent(id)}`) };
    if (attention.has(id)) unread.push(row);
    const state = activity.get(id);
    if (state?.phase === 'running' || state?.currentTurnActive) running.push(row);
  }
  const common = { loading: isLoading, failed: !!error };
  return { unread: { ...common, rows: unread }, running: { ...common, rows: running }, refresh: (): void => { void refreshSessions(); } };
}

export function useTeamTrayActivity(spaceId: string, open: OpenRoute) {
  const space = encodeURIComponent(spaceId);
  const filter = 'unread_only=true&limit=12';
  const inbox = useQuery({
    queryKey: [...inboxListKeys.all(spaceId), 'tray', filter],
    queryFn: ({ signal }) => getInboxPage(`/team/v1/spaces/${space}/inbox`, filter, undefined, undefined, signal),
  }, teamQueryClient);
  const runs = useQuery(activeRunsOptions(spaceId), teamQueryClient);
  const running = new Map<string, TrayActivityRow>();
  for (const run of runs.data ?? []) {
    if (run.status !== 'running' || !run.issue_id || !run.issue_title) continue;
    const id = run.issue_id;
    running.set(id, { id, title: run.issue_title, open: () => open(teamPath(spaceId, `issues/${encodeURIComponent(id)}`)) });
  }
  const unread = (inbox.data?.items ?? []).map((item) => ({
    id: item.id,
    title: item.goal_title || item.issue_title || item.title,
    open: () => open(teamPath(spaceId, `inbox?issue=${encodeURIComponent(groupKey(item))}`)),
  }));
  return {
    unread: { rows: unread, loading: inbox.isPending, failed: inbox.isError },
    running: { rows: [...running.values()], loading: runs.isPending, failed: runs.isError },
    refresh: () => { void inbox.refetch(); void runs.refetch(); },
  };
}
