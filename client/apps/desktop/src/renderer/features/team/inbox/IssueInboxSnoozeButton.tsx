import { useQuery } from '@tanstack/react-query';
import { Clock3 } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { toast } from '@/lib/toast';
import { teamApi } from '../api';
import { TOAST_ACTION_MS } from '../components/motion';
import { TeamTip } from '../components/TeamTip';
import { teamQueryClient } from '../query/client';
import { inboxListKeys } from '../query/queries';
import { refreshSnoozedInbox } from './useInboxList';
import { useTeamShortcut } from '../useTeamShortcut';
import { InboxSnoozeDialog, InboxSnoozeMenu } from './InboxSnooze';

type Snooze = { eligible: boolean; until: string | null };

export function IssueInboxSnoozeButton({ issueId, spaceId }: { issueId: string; spaceId: string }) {
  const { t } = useTranslation('teamInbox');
  const [open, setOpen] = useState(false);
  const [custom, setCustom] = useState(false);
  const path = `/team/v1/issues/${encodeURIComponent(issueId)}/inbox/snooze`;
  const state = useQuery({
    queryKey: [...inboxListKeys.all(spaceId), 'issue-snooze', issueId],
    queryFn: () => teamApi.get<Snooze>(path),
  }, teamQueryClient).data;
  useTeamShortcut('team-snooze-inbox', state?.eligible && !custom ? () => setOpen(true) : null);

  if (!state?.eligible) return null;
  const label = t(state.until ? 'snooze.change' : 'snooze.action');
  const save = async (until: string | null, undo = false) => {
    try {
      const result = await teamApi.put<{ previous_until: string | null }>(path, { until });
      if (!undo) toast.info(t(until ? 'snooze.snoozed' : 'snooze.returned'), {
        duration: TOAST_ACTION_MS,
        action: { label: t('toast.undo'), onClick: () => void save(result.previous_until, true) },
      });
    } catch {
      toast.error(t('snooze.failed'));
    } finally {
      refreshSnoozedInbox(spaceId);
    }
  };
  return (
    <>
      <DropdownMenu open={open} onOpenChange={setOpen}>
        <TeamTip text={label}>
          <DropdownMenuTrigger asChild>
            <button type="button" className="flex size-7 shrink-0 items-center justify-center rounded-md hover:bg-sidebar-item-hover"
              aria-label={label}>
              <Clock3 size={14} />
            </button>
          </DropdownMenuTrigger>
        </TeamTip>
        <DropdownMenuContent align="end">
          <InboxSnoozeMenu snoozed={!!state.until} onSelect={(until) => void save(until)} onCustom={() => setCustom(true)} />
        </DropdownMenuContent>
      </DropdownMenu>
      {custom && <InboxSnoozeDialog initial={state.until} onCancel={() => setCustom(false)} onSave={(until) => {
        setCustom(false);
        void save(until);
      }} />}
    </>
  );
}
