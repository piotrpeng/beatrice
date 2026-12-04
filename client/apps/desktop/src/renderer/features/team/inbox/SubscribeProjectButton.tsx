import { useMutation, useQuery } from '@tanstack/react-query';
import { Bell, BellOff } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { toast } from '@/lib/toast';

import { teamApi } from '../api';
import { TeamTip } from '../components/TeamTip';
import { refreshTeamQueries, teamQueryClient } from '../query/client';
import { issueKeys, projectKeys } from '../query/queries';

export function SubscribeProjectButton({ projectId, spaceId }: { projectId: string; spaceId: string }) {
  const { t } = useTranslation('teamInbox');
  const path = `/team/v1/projects/${encodeURIComponent(projectId)}/subscription`;
  const key = [...projectKeys.all(spaceId), projectId, 'subscription'] as const;
  const { data, isError, refetch } = useQuery({
    queryKey: key,
    queryFn: () => teamApi.get<{ subscribed: boolean }>(path),
  }, teamQueryClient);
  const toggle = useMutation({
    mutationFn: (subscribed: boolean) => teamApi.put<{ subscribed: boolean }>(path, { subscribed }),
    onSuccess: (next) => {
      teamQueryClient.setQueryData(key, next);
      void refreshTeamQueries({
        queryKey: issueKeys.all(spaceId),
        predicate: ({ queryKey }) => (queryKey[2] === 'list' || queryKey[2] === 'facets')
          && new URLSearchParams(String(queryKey[3]).split('?')[1]).get('subscribed') === 'true',
      });
      void teamQueryClient.invalidateQueries({
        predicate: (q) => q.queryKey[0] === 'issue-detail' && q.queryKey.at(-1) === 'subscribers',
      });
    },
    onError: () => toast.error(t('project_subscription.failed')),
  }, teamQueryClient);
  const active = data?.subscribed === true;
  const label = t(isError ? 'project_subscription.retry' : active ? 'project_subscription.unsubscribe' : 'project_subscription.subscribe');
  const hint = t(active ? 'project_subscription.unsubscribe_hint' : 'project_subscription.subscribe_hint');
  const tip = isError ? label : <>{label}{' '}<span className="block">{hint}</span></>;
  return (
    <TeamTip text={tip} contentClassName="break-words">
      <Button
        variant="secondary"
        tone="quiet"
        size="sm"
        compact
        className="shrink-0"
        aria-label={label}
        aria-pressed={active}
        disabled={(!data && !isError) || toggle.isPending}
        onClick={() => isError ? void refetch() : toggle.mutate(!active)}
      >
        {active ? <Bell size={14} fill="currentColor" /> : <BellOff size={14} />}
      </Button>
    </TeamTip>
  );
}
