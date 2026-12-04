// Modified by the Kwork project.
import { traceHasChart } from '@cindy/maker-shared/usage-format';
import { TurnGenerationTrace } from '@/components/status/TurnGenerationTrace';
import { UsageCostPopover } from '@/components/status/UsageCostPopover';
/**
 * MessageActionBar
 * ---------------------------------------------------------------------------
 * Hover-revealed action bar for chat messages (V1.2 spec).
 *
 * Layout:
 *   - Bar gap 2px, align-items: center
 *   - Order is `align`-driven:
 *       align="left"  → [CopyBtn][ForkBtn][MoreMenu][TimeText][UsageText] (assistant)
 *       align="right" → [TimeText][CopyBtn][ForkBtn][EditBtn][MoreMenu] (user)
 *   - Action buttons are 24×24; More uses a pill trigger and a 12px menu
 *     containing message deep-link copy and single-message deletion.
 *   - Icon lucide 14×14, color #737373 (Light) / #a3a3a3 (Dark)
 *     hover color #262626 (Light) / #ffffff (Dark)
 *   - Time text 12px Inter normal, color INVERTED from icon (#a3a3a3 / #737373)
 *
 * Visibility (controlled by parent hover container):
 *   - visible=true  → opacity 1 (mounted, no fade-in per spec)
 *   - visible=false → opacity 0 + pointer-events-none, parent owns 200ms
 *     debounce + 150ms fade-out lifecycle
 *
 * Copy click:
 *   - Writes copyText to clipboard, swaps icon to Check.
 *   - Bar does NOT auto-fade — appearance/disappearance is driven entirely by
 *     hover. Check icon resets to Copy when hover leaves (next hover-in shows
 *     the default Copy icon again).
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useConversationMessageBackend } from './ConversationMessageBackend';
import {
  Check,
  Copy,
  Ellipsis,
  Link2,
  MessageSquarePlus,
  Pencil,
  Share,
  Split,
  Trash2,
  Undo2,
} from 'lucide-react';
import { useStableTranslation as useTranslation } from '@/hooks/useStableTranslation';
import { cn } from '@/lib/utils';
import { MENU_ITEM_CLASS } from '@/features/cc-agent/sidebar/menuStyles';
import { CHAT_COLOR_TRANSITION_CLASS, CHAT_ICON_BUTTON_CLASS } from './chatChrome';
import { Spinner } from '@/components/ui/spinner';
import type { ForkAtMessageRunOptions } from './useForkAtMessage';
import { Tip, Tooltip } from '@/components/ui/tooltip';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { toast } from '@/lib/toast';
import { formatAbsolute, useRelativeTime } from '@/hooks/useRelativeTime';
import { SHARE_EXCLUDE_ATTR } from '@/lib/shareConversationImage';
import { formatCompactTokens, formatTurnCostMoney } from '@/lib/usageFormat';
import { buildTurnUsageTooltipLines } from '@/lib/turnUsageTooltip';
import type { TurnUsageDetails } from '../../../shared/turnUsageDetails';
import {
  legacyUsdMoney,
  type RegionalMoney,
} from '../../../shared/regionalMoney';

interface MessageActionBarProps {
  createdAt?: string;
  /** Plaintext that will hit the clipboard on copy click. */
  copyText: string;
  /** Message deep link (`kwork://session/<id>?message=<clientId>`) copied by
   *  the More menu's "copy current conversation link" item. */
  copyLinkText?: string;
  /** Bar alignment + button order: 'left' = assistant, 'right' = user. */
  align: 'left' | 'right';
  /** Whether the parent message is currently hovered. Drives the entire
   *  fade lifecycle internally so quick re-enters don't replay from 0. */
  hovered: boolean;
  /** When provided, render a Fork button (user messages fork *before* the
   *  question; assistant messages fork *through* the reply's turn — the
   *  parent decides whether to wire it). Returning a promise keeps the
   *  loading state alive until resolve/reject. The bar dims to opacity 0.6 +
   *  pointer-events:none for the duration; the Fork icon is replaced with a
   *  spinning Loader2. */
  onFork?: (options?: ForkAtMessageRunOptions) => Promise<void>;
  /** Insert this message's anchored conversation link into the active composer. */
  onAddToChat?: () => void;
  /** 进入「分享为图片」选择模式并预选本条。放在复制按钮右边(产品指定位置)。 */
  onShareAsImage?: () => void;
  /** When provided, the More menu exposes single-message deletion. The
   *  parent owns confirmation + persistence; the promise keeps the action
   *  bar disabled until the flow resolves. */
  onDelete?: () => Promise<void>;
  /** When provided, render an Edit (Pencil) button (last user message only).
   *  Click is fire-and-forget — the parent owns the inline edit lifecycle. */
  onEdit?: () => void;
  /** Move Edit from the bar into the More menu (the task is running: editing
   *  does not stop it, and the visible button returns once it stops). */
  editInMenu?: boolean;
  /** When provided, render a Rewind (Undo2) button (user messages only).
   *  Click is fire-and-forget — the parent owns the dialog lifecycle and
   *  signals the loading state via `rewindInFlight`. */
  onRewind?: () => void;
  /** External "rewind in flight" signal — controls icon swap (Undo2 → Loader2)
   *  and bar dim. Owned by the parent because the in-flight period spans the
   *  Preview Dialog's open lifetime + commit, which the bar doesn't manage. */
  rewindInFlight?: boolean;
  /** Per-turn 费用 (USD) — 仅该轮最后一条 assistant 有值, 时间旁显示。 */
  turnMoney?: RegionalMoney;
  turnCostUsd?: number;
  turnCostIsEstimate?: boolean;
  /** User-visible cumulative cost for the surrounding user round. */
  userTurnMoney?: RegionalMoney;
  userTurnCostUsd?: number;
  userTurnCostIsEstimate?: boolean;
  /** Per-turn token/cache 明细。旧消息没有时 tooltip 保持旧文案。 */
  turnUsageDetails?: TurnUsageDetails;
  usageMessageId?: string;
}

// Total time the bar lingers after hover-leave before opacity drops to 0.
// Acts as a debounce — quick re-enters within this window cancel the fade
// without resetting opacity, so the bar stays steady at full visibility.
const LEAVE_DEBOUNCE_MS = 250;

const actionButtonClass = cn(
  CHAT_ICON_BUTTON_CLASS,
  'group h-6 w-6 border-none bg-transparent',
  'enabled:hover:bg-[var(--cmd-palette-item-hover)]',
);
const actionIconClass = cn(
  CHAT_COLOR_TRANSITION_CLASS,
  'text-[var(--cmd-palette-item-meta)] group-hover:text-[var(--msg-assistant-text)]',
);

export function MessageActionBar({
  createdAt,
  copyText,
  copyLinkText,
  align,
  hovered,
  onFork,
  onAddToChat,
  onShareAsImage,
  onDelete,
  onEdit,
  editInMenu = false,
  onRewind,
  rewindInFlight = false,
  turnMoney,
  turnCostUsd,
  turnCostIsEstimate = false,
  userTurnMoney,
  userTurnCostUsd,
  userTurnCostIsEstimate = false,
  turnUsageDetails,
  usageMessageId,
}: MessageActionBarProps) {
  const { t } = useTranslation();
  const conversationBackend = useConversationMessageBackend();
  const [copied, setCopied] = useState(false);
  const [forking, setForking] = useState(false);
  // 用户确认开启新任务后，到创建结束前提示与操作栏常驻，不随鼠标移开消失；
  // 确认框打开期间仍按普通 hover 驱动，避免提示压在确认框背后。
  const [forkConfirmed, setForkConfirmed] = useState(false);
  const [forkTipHovered, setForkTipHovered] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  // Radix restores focus to the trigger when a menu closes. Programmatic
  // focus restoration is treated as `:focus-visible` by Chromium even when
  // the user opened/closed the menu with a pointer, leaving an unwanted blue
  // ring behind. Track the latest menu interaction modality so pointer flows
  // can skip restoration while keyboard flows keep their focus indicator.
  const menuInteractionFromPointerRef = useRef(false);
  // Fork has its own visible button. Menu-owned actions still dim and block
  // the whole bar; Fork keeps the More trigger available while it runs.
  const inFlight = forking || deleting || rewindInFlight;
  const moreInFlight = deleting || rewindInFlight;
  // `visible` is the actual opacity driver. It tracks `hovered` with a
  // trailing debounce so the bar fades out smoothly (CSS handles the
  // opacity interpolation from current value, not from 1).
  const [visible, setVisible] = useState(hovered);
  const leaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (hovered) {
      // Hover enter — kill any pending fade-out and snap to visible.
      // CSS transition naturally interpolates from whatever opacity the
      // element currently sits at (mid-fade values are fine).
      if (leaveTimerRef.current) {
        clearTimeout(leaveTimerRef.current);
        leaveTimerRef.current = null;
      }
      setVisible(true);
      return;
    }
    // Hover leave — schedule fade after debounce, but don't change opacity yet.
    if (leaveTimerRef.current) clearTimeout(leaveTimerRef.current);
    leaveTimerRef.current = setTimeout(() => {
      setVisible(false);
      leaveTimerRef.current = null;
    }, LEAVE_DEBOUNCE_MS);
    return () => {
      if (leaveTimerRef.current) {
        clearTimeout(leaveTimerRef.current);
        leaveTimerRef.current = null;
      }
    };
  }, [hovered]);

  // Reset the copy icon on the *next* hover-enter, not on hover-leave.
  // Resetting at leave-time would visually swap ✓ → Copy mid-fade-out
  // (looks like the icon "snapped back"). By tying the reset to the rising
  // edge of `hovered`, the bar fades out still showing ✓, then the next
  // hover starts cleanly with the default Copy icon.
  const prevHoveredRef = useRef(hovered);
  useEffect(() => {
    if (hovered && !prevHoveredRef.current && copied) {
      setCopied(false);
    }
    prevHoveredRef.current = hovered;
  }, [hovered, copied]);

  const handleCopy = useCallback(
    async (e: React.MouseEvent) => {
      e.stopPropagation();
      try {
        await navigator.clipboard.writeText(copyText);
        setCopied(true);
      } catch {
        // Clipboard may be unavailable; fail silently — UX falls back to
        // the user noticing nothing happened.
      }
    },
    [copyText],
  );

  const handleFork = useCallback(
    async () => {
      if (!onFork || forking) return;
      setForking(true);
      try {
        await onFork({ onConfirmed: () => setForkConfirmed(true) });
      } catch {
        // useForkAtMessage already maps the error to a user-facing toast.
      } finally {
        // Reset regardless of outcome — caller toasts on failure, and on
        // success we usually navigate away anyway so unmount handles it.
        setForking(false);
        setForkConfirmed(false);
        setForkTipHovered(false);
      }
    },
    [onFork, forking],
  );

  const handleCopyLink = useCallback(
    async () => {
      if (!copyLinkText) return;
      try {
        await navigator.clipboard.writeText(copyLinkText);
        toast.success(t('chat.messageActionBar.linkCopied'));
      } catch {
        toast.warning(t('chat.messageActionBar.copyLinkFailed'));
      }
    },
    [copyLinkText, t],
  );

  const handleDelete = useCallback(async () => {
    if (!onDelete || deleting) return;
    setDeleting(true);
    try {
      await onDelete();
    } catch {
      // useDeleteMessage already maps persistence failures to a user-facing toast.
    } finally {
      setDeleting(false);
    }
  }, [deleting, onDelete]);

  const relText = useRelativeTime(createdAt, { hovered });
  const absText = formatAbsolute(createdAt);
  const Icon = copied ? Check : Copy;

  const copyBtn = (
    <Tooltip.Root key="copy">
      <Tooltip.Trigger asChild>
        <button
          type="button"
          onClick={handleCopy}
          disabled={moreInFlight}
          className={actionButtonClass}
          aria-label={t('chat.messageActionBar.copy')}
        >
          <Icon
            size={14}
            strokeWidth={2}
            className={cn(
              'text-[var(--cmd-palette-item-meta)]',
              !copied && 'group-hover:text-[var(--msg-assistant-text)]',
              CHAT_COLOR_TRANSITION_CLASS,
            )}
          />
        </button>
      </Tooltip.Trigger>
      <Tooltip.Content>{t('chat.messageActionBar.copy')}</Tooltip.Content>
    </Tooltip.Root>
  );

  // 分享为图片 — 紧贴复制右侧。点击进入选择模式并预选本条,后续勾选与出口都在
  // 底部操作条上完成(ShareSelectionBar),所以这里是纯 fire-and-forget。
  const shareBtn = onShareAsImage && (
    <Tooltip.Root key="share">
      <Tooltip.Trigger asChild>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onShareAsImage();
          }}
          disabled={inFlight}
          className={actionButtonClass}
          aria-label={t('chat.shareImage.entry')}
        >
          {/* iOS 同款分享形状(托盘 + 上箭头,对应 SF Symbols 的
              square.and.arrow.up);lucide 的 Share2 是三点连线的通用款,不用。 */}
          <Share
            size={14}
            strokeWidth={2}
            className={actionIconClass}
          />
        </button>
      </Tooltip.Trigger>
      <Tooltip.Content>{t('chat.shareImage.entry')}</Tooltip.Content>
    </Tooltip.Root>
  );

  const forkBtn = onFork && (
    <Tooltip.Root key="fork" open={forkConfirmed || forkTipHovered} onOpenChange={setForkTipHovered}>
      <Tooltip.Trigger asChild>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            void handleFork();
          }}
          disabled={inFlight}
          className={actionButtonClass}
          aria-label={t('chat.messageActionBar.fork')}
        >
          {forking ? (
            <Spinner size={14} strokeWidth={2} className="text-[var(--cmd-palette-item-meta)]" />
          ) : (
            <Split
              size={14}
              strokeWidth={2}
              className={actionIconClass}
            />
          )}
        </button>
      </Tooltip.Trigger>
      <Tooltip.Content>{t('chat.messageActionBar.fork')}</Tooltip.Content>
    </Tooltip.Root>
  );

  const timeText = relText && (
    <Tooltip.Root key="time">
      <Tooltip.Trigger asChild>
        <time
          dateTime={createdAt}
          className={cn(
            'inline-flex h-6 items-center text-12 font-normal whitespace-nowrap',
            // Optical adjustment: nudge time text down 0.5px so its visual
            // mid-line aligns with the lucide Copy icon glyph center.
            'relative top-[0.5px]',
            // 视觉分组:user 侧(right)时间在最左、后面跟 4 个操作图标
            // ([copy][fork][edit][more],彼此 gap-0.5=2px 是一组)。时间与图标组
            // 之间额外 +6px(共 8px),让"元信息 | 操作组"两段读起来是独立分组
            // —— 与 assistant 侧 usageText 的 ml-1.5 同一间距语言。
            align === 'right' && 'mr-1.5',
            'text-[var(--settings-section-desc)] cursor-default',
          )}
        >
          {relText}
        </time>
      </Tooltip.Trigger>
      {absText && (
        <Tooltip.Content>
          <span className="whitespace-pre-line">{absText}</span>
        </Tooltip.Content>
      )}
    </Tooltip.Root>
  );

  // 用户轮累计优先；没有新字段的历史消息继续显示原始 SDK 分段成本。
  const effectiveTurnMoney =
    turnMoney ??
    (typeof turnCostUsd === 'number' && turnCostUsd > 0
      ? legacyUsdMoney(turnCostUsd)
      : undefined);
  const effectiveUserTurnMoney =
    userTurnMoney ??
    (typeof userTurnCostUsd === 'number' && userTurnCostUsd > 0
      ? legacyUsdMoney(userTurnCostUsd)
      : undefined);
  const displayedMoney = effectiveUserTurnMoney ?? effectiveTurnMoney;
  const displayedCostIsEstimate = effectiveUserTurnMoney
    ? userTurnCostIsEstimate
    : turnCostIsEstimate;
  const isUserTurnTotal = effectiveUserTurnMoney != null;

  const hasMoney = Boolean(displayedMoney && displayedMoney.amount > 0);
  const hasTokens = Boolean(turnUsageDetails && turnUsageDetails.totalTokens > 0);

  // 时间戳之后那一格的排版口径:与 timeText 同为 12px 次要文本 + 0.5px 光学修正;
  // bar 的 gap-0.5(2px)对两段相邻文本太挤,额外 6px 左距(共 8px)让「时间 | 用量」
  // 读成两个独立信息组。
  const metaTextClassName = cn(
    'inline-flex h-6 items-center text-12 font-normal whitespace-nowrap',
    'relative top-[0.5px]',
    'ml-1.5',
    'text-[var(--settings-section-desc)] cursor-default',
  );

  // 用量格默认显示 token 总量,金额只进 tooltip。只有旧消息缺 token 明细时才显示金额。
  // 估算值(Codex 折算)在 tooltip 里表达为 token 价值。
  const [traceOpen, setTraceOpen] = useState(false);
  const trace = turnUsageDetails?.trace;
  const usageText = turnUsageDetails && trace && traceHasChart(trace) ? (
    <UsageCostPopover
      key="usage"
      clientId={usageMessageId}
      onOpenChange={setTraceOpen}
      className={cn(metaTextClassName, 'cursor-pointer')}
      label={t('chat.messageActionBar.turnTokens', {
        tokens: formatCompactTokens(turnUsageDetails.totalTokens),
      })}
      header={<TurnGenerationTrace trace={trace} />}
      fallback={<div className="whitespace-pre-line text-12 text-[var(--text-secondary)]">
        {buildTurnUsageTooltipLines({
          details: turnUsageDetails,
          t,
          ...(hasMoney ? { money: displayedMoney, isEstimate: displayedCostIsEstimate } : {}),
          ...(hasMoney && isUserTurnTotal ? { title: t('chat.messageActionBar.userTurnCostDetailsTitle') } : {}),
        }).join('\n')}
      </div>}
    />
  ) : (hasTokens || hasMoney) && (
    <Tooltip.Root key="usage">
      <Tooltip.Trigger asChild>
        <span className={metaTextClassName}>
          {hasTokens
            ? t('chat.messageActionBar.turnTokens', {
                tokens: formatCompactTokens(turnUsageDetails!.totalTokens),
              })
            : displayedCostIsEstimate
              ? t('chat.messageActionBar.turnCostEstimatedValue', {
                  cost: formatTurnCostMoney(displayedMoney!),
                })
              : formatTurnCostMoney(displayedMoney!)}
        </span>
      </Tooltip.Trigger>
      <Tooltip.Content>
        {turnUsageDetails ? (
          <span className="whitespace-pre-line">
            {buildTurnUsageTooltipLines({
              details: turnUsageDetails,
              t,
              ...(hasMoney ? { money: displayedMoney, isEstimate: displayedCostIsEstimate } : {}),
              ...(hasMoney && isUserTurnTotal
                ? { title: t('chat.messageActionBar.userTurnCostDetailsTitle') }
                : {}),
            }).join('\n')}
          </span>
        ) : (
          t(
            displayedCostIsEstimate
              ? 'chat.messageActionBar.turnCostEstimated'
              : 'chat.messageActionBar.turnCost',
          )
        )}
      </Tooltip.Content>
    </Tooltip.Root>
  );

  // Edit (Pencil) button — last user message only. Enters the inline edit
  // state owned by UserMessage; keep it disabled while any message action is
  // in flight so editing cannot race with Fork's history read or a menu action.
  const editBtn = onEdit && align === 'right' && !editInMenu && (
    <Tooltip.Root key="edit">
      <Tooltip.Trigger asChild>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onEdit();
          }}
          disabled={inFlight}
          className={actionButtonClass}
          aria-label={t('chat.messageActionBar.edit')}
        >
          <Pencil
            size={14}
            strokeWidth={2}
            className={actionIconClass}
          />
        </button>
      </Tooltip.Trigger>
      <Tooltip.Content>{t('chat.messageActionBar.edit')}</Tooltip.Content>
    </Tooltip.Root>
  );

  // Rewind、链接复制与单条删除收进 More 菜单；Fork 与复制同级外显。
  // 面板/行几何遵守 12px container + 8px inner-control 两档圆角。
  const canRewind = Boolean(onRewind);
  const onEditInMenu = editInMenu ? onEdit : undefined;
  const moreMenu = (onAddToChat || copyLinkText || onEditInMenu || canRewind || onDelete) && (
    <DropdownMenu key="more" open={menuOpen} onOpenChange={setMenuOpen}>
      <DropdownMenuTrigger asChild>
        <Tip text={t('chat.messageActionBar.moreActions')}>
          <button
            type="button"
            onClick={(e) => e.stopPropagation()}
            onPointerDown={() => {
              menuInteractionFromPointerRef.current = true;
            }}
            onKeyDown={() => {
              menuInteractionFromPointerRef.current = false;
            }}
            disabled={moreInFlight}
            className={cn(actionButtonClass, 'data-[state=open]:bg-[var(--cmd-palette-item-hover)]')}
            aria-label={t('chat.messageActionBar.moreActions')}
          >
            {moreInFlight ? (
              <Spinner size={14} strokeWidth={2} className="text-[var(--cmd-palette-item-meta)]" />
            ) : (
              <Ellipsis
                size={14}
                strokeWidth={2}
                className={actionIconClass}
              />
            )}
          </button>
        </Tip>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align={align === 'left' ? 'start' : 'end'}
        sideOffset={4}
        onPointerDownCapture={() => {
          menuInteractionFromPointerRef.current = true;
        }}
        onPointerDownOutside={() => {
          menuInteractionFromPointerRef.current = true;
        }}
        onKeyDownCapture={() => {
          menuInteractionFromPointerRef.current = false;
        }}
        onCloseAutoFocus={(event) => {
          if (menuInteractionFromPointerRef.current) event.preventDefault();
        }}
        className="min-w-[184px]"
      >
        {onAddToChat && (
          <DropdownMenuItem
            onSelect={(event) => {
              event.stopPropagation();
              onAddToChat();
            }}
            className={MENU_ITEM_CLASS}
          >
            <MessageSquarePlus size={14} strokeWidth={2} className="shrink-0" />
            {t(conversationBackend ? 'chat.quote.addToConversation' : 'chat.quote.addToChat')}
          </DropdownMenuItem>
        )}
        {copyLinkText && (
          <DropdownMenuItem
            onSelect={(event) => {
              event.stopPropagation();
              void handleCopyLink();
            }}
            className={MENU_ITEM_CLASS}
          >
            <Link2 size={14} strokeWidth={2} className="shrink-0" />
            {t('chat.messageActionBar.copyLink')}
          </DropdownMenuItem>
        )}
        {onEditInMenu && (
          <DropdownMenuItem
            disabled={inFlight}
            onSelect={(event) => {
              event.stopPropagation();
              onEditInMenu();
            }}
            className={MENU_ITEM_CLASS}
          >
            <Pencil size={14} strokeWidth={2} className="shrink-0" />
            {t('chat.messageActionBar.edit')}
          </DropdownMenuItem>
        )}
        {canRewind && (
          <DropdownMenuItem
            disabled={rewindInFlight}
            onSelect={(event) => {
              event.stopPropagation();
              if (!rewindInFlight) onRewind?.();
            }}
            className={MENU_ITEM_CLASS}
          >
            <Undo2 size={14} strokeWidth={2} className="shrink-0" />
            {t('chat.messageActionBar.rewind')}
          </DropdownMenuItem>
        )}
        {onDelete && (
          <>
            {(onAddToChat || copyLinkText || onEditInMenu || canRewind) && (
              <DropdownMenuSeparator />
            )}
            <DropdownMenuItem
              disabled={deleting}
              onSelect={(event) => {
                event.stopPropagation();
                void handleDelete();
              }}
              variant="danger"
              className={MENU_ITEM_CLASS}
            >
              <Trash2 size={14} strokeWidth={2} className="shrink-0" />
              {t('chat.messageActionBar.delete')}
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );

  // align='left'  → [copy][share][fork][more][time][cost]   (assistant)
  // align='right' → [time][copy][share][fork][edit][more]   (user)
  const items =
    align === 'left'
      ? [copyBtn, shareBtn, forkBtn, moreMenu, timeText, usageText]
      : [timeText, copyBtn, shareBtn, forkBtn, editBtn, moreMenu];

  return (
    <div
      // 操作栏是纯交互件:分享图片的光栅化会按这个标记整条剔除,不进产物。
      {...{ [SHARE_EXCLUDE_ATTR]: '' }}
      data-chat-copy-exclude=""
      className={cn(
        'flex flex-wrap items-center gap-0.5',
        align === 'right' ? 'justify-end' : 'justify-start',
        // 250ms is long enough to perceive the fade without dragging.
        // Hover re-enters mid-fade interpolate from the current opacity
        // (browser CSS transition behavior — no replay from 0).
        'transition-opacity duration-[var(--motion-enter)] ease-[var(--motion-ease-out)] motion-reduce:transition-none',
        visible || menuOpen || forkConfirmed || traceOpen
          ? 'opacity-100'
          : 'opacity-0 pointer-events-none focus-within:opacity-100 focus-within:pointer-events-auto',
        // Menu-owned actions dim the entire bar and block clicks. Fork only
        // disables its own button so More remains available.
        moreInFlight && 'opacity-60 pointer-events-none',
      )}
    >
      {items}
    </div>
  );
}
