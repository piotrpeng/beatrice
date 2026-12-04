/**
 * 「新建数字员工」对话栏还没开口时，列出没建完的 AI 起草（照 Multica unfinished-drafts）：只有一份就一键接着做，
 * 多份展开成列表，每行显示名称和最后一句，点哪份接哪份。
 */
import { ChevronRight, MessageSquare } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Collapse } from '@/components/ui/collapse';
import { cn } from '@/lib/utils';

import { CHEVRON_MOTION } from '../components/motion';

import type { DraftSessionSummary } from './types';

export function UnfinishedDrafts({ sessions, onResume }: { sessions: DraftSessionSummary[]; onResume: (id: string) => void }) {
  const { t } = useTranslation('teamEmployees');
  const [open, setOpen] = useState(false);
  if (!sessions.length) return null;
  const only = sessions.length === 1 ? sessions[0] : null;
  return (
    <div className="w-full text-left">
      <button
        type="button"
        aria-expanded={only ? undefined : open}
        onClick={() => (only ? onResume(only.id) : setOpen((v) => !v))}
        className="flex w-full items-center gap-2.5 rounded-[10px] border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)] px-3 py-2.5 text-left text-13 transition-colors hover:border-[var(--text-tertiary)]"
      >
        <MessageSquare size={15} className="shrink-0 text-[var(--text-secondary)]" />
        <span className="min-w-0 flex-1">{t('create.drafts.banner', { count: sessions.length })}</span>
        <ChevronRight size={14} className={cn(CHEVRON_MOTION, open && 'rotate-90')} />
      </button>
      <Collapse open={!only && open}>
        <ul className="mt-1.5 space-y-1.5">
          {sessions.map((s) => (
            <li key={s.id}>
              <button
                type="button"
                onClick={() => onResume(s.id)}
                className="flex w-full flex-col gap-1 rounded-[10px] border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)] px-3 py-2.5 text-left transition-colors hover:border-[var(--text-tertiary)]"
              >
                <span className="flex items-baseline gap-2">
                  <span className="min-w-0 flex-1 truncate text-13 font-medium">{s.name || t('create.drafts.untitled')}</span>
                  <span className="shrink-0 text-12 text-[var(--text-secondary)]">{new Date(s.updated_at).toLocaleString()}</span>
                </span>
                <span className="line-clamp-2 text-12 text-[var(--text-secondary)]">{s.last_message}</span>
              </button>
            </li>
          ))}
        </ul>
      </Collapse>
    </div>
  );
}
