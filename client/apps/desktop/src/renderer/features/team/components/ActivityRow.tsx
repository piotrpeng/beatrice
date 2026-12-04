import type { ComponentPropsWithoutRef, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';

import { ActorFace, useActorFace } from '../avatar/ActorAvatar';

function relativeTime(date: Date, language: string) {
  const seconds = Math.round((date.getTime() - Date.now()) / 1000);
  const formatter = new Intl.RelativeTimeFormat(language, { numeric: 'auto' });
  if (Math.abs(seconds) < 60) return formatter.format(0, 'second');
  if (Math.abs(seconds) < 3600) return formatter.format(Math.trunc(seconds / 60), 'minute');
  if (Math.abs(seconds) < 86400) return formatter.format(Math.trunc(seconds / 3600), 'hour');
  return formatter.format(Math.trunc(seconds / 86400), 'day');
}

interface ActivityRowProps extends ComponentPropsWithoutRef<'li'> {
  actor: { type: string; id: string | null; name?: string };
  systemLabel: string;
  action: ReactNode;
  timestamp: string;
  subject?: ReactNode;
}

export function ActivityRow({ actor, systemLabel, action, timestamp, subject, children, className, ...attributes }: ActivityRowProps) {
  const { i18n } = useTranslation();
  const { name } = useActorFace(actor.type, actor.id, actor.name);
  const actorName = name || systemLabel;
  const date = new Date(timestamp);
  const time = Number.isFinite(date.getTime()) && (
    <time dateTime={timestamp} title={date.toLocaleString(i18n.language)}
      className="max-w-24 shrink-0 truncate text-xs tabular-nums leading-5 text-[var(--text-secondary)]">
      {relativeTime(date, i18n.language)}
    </time>
  );

  return (
    <li {...attributes} className={cn('grid min-w-0 items-start gap-x-2 py-2 text-13',
        subject ? 'grid-cols-[auto_minmax(0,1fr)]' : 'grid-cols-[auto_minmax(0,1fr)_auto]', className)}>
      <span aria-hidden className="shrink-0">
        <ActorFace type={actor.type} id={actor.id} name={actorName} size="sm" />
      </span>
      <div className="min-w-0">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-[var(--text-secondary)]">
          <span className="max-w-full truncate font-medium text-[var(--text-primary)]" title={actorName}>{actorName}</span>
          {action}
        </div>
        {subject && <div className="mt-0.5 flex min-w-0 items-center justify-between gap-2">{subject}{time}</div>}
        {children && <div className="mt-0.5 min-w-0 space-y-1">{children}</div>}
      </div>
      {!subject && time}
    </li>
  );
}
