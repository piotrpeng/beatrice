import { Clock3 } from 'lucide-react';
import * as Dialog from '@radix-ui/react-dialog';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import {
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '@/components/ui/dropdown-menu';

import { localDateKey } from './inboxModel';
import { DialogHeader } from '../issues/DialogHeader';

const PRESETS = [
  ['one_hour', 1, 0],
  ['three_hours', 3, 0],
  ['one_day', 0, 1],
  ['three_days', 0, 3],
  ['one_week', 0, 7],
] as const;
const MAX_DELAY_MS = 366 * 24 * 60 * 60 * 1000;

export function presetSnoozeTime(now: Date, hours: number, days: number): string {
  const time = new Date(now);
  if (hours) return new Date(time.getTime() + hours * 60 * 60 * 1000).toISOString();
  const hour = time.getHours();
  time.setDate(time.getDate() + days);
  if (hour >= 22 || hour < 6) {
    time.setHours(9, 0, 0, 0);
  }
  return time.toISOString();
}

export function InboxSnoozeMenu({ onSelect, onCustom, snoozed, nested = false }: {
  onSelect: (until: string | null) => void;
  onCustom: () => void;
  snoozed: boolean;
  nested?: boolean;
}) {
  const { t, i18n } = useTranslation('teamInbox');
  const now = new Date();
  const options = (
    <>
      {PRESETS.map(([key, hours, days]) => {
        const until = presetSnoozeTime(now, hours, days);
        return (
          <DropdownMenuItem key={key} onSelect={() => onSelect(until)}>
            <span className="shrink-0">{t(`snooze.${key}`)}</span>
            <span className="ml-auto shrink-0 pl-4 text-xs text-muted-foreground" aria-hidden>
              {new Date(until).toLocaleString(i18n?.language, { weekday: 'short', hour: 'numeric', minute: '2-digit' })}
            </span>
          </DropdownMenuItem>
        );
      })}
      <DropdownMenuItem onSelect={onCustom}>{t('snooze.custom')}</DropdownMenuItem>
    </>
  );
  return (
    <>
      {nested ? <DropdownMenuSub>
        <DropdownMenuSubTrigger>
          <Clock3 size={14} className="mr-2 shrink-0" />
          {t(snoozed ? 'snooze.change' : 'snooze.action')}
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent>
          {options}
        </DropdownMenuSubContent>
      </DropdownMenuSub> : options}
      {snoozed && <DropdownMenuItem onSelect={() => onSelect(null)}>{t('snooze.return_now')}</DropdownMenuItem>}
    </>
  );
}

function localInputValue(date: Date): string {
  return `${localDateKey(date)}T${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

export function InboxSnoozeDialog({ initial, onCancel, onSave }: {
  initial?: string | null;
  onCancel: () => void;
  onSave: (until: string) => void;
}) {
  const { t } = useTranslation('teamInbox');
  const now = Date.now();
  const [value, setValue] = useState(() => localInputValue(initial ? new Date(initial) : new Date(now + 60 * 60 * 1000)));
  const time = new Date(value);
  const timestamp = time.getTime();
  const valid = timestamp > now && timestamp <= now + MAX_DELAY_MS;
  return (
    <Dialog.Root open onOpenChange={(open) => { if (!open) onCancel(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-50" />
        <Dialog.Content aria-describedby={undefined} className="modal-panel fixed left-1/2 top-1/2 z-50 w-[calc(100%-2rem)] max-w-sm -translate-x-1/2 -translate-y-1/2">
          <DialogHeader title={t('snooze.custom')} />
          <form className="flex flex-col gap-4 p-4" onSubmit={(event) => {
            event.preventDefault();
            if (valid) onSave(time.toISOString());
          }}>
            <input
              type="datetime-local"
              aria-label={t('snooze.custom')}
              value={value}
              min={localInputValue(new Date(now + 60 * 1000))}
              max={localInputValue(new Date(now + MAX_DELAY_MS))}
              onChange={(e) => setValue(e.target.value)}
              className="w-full rounded-md border border-[var(--border-default)] bg-transparent px-3 py-2 text-sm"
            />
            <div className="flex justify-end gap-2">
              <Button type="button" variant="secondary" onClick={onCancel}>{t('snooze.cancel')}</Button>
              <Button type="submit" disabled={!valid}>{t('snooze.save')}</Button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
