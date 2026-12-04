// Modified by the Kwork project.
import type { SettingsSearchContext } from './settingsSearchTypes';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Search, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Input } from '@/components/ui/input';
import { Tip } from '@/components/ui/tooltip';
import { currentSelectedOption } from '@/components/ui/dropdown-menu-highlight';
import {
  COMPOSER_MENU_ROW,
  MenuHighlightLayer,
  menuPanelAttrs,
  menuRowAttrs,
  useMenuPanel,
  withMenuLabels,
} from '@/components/ui/menu-row';
import { cn } from '@/lib/utils';
import type { SettingsTab } from '@/lib/tabLabels';
import {
  buildSettingsSearchDocuments,
  searchSettings,
} from './settingsSearchCatalog';

/** 应用设置之外一起搜的条目（设置页里团队空间那一块）；排在应用设置的结果后面 */
export interface ExtraSettingsSearch {
  search: (query: string) => { id: string; title: string; meta: string }[];
  onSelect: (id: string) => void;
}

interface SettingsSearchBoxProps {
  visibleTabIds: readonly SettingsTab[];
  searchContext?: SettingsSearchContext;
  onSelect?: (result: { tab: SettingsTab; sectionId: string }) => void;
  extra?: ExtraSettingsSearch;
}

interface SearchRow {
  id: string;
  title: string;
  meta: string;
  pick: () => void;
}

export function SettingsSearchBox({ visibleTabIds, searchContext, onSelect, extra }: SettingsSearchBoxProps) {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  // Results list: glide highlight on the aria-selected result; arrow keys stay in the field.
  const resultsRef = useMenuPanel<HTMLDivElement>(undefined, {
    lockWidth: false,
    options: {
      current: currentSelectedOption,
      currentAttributes: ['aria-selected'],
      keyboardSource: document,
    },
  });
  const documents = useMemo(
    () => buildSettingsSearchDocuments(t, visibleTabIds, searchContext),
    [t, visibleTabIds, searchContext],
  );
  const results = useMemo<SearchRow[]>(
    () => [
      ...searchSettings(documents, query).map((result) => ({
        id: result.entry.id,
        title: result.title,
        meta: result.entry.id === result.entry.tab ? result.category : `${result.category} · ${result.section}`,
        pick: () => onSelect?.({ tab: result.entry.tab, sectionId: result.entry.id }),
      })),
      ...(extra && query.trim() ? extra.search(query) : []).map((row) => ({
        id: `extra-${row.id}`,
        title: row.title,
        meta: row.meta,
        pick: () => extra!.onSelect(row.id),
      })),
    ],
    [documents, query, onSelect, extra],
  );
  const hasQuery = query.trim().length > 0;
  const activeResult = results[activeIndex];

  useEffect(() => {
    setActiveIndex((index) => Math.min(index, Math.max(0, results.length - 1)));
  }, [results.length]);

  useEffect(() => {
    if (!activeResult) return;
    const element = document.getElementById(`settings-search-result-${activeResult.id}`);
    element?.scrollIntoView?.({ block: 'nearest' });
  }, [activeResult]);

  const selectResult = (result: SearchRow) => {
    result.pick();
    setQuery('');
    setActiveIndex(0);
  };

  return (
    <div className="mb-3 px-1">
      <div className="relative">
        <Search
          aria-hidden="true"
          size={15}
          className="pointer-events-none absolute left-3 top-1/2 z-[1] -translate-y-1/2 text-[var(--settings-section-sublabel)]"
        />
        <Input
          inputRef={inputRef}
          value={query}
          onChange={(value) => {
            setQuery(value);
            setActiveIndex(0);
          }}
          size="sm"
          surface="ivory"
          ariaLabel={t('settings.search.ariaLabel')}
          placeholder={t('settings.search.placeholder')}
          role="combobox"
          aria-expanded={hasQuery}
          aria-controls={hasQuery ? 'settings-search-results' : undefined}
          aria-autocomplete="list"
          aria-activedescendant={activeResult ? 'settings-search-result-' + activeResult.id : undefined}
          inputClassName="pl-9 pr-9"
          onKeyDown={(event) => {
            if (!hasQuery) return;
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              setActiveIndex((index) => (results.length ? (index + 1) % results.length : 0));
            } else if (event.key === 'ArrowUp') {
              event.preventDefault();
              setActiveIndex((index) => (results.length ? (index - 1 + results.length) % results.length : 0));
            } else if (event.key === 'Enter' && activeResult) {
              event.preventDefault();
              selectResult(activeResult);
            } else if (event.key === 'Escape') {
              event.preventDefault();
              setQuery('');
              setActiveIndex(0);
            }
          }}
          trailing={
            hasQuery ? (
              <Tip text={t('settings.search.clear')}>
                <button
                  type="button"
                  aria-label={t('settings.search.clear')}
                  onClick={() => {
                    setQuery('');
                    setActiveIndex(0);
                    inputRef.current?.focus();
                  }}
                  className="absolute right-2 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-full text-[var(--settings-section-sublabel)] transition-colors hover:bg-[var(--settings-menu-bg-hover)] hover:text-[var(--settings-section-title)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                >
                  <X size={14} aria-hidden="true" />
                </button>
              </Tip>
            ) : undefined
          }
        />
      </div>

      {hasQuery ? (
        <div
          id="settings-search-results"
          role="listbox"
          aria-label={t('settings.search.resultsLabel')}
          ref={resultsRef}
          {...menuPanelAttrs}
          className="relative mt-1 max-h-[min(55vh,420px)] overflow-y-auto rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-1"
        >
          <MenuHighlightLayer />
          {results.length > 0 ? (
            results.map((result, index) => (
              <button
                key={result.id}
                id={'settings-search-result-' + result.id}
                type="button"
                role="option"
                aria-selected={index === activeIndex}
                onMouseEnter={() => setActiveIndex(index)}
                onClick={() => selectResult(result)}
                // Shared menu row: the list's glide highlight follows the active result
                // (focus stays in the search field), title 400 → 500, 12px meta line.
                {...menuRowAttrs()}
                className={cn(
                  COMPOSER_MENU_ROW,
                  'flex w-full flex-col items-start px-2.5 py-2 text-left focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                )}
              >
                {withMenuLabels(<span className="w-full truncate">{result.title}</span>)}
                <span className="w-full truncate text-12 font-normal leading-[1.33] text-[var(--cmd-palette-item-meta)]">
                  {result.meta}
                </span>
              </button>
            ))
          ) : (
            <div className="px-2.5 py-3 text-12 text-[var(--settings-section-sublabel)]">
              {t('settings.search.noResults')}
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}
