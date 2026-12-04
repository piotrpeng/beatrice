/**
 * 设置页的搜索框（照 Multica）：输入时列出命中的分区 / 设置行，↑↓ 选、回车或点击跳过去，Esc 或 × 清空。
 * 没有搜索词时渲染 children（左栏的分组导航）；输入法拼字中的回车不算选中。
 */
import { Search, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';

import { scrollPickerRowIntoView } from '../../components/pickerKeys';
import { buildSettingsDocs, searchSettings, type SettingsSearchDoc } from './searchIndex';

export function SettingsSearch({
  tabIds,
  onSelect,
  children,
}: {
  tabIds: readonly string[];
  onSelect: (doc: SettingsSearchDoc) => void;
  children: ReactNode;
}) {
  const { t } = useTranslation(['team', 'teamSpaces']);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const docs = useMemo(() => buildSettingsDocs((k) => t(k), tabIds), [t, tabIds]);
  const results = useMemo(() => searchSettings(docs, query), [docs, query]);
  const hasQuery = query.trim().length > 0;
  useEffect(() => setActive(0), [query]);
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => scrollPickerRowIntoView(listRef.current), [active]);

  const pick = (doc: SettingsSearchDoc) => {
    setQuery('');
    onSelect(doc);
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Escape' && hasQuery) {
      e.preventDefault();
      setQuery('');
    } else if (e.key === 'ArrowDown' && results.length) {
      e.preventDefault();
      setActive((i) => (i + 1) % results.length);
    } else if (e.key === 'ArrowUp' && results.length) {
      e.preventDefault();
      setActive((i) => (i - 1 + results.length) % results.length);
    } else if (e.key === 'Enter' && results[active]) {
      e.preventDefault();
      pick(results[active]);
    }
  };

  return (
    <>
      <div className="relative mb-2">
        <Search size={14} aria-hidden className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--text-tertiary)]" />
        <input
          type="text"
          role="searchbox"
          aria-label={t('team:settings.search')}
          aria-controls="team-settings-search-results"
          aria-activedescendant={results[active] ? `team-settings-search-${results[active].id}` : undefined}
          placeholder={t('team:settings.search')}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onKeyDown}
          className="h-8 w-full rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] pl-8 pr-8 text-13 text-[var(--text-primary)] outline-none placeholder:text-[var(--text-placeholder)] focus:border-[var(--text-tertiary)]"
        />
        {hasQuery && (
          <button type="button" aria-label={t('team:settings.searchClear')} onClick={() => setQuery('')}
            className="absolute right-1.5 top-1/2 flex size-5 -translate-y-1/2 items-center justify-center rounded text-[var(--text-tertiary)] hover:text-[var(--text-primary)]">
            <X size={13} aria-hidden />
          </button>
        )}
      </div>
      {!hasQuery ? (
        children
      ) : results.length === 0 ? (
        <p role="status" className="px-3 py-4 text-center text-13 text-[var(--text-tertiary)]">{t('team:settings.searchEmpty')}</p>
      ) : (
        <>
          <div role="status" className="px-3 pb-1 text-12 text-[var(--text-tertiary)]">{t('team:settings.searchResults', { count: results.length })}</div>
          <div ref={listRef} id="team-settings-search-results" role="listbox" aria-label={t('team:settings.search')} className="flex flex-col gap-0.5">
            {results.map((doc, i) => (
              <button
                key={doc.id}
                id={`team-settings-search-${doc.id}`}
                type="button"
                role="option"
                aria-selected={i === active}
                onMouseEnter={() => setActive(i)}
                onClick={() => pick(doc)}
                className={cn(
                  'flex w-full flex-col rounded-lg px-3 py-1.5 text-left text-13 text-[var(--text-primary)]',
                  i === active ? 'bg-[var(--surface-hover-soft)]' : 'hover:bg-[var(--surface-hover-soft)]',
                )}
              >
                <span className="truncate">{doc.label}</span>
                {doc.tabLabel && <span className="truncate text-12 text-[var(--text-tertiary)]">{doc.tabLabel}</span>}
              </button>
            ))}
          </div>
        </>
      )}
    </>
  );
}
