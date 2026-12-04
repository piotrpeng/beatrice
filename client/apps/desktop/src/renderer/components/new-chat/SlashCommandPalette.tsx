/**
 * command-palette F1: `/` slash-command palette.
 *
 * Stateless presentational popover — receives the current query string
 * (whatever the user typed after `/`) and the list of available commands
 * (merged builtin + user), renders the filtered list with a focused row,
 * and emits selection / close callbacks back to ChatInput.
 *
 * Design tokens come from globals.css `--cmd-palette-*` and match the
 * pen spec `hx8uF` (320px width, 400px max height, 36px row, 12px radius).
 * The description tooltip is portaled to `document.body` and positioned
 * with viewport coords (right of panel, flipped to left when no room) so
 * it survives ancestor `overflow-x-auto` clipping (doc-mode chat rail).
 */
// Modified by the Kwork project.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { MENU_CURRENT_ROW_ATTR, currentMarkedRow } from '@/components/ui/dropdown-menu-highlight';
import {
  COMPOSER_MENU_ROW,
  MenuHighlightLayer,
  menuPanelAttrs,
  menuRowAttrs,
  useMenuPanel,
  withMenuLabels,
} from '@/components/ui/menu-row';

import { cn } from '@/lib/utils';
import {
  filterSlashCommands,
  groupSlashCommands,
  isSlashCommandUnavailable,
  localizeSlashCommandDescription,
  slashCommandSkillScopeLabel,
  type UnifiedCommand,
} from '@/lib/slashCommands';

const TOOLTIP_W = 280;
const TOOLTIP_GAP = 8;
const VIEWPORT_PAD = 8;
const TOOLTIP_FALLBACK_H = 120;

type TooltipMeasure = {
  key: string | null;
  height: number;
};

interface SlashCommandPaletteProps {
  /** Query string — everything after the `/` trigger up to the cursor. */
  query: string;
  /** Merged list of available commands (desktop + agent-builtin + agent-skill). */
  commands: UnifiedCommand[];
  /** Currently focused row index within the filtered list. */
  focusedIndex: number;
  onFocusedIndexChange: (i: number) => void;
  /** Called when the user picks a command (Enter / click). */
  onSelect: (command: UnifiedCommand) => void;
  /** Called when user presses Esc or clicks outside. ChatInput owns close. */
  onClose: () => void;
  /** Reports hover state for the portaled tooltip so ChatInput's blur guard treats it as part of the palette. */
  onTooltipHoverChange?: (hovered: boolean) => void;
  /** Panel max-height in px. Defaults to 400 (chat view); NewMaker passes a smaller value so the popover doesn't cover the logo. */
  maxHeight?: number;
}

/** 右侧小标签：技能区分个人/工作区；分组标题已说明 App/Agent/插件，行内不再刷 source 噪音。 */
function metaLabel(cmd: UnifiedCommand, t: (key: string) => string): string | null {
  if (cmd.kind !== 'agent-skill') return null;
  const scope = slashCommandSkillScopeLabel(cmd);
  if (scope === 'project') return t('commandPalette.metaProject');
  if (scope === 'personal') return t('commandPalette.metaPersonal');
  return null;
}

export function SlashCommandPalette({
  query,
  commands,
  focusedIndex,
  onFocusedIndexChange,
  onSelect,
  onClose,
  onTooltipHoverChange,
  maxHeight = 400,
}: SlashCommandPaletteProps) {
  const { t } = useTranslation();
  const filtered = useMemo(() => filterSlashCommands(commands, query), [commands, query]);
  const groups = useMemo(() => groupSlashCommands(filtered), [filtered]);
  const rootRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  // Glide highlight on the focused index; arrow keys are pressed in the editor.
  const highlightPanelRef = useMenuPanel(panelRef, {
    lockWidth: false,
    options: {
      current: currentMarkedRow,
      currentAttributes: [MENU_CURRENT_ROW_ATTR],
      keyboardSource: document,
    },
  });
  const tooltipRef = useRef<HTMLDivElement>(null);
  // Track panel scroll so the tooltip follows the focused row's visual position.
  const [panelScroll, setPanelScroll] = useState(0);
  const [tooltipMeasure, setTooltipMeasure] = useState<TooltipMeasure>({
    key: null,
    height: TOOLTIP_FALLBACK_H,
  });

  // Clamp focusedIndex to filtered length (query may have shrunk the list
  // below the current focus). This is the only piece of derived state we
  // own; everything else is driven by props.
  useEffect(() => {
    if (filtered.length === 0) return;
    if (focusedIndex < 0 || focusedIndex >= filtered.length) {
      onFocusedIndexChange(0);
    }
  }, [filtered.length, focusedIndex, onFocusedIndexChange]);

  // Dismiss on outside click — the hosting component (ChatInput) already
  // exposes the palette via its own state machine, but a mouse click
  // outside the panel should still close it.
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (!rootRef.current) return;
      const target = e.target as Node;
      if (rootRef.current.contains(target) || tooltipRef.current?.contains(target)) {
        return;
      }
      // Let ChatInput decide — it also owns the textarea so we don't
      // want to close if the click is on the textarea itself. ChatInput
      // subscribes to this via onClose and can short-circuit.
      onClose();
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [onClose]);

  // Keep the focused row scrolled into view on arrow-key navigation.
  const focusedRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    focusedRef.current?.scrollIntoView({ block: 'nearest' });
  }, [focusedIndex]);

  const focusedCmd = filtered[focusedIndex];
  const tooltipKey = focusedCmd
    ? `${focusedCmd.kind}:${focusedCmd.name}:${focusedCmd.description ?? ''}`
    : null;
  const tooltipHeight = tooltipMeasure.key === tooltipKey
    ? tooltipMeasure.height
    : TOOLTIP_FALLBACK_H;

  // Tooltip position is computed in viewport coords and rendered via portal so
  // it can escape ancestor `overflow-x-auto` (doc-mode rail clips the right
  // side of the panel otherwise — see WorkdirBrowseRoute chat-rail-compact).
  // Recomputed on focus / scroll / window resize so it tracks the focused row.
  const [tooltipPos, setTooltipPos] = useState<{ left: number; top: number; maxHeight: number } | null>(null);
  useLayoutEffect(() => {
    if (!focusedCmd) {
      setTooltipPos(null);
      return;
    }
    const compute = () => {
      const panel = panelRef.current;
      if (!panel) return;
      const panelRect = panel.getBoundingClientRect();
      const rowRect = focusedRef.current?.getBoundingClientRect();
      const viewportW = window.innerWidth;
      const viewportH = window.innerHeight;
      const bottomBoundary = Math.min(panelRect.bottom, viewportH - VIEWPORT_PAD);
      const tooltipMaxHeight = Math.max(1, Math.min(maxHeight, bottomBoundary - VIEWPORT_PAD));
      const measuredHeight = Math.min(tooltipHeight, tooltipMaxHeight);
      // Prefer right side; flip to left when there isn't TOOLTIP_W + padding.
      const rightLeft = panelRect.right + TOOLTIP_GAP;
      const fitsRight = rightLeft + TOOLTIP_W + VIEWPORT_PAD <= viewportW;
      const left = fitsRight
        ? rightLeft
        : Math.max(VIEWPORT_PAD, panelRect.left - TOOLTIP_GAP - TOOLTIP_W);
      // Vertically align with focused row; clamp so the tooltip never drops
      // below the palette panel bottom (or the viewport bottom, whichever is higher).
      const rawTop = (rowRect?.top ?? panelRect.top) - 6;
      const top = Math.max(VIEWPORT_PAD, Math.min(rawTop, bottomBoundary - measuredHeight));
      setTooltipPos({
        left: Math.round(left),
        top: Math.round(top),
        maxHeight: Math.round(tooltipMaxHeight),
      });
    };
    compute();
    const handle = () => compute();
    window.addEventListener('resize', handle);
    window.addEventListener('scroll', handle, true);
    return () => {
      window.removeEventListener('resize', handle);
      window.removeEventListener('scroll', handle, true);
    };
  }, [focusedCmd, focusedIndex, panelScroll, filtered.length, maxHeight, tooltipHeight]);

  const tooltipVisible = !!focusedCmd && !!tooltipPos;
  useEffect(() => {
    if (!tooltipVisible) onTooltipHoverChange?.(false);
  }, [tooltipVisible, onTooltipHoverChange]);

  useEffect(() => () => onTooltipHoverChange?.(false), [onTooltipHoverChange]);

  useLayoutEffect(() => {
    if (!tooltipVisible || !tooltipKey) return;
    const tooltip = tooltipRef.current;
    if (!tooltip) return;
    const update = () => {
      const next = Math.max(1, Math.round(tooltip.getBoundingClientRect().height));
      setTooltipMeasure((prev) => (
        prev.key === tooltipKey && prev.height === next
          ? prev
          : { key: tooltipKey, height: next }
      ));
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(tooltip);
    return () => observer.disconnect();
  }, [tooltipVisible, tooltipKey]);

  return (
    <div
      ref={rootRef}
      className={cn(
        'pointer-events-auto absolute left-0 bottom-full mb-2 z-50',
      )}
    >
      {/* Panel */}
      <div
        ref={highlightPanelRef}
        onScroll={(e) => setPanelScroll(e.currentTarget.scrollTop)}
        {...menuPanelAttrs}
        className={cn(
          'relative w-[320px] overflow-y-auto',
          'rounded-[12px] border p-[6px]',
          'bg-[var(--cmd-palette-bg)]',
          'border-[var(--cmd-palette-border)]',
          // mount-only 入场:面板锚在输入框上方,从左下角轻长出(DESIGN.md
          // §14.4 轻浮层原型);输入过滤只重渲不重挂,动画不会重放。
          'origin-bottom-left animate-float-in',
        )}
        // Registered floating-layer shadow, as on the shared menus (DESIGN §4 / §6).
        style={{ boxShadow: 'var(--shadow-menu)', maxHeight }}
      >
        <MenuHighlightLayer />
        {filtered.length === 0 ? (
          <div
            className={cn(
              'flex items-center justify-center',
              'h-[40px] text-13',
              'text-[var(--cmd-palette-empty)]',
            )}
          >
            {t('commandPalette.empty')}
          </div>
        ) : (
          groups.map((group) => {
            const groupTitle =
              group.id === 'skills'
                ? t('commandPalette.groupSkills')
                : group.id === 'plugins'
                  ? t('commandPalette.groupPlugins')
                  : group.id === 'app'
                    ? t('commandPalette.groupApp')
                    : t('commandPalette.groupAgent');
            return (
              <div key={group.id} className="mb-[4px] last:mb-0">
                <div
                  className={cn(
                    'px-[10px] pt-[6px] pb-[4px]',
                    'text-12 font-medium leading-[1.33]',
                    'text-[var(--cmd-palette-item-meta)]',
                  )}
                >
                  {groupTitle}
                </div>
                {group.items.map(({ command: cmd, index: idx }) => {
                  const focused = idx === focusedIndex;
                  const unavailable = isSlashCommandUnavailable(cmd);
                  const meta = metaLabel(cmd, t);
                  return (
                    <button
                      key={`${cmd.kind}:${cmd.name}`}
                      ref={focused ? focusedRef : undefined}
                      type="button"
                      aria-disabled={unavailable}
                      aria-label={
                        unavailable
                          ? `${cmd.name}: ${t('commandPalette.projectSkillNotLoaded')}`
                          : cmd.name
                      }
                      title={unavailable ? t('commandPalette.projectSkillNotLoaded') : undefined}
                      // `onMouseDown` instead of `onClick` so the textarea
                      // keeps focus — click would fire after blur.
                      onMouseDown={(e) => {
                        e.preventDefault();
                        if (unavailable) return;
                        onSelect(cmd);
                      }}
                      onMouseEnter={() => onFocusedIndexChange(idx)}
                      // Shared menu row: the panel's glide highlight follows the focused index
                      // (focus stays in the editor), no own fill.
                      {...menuRowAttrs({ current: focused, disabled: unavailable })}
                      className={cn(
                        COMPOSER_MENU_ROW,
                        'flex w-full items-center justify-between',
                        'h-[36px] px-[10px] text-left',
                        unavailable && 'cursor-not-allowed opacity-50',
                      )}
                    >
                      {withMenuLabels(<span className="truncate">{cmd.name}</span>)}
                      {meta && (
                        <span className="shrink-0 text-12 font-normal text-[var(--cmd-palette-item-meta)]">
                          {meta}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            );
          })
        )}
      </div>

      {/* Tooltip — portaled to body with viewport-coord positioning so it
           survives ancestor `overflow-x-auto` (doc-mode rail). Flips to the
           left of the panel when the right side has no room. */}
      {focusedCmd && tooltipPos && createPortal(
        <div
          ref={tooltipRef}
          onMouseEnter={() => onTooltipHoverChange?.(true)}
          onMouseLeave={() => onTooltipHoverChange?.(false)}
          onMouseDown={() => onTooltipHoverChange?.(true)}
          className={cn(
            'fixed z-[60] w-[280px] overflow-y-auto rounded-[12px] border p-[14px]',
            'bg-[var(--cmd-palette-bg)]',
            'border-[var(--cmd-palette-border)]',
          )}
          style={{
            boxShadow: 'var(--cmd-palette-shadow)',
            left: tooltipPos.left,
            top: tooltipPos.top,
            maxHeight: tooltipPos.maxHeight,
          }}
        >
          <div className="text-14 font-medium text-[var(--cmd-palette-item-text)]">
            {focusedCmd.name}
          </div>
          <div className="mt-[8px] text-13 leading-[1.5] text-[var(--cmd-palette-tooltip-body)]">
            {isSlashCommandUnavailable(focusedCmd)
              ? t('commandPalette.projectSkillNotLoaded')
              : localizeSlashCommandDescription(focusedCmd, t)}
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
