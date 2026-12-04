/** 表情回应（照 Multica ReactionBar）：评论和任务本身共用一套，同一表情按人合并计数，悬停看是谁 */
import { useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/lib/utils';

import { useIssueCatalog } from '../catalog';
import type { TeamReaction } from '../types';
import { EMOJI_BY_GROUP, searchEmoji } from './emojiData';
import { TeamTip } from '../../components/TeamTip';

/** 照 Multica quick-emoji-picker 的 8 个常用表情 */
export const QUICK_EMOJI = ['👍', '👌', '❤️', '✅', '🎉', '😕', '🚀', '👀'];

export function Reactions({
  reactions,
  meId,
  onToggle,
  className = 'mt-1.5',
}: {
  reactions: TeamReaction[];
  meId?: string;
  onToggle: (emoji: string, mine: boolean) => void;
  className?: string;
}) {
  const catalog = useIssueCatalog();
  const groups = new Map<string, TeamReaction[]>();
  for (const r of reactions) groups.set(r.emoji, [...(groups.get(r.emoji) ?? []), r]);
  if (!groups.size) return null;
  return (
    <div className={cn('flex flex-wrap items-center gap-1.5', className)}>
      {[...groups].map(([emoji, list]) => {
        const mine = list.some((r) => r.actor_type === 'member' && r.actor_id === meId);
        return (
          <TeamTip key={emoji} text={list.map((r) => catalog.actorName(r.actor_type, r.actor_id)).join(', ')}>
            <button
              type="button"
              aria-pressed={mine}
              className={cn(
                'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-12 transition-colors hover:bg-[color-mix(in_srgb,var(--accent-cta-bg)_15%,transparent)]',
                mine
                  ? 'border-[color-mix(in_srgb,var(--accent-cta-bg)_30%,transparent)] bg-[color-mix(in_srgb,var(--accent-cta-bg)_8%,transparent)] text-[var(--accent-cta-bg)]'
                  : 'border-[color-mix(in_srgb,var(--accent-cta-bg)_10%,transparent)] bg-[color-mix(in_srgb,var(--accent-cta-bg)_4%,transparent)] text-[var(--text-secondary)]',
              )}
              onClick={() => onToggle(emoji, mine)}
            >
              <span>{emoji}</span>
              <span>{list.length}</span>
            </button>
          </TeamTip>
        );
      })}
    </div>
  );
}

/** 8 个常用表情 + 「更多表情…」展开的全量选择器（分组网格 + 搜索，数据见 emojiData） */
export function EmojiPicker({ onPick, trigger }: { onPick: (emoji: string) => void; trigger: ReactNode }) {
  const { t } = useTranslation('teamIssues');
  const [open, setOpen] = useState(false);
  const [full, setFull] = useState(false);
  const [query, setQuery] = useState('');
  const found = useMemo(() => searchEmoji(query), [query]);
  const pick = (e: string) => {
    onPick(e);
    setOpen(false);
  };
  const cell = (e: string) => (
    <button key={e} type="button" className="h-8 w-8 rounded-md text-lg hover:bg-[var(--surface-hover)]" onClick={() => pick(e)}>
      {e}
    </button>
  );
  return (
    <Popover
      open={open}
      onOpenChange={(v) => {
        setOpen(v);
        if (!v) {
          setFull(false);
          setQuery('');
        }
      }}
    >
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent className="z-[10001] w-auto p-1.5">
        {full ? (
          <div className="flex w-[17.5rem] flex-col gap-1.5" data-emoji-full>
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('emoji.search')}
              aria-label={t('emoji.search')}
              className="h-8 rounded-md border border-[var(--border-default)] bg-transparent px-2 text-sm outline-none focus:border-[var(--accent-cta-bg)]"
            />
            <div className="max-h-64 overflow-y-auto">
              {query.trim() ? (
                found.length ? (
                  <div className="flex flex-wrap">{found.map((e) => cell(e.emoji))}</div>
                ) : (
                  <p className="px-1 py-3 text-center text-xs text-[var(--text-tertiary)]">{t('emoji.none')}</p>
                )
              ) : (
                EMOJI_BY_GROUP.map((g) => (
                  <section key={g.id}>
                    <h3 className="sticky top-0 bg-popover px-1 py-1 text-xs font-medium text-[var(--text-secondary)]">
                      {t(`emoji.group.${g.id}`)}
                    </h3>
                    <div className="flex flex-wrap">{g.entries.map((e) => cell(e.emoji))}</div>
                  </section>
                ))
              )}
            </div>
          </div>
        ) : (
          <>
            <div className="flex gap-0.5">{QUICK_EMOJI.map(cell)}</div>
            <button
              type="button"
              className="mt-1 w-full rounded-md py-1 text-center text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
              onClick={() => setFull(true)}
            >
              {t('emoji.more')}
            </button>
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}
