// Modified by the Kwork project.
import { SlidersHorizontal, Star, Zap } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type {
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
} from 'react';

import type { ProviderView, UnifiedModelEntry } from '@cindy/model-providers';

import type { AgentKind } from '@/hooks/useAgentCapabilities';
import { cn } from '@/lib/utils';
import { COMPOSER_MENU_ROW, menuRowAttrs } from '@/components/ui/menu-row';
import type { Effort } from '@/lib/userPreferences.types';

import { EFFORT_TIER_COLORS, PRICE_TIER_COLORS } from '@/themes/effortTierColors';

import { agentOptionOf } from './agentOptions';
// 图标规则(模型条目 icon 优先、缺省回落来源供应商标)只有一份实现,复用它而不是抄一份。
import { ModelIconMark } from './ModelSelector';
import { anchorKey, type UnifiedAnchor, type UnifiedRowConfig } from './unifiedModelSelection';

/**
 * 行内价格展示(设计稿 v4 定稿的 F 样式):
 *   - `free` → 「限时免费」淡染小徽标;
 *   - `tier` → $ 档串($×1-3);**有折扣时**按折扣比例点亮,灰格是省掉的部分,尾随
 *     「↓X%」淡染小字。
 * 颜色语义(Chris 2026-08-14 裁决,第二版):**颜色只由点亮格数决定** —— 亮 1 格绿、
 * 2 格黄、3 格红,与模型档位无关。$$$ 打六折亮两格就是黄,$$ 打六折亮一格就是绿;
 * 无折扣行全亮,自然落回档位色。精确省幅由 ↓X% 与悬停说明表达。
 * 不传 = 无报价,行内不渲染任何价格节点(别把每行都加宽)。
 */
export interface UnifiedRowPriceDisplay {
  kind: 'free' | 'tier';
  /** 符号个数:按标准价分档(折扣不改变)。 */
  tier?: 1 | 2 | 3;
  /**
   * 档串用的货币符号,按**该行报价的币种**取(CNY → ¥、USD → $)。设计稿里中文报价
   * 是 ¥¥¥,写死 $ 会让国内用户看到一串对不上账单的美元号。
   */
  symbol?: string;
  /** 折扣行:折后价占比(0-100,亮段宽度);无折扣不传。 */
  paidPct?: number;
  /** 折扣行:↓X% 的 X。 */
  discountPct?: number;
  /** 已本地化的悬停说明(折扣幅度全文)。 */
  title?: string;
}

/** 价格档位与折扣展示。 */
function PriceTierMarks({
  priceDisplay,
  symbol,
  tier,
}: {
  priceDisplay: UnifiedRowPriceDisplay;
  symbol: string;
  tier: 1 | 2 | 3;
}) {
  const marks = symbol.repeat(tier);
  const { paidPct, discountPct } = priceDisplay;
  return (
    <span
      data-price-tier
      className="flex shrink-0 items-center gap-1"
      {...(priceDisplay.title ? { title: priceDisplay.title } : {})}
    >
      {paidPct !== undefined && discountPct !== undefined ? (
        (() => {
          const lit = litWholeMarks(paidPct, tier);
          // 颜色按点亮字符数四舍五入取 1 绿 / 2 黄 / 3 红(见 UnifiedRowPriceDisplay 头注)。
          const colorTier = Math.min(3, Math.max(1, Math.round(lit))) as 1 | 2 | 3;
          return (
            <>
              <span
                aria-hidden
                className="relative inline-block text-11 font-semibold leading-none tracking-[0.5px]"
              >
                <span className="invisible">{marks}</span>
                <span className="absolute inset-0 text-[var(--text-disabled)]">
                  {marks}
                </span>
                <span
                  className="absolute inset-0"
                  style={{
                    color: PRICE_TIER_COLORS[`t${colorTier}`],
                    clipPath: `inset(0 ${100 - (lit / tier) * 100}% 0 0)`,
                  }}
                >
                  {marks}
                </span>
              </span>
              <span
                data-discount-badge
                // 设计稿 `.badge.save-tint`:淡染胶囊(14% 底 + 同色字),不是裸绿字 ——
                // 裸字在长模型名旁边会被读成名字的一部分。
                className="inline-flex shrink-0 items-center rounded-full px-2 py-[1px] text-10 font-medium leading-[1.45]"
                style={{
                  color: EFFORT_TIER_COLORS.low,
                  backgroundColor: `color-mix(in srgb, ${EFFORT_TIER_COLORS.low} 14%, transparent)`,
                }}
              >
                {`↓${discountPct}%`}
              </span>
            </>
          );
        })()
      ) : (
        // 无折扣:全格点亮 → 颜色按格数(1 绿 / 2 黄 / 3 红),与折扣行同一条规则。
        <span
          className="text-11 font-semibold leading-none tracking-[0.5px]"
          style={{ color: PRICE_TIER_COLORS[`t${tier}`] }}
        >
          {marks}
        </span>
      )}
    </span>
  );
}

/** 整格点亮(classic,Chris 2026-08-14 第二版):亮几格 = round(实付比例 × 格数),至少 1 格。 */
const litWholeMarks = (paidPct: number, tier: 1 | 2 | 3): number =>
  Math.min(tier, Math.max(1, Math.round((paidPct / 100) * tier)));
/** 单行(双行布局):L1 图标 · 名称 · ☆ · 三元组 · 勾;L2 一句描述。 */
export function UnifiedModelRow({
  entry,
  anchor,
  config,
  selected,
  active,
  isFavoriteRow,
  justFavorited,
  interactionDisabled,
  effortLabelOf,
  providers,
  onReveal,
  onSelect,
  onStar,
  onRevealForKeyboard,
  priceDisplay,
  subscriptionLabel,
  configurationEnabled = true,
  measurementOnly = false,
}: {
  measurementOnly?: boolean;
  entry: UnifiedModelEntry;
  anchor: UnifiedAnchor;
  config: UnifiedRowConfig;
  selected: boolean;
  active: boolean;
  isFavoriteRow: boolean;
  justFavorited: boolean;
  interactionDisabled: boolean;
  effortLabelOf: (agent: AgentKind, effort: Effort) => string;
  providers: readonly ProviderView[];
  onReveal: (anchor: UnifiedAnchor, element: HTMLElement, toggle?: boolean) => void;
  onSelect: () => void;
  onStar: () => void;
  /** Keyboard opening also moves focus into the configuration. */
  onRevealForKeyboard: (anchor: UnifiedAnchor, element: HTMLElement) => void;
  /** 行内价格展示;不传 = 无报价。字段语义见 `UnifiedRowPriceDisplay`。 */
  priceDisplay?: UnifiedRowPriceDisplay;
  /**
   * 已本地化的「订阅」小签(设计稿 `.badge.sub`)。仅**订阅接入且无按量报价**的行传 ——
   * 那类模型走套餐额度,行内画 $ 档串会误导成按量计费。
   */
  subscriptionLabel?: string;
  configurationEnabled?: boolean;
}) {
  const { t } = useTranslation();
  const provider = providers.find((item) => item.id === entry.providerId);
  const priceSymbol = priceDisplay?.symbol ?? '$';
  const engineOption = agentOptionOf(config.engine);
  const openConfig = (element: HTMLElement, toggle = false) => {
    onReveal(anchor, element, toggle);
  };
  const tripleTitle = `${engineOption.label}${
    configurationEnabled && config.effort ? ` · ${effortLabelOf(config.agent, config.effort)}` : ''
  }${configurationEnabled && config.fast ? ' · Fast' : ''}`;

  // 行根节点统一处理选中、浮层与键盘，内嵌按钮阻止事件冒泡。
  const rowRootProps = measurementOnly ? {} : {
    role: 'option' as const,
    'aria-selected': selected,
    'aria-disabled': interactionDisabled ? true : undefined,
    // ← 开配置浮层是这一行唯一的键盘入口,不声明就只有摸索得到(读屏用户尤甚)。
    'aria-keyshortcuts': 'ArrowLeft',
    tabIndex: interactionDisabled ? -1 : 0,
    'data-model-selected': selected ? ('true' as const) : undefined,
    // Shared menu row: the panel's glide highlight; the chosen row keeps its static fill (below).
    ...menuRowAttrs(),
    'data-state': active ? 'open' : selected ? 'checked' : undefined,
    'data-unified-anchor': anchorKey(anchor),
    onContextMenu: (event: ReactMouseEvent<HTMLDivElement>) => {
      if (interactionDisabled) return;
      event.preventDefault();
      openConfig(event.currentTarget);
    },
    onClick: () => {
      if (interactionDisabled) return;
      onSelect();
    },
    onKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.target !== event.currentTarget || interactionDisabled) return;
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        onRevealForKeyboard(anchor, event.currentTarget);
        return;
      }
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      onSelect();
    },
  };

  const starButton = measurementOnly ? <span className="h-5 w-5 shrink-0" /> : (
    <button
      type="button"
      disabled={interactionDisabled}
      onClick={(event) => {
        event.stopPropagation();
        onStar();
      }}
      title={
        isFavoriteRow
          ? t('newChat.modelSelector.unified.removeFavorite')
          : t('newChat.modelSelector.unified.addFavorite')
      }
      aria-label={
        isFavoriteRow
          ? t('newChat.modelSelector.unified.removeFavorite')
          : t('newChat.modelSelector.unified.addFavorite')
      }
      className={cn(
        'flex h-5 w-5 shrink-0 items-center justify-center rounded-[6px] transition-opacity',
        isFavoriteRow || justFavorited
          ? 'text-[var(--favorite-star)] opacity-100'
          : 'text-[var(--text-tertiary)] opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100 hover:text-[var(--favorite-star)]',
      )}
    >
      <Star size={14} fill={isFavoriteRow || justFavorited ? 'currentColor' : 'none'} />
    </button>
  );
  const customizeButton = measurementOnly ? <span className="h-5 w-5 shrink-0" /> : (
    <button
      type="button"
      data-row-customize
      aria-expanded={active}
      aria-haspopup="dialog"
      disabled={interactionDisabled}
      onClick={(event) => {
        event.stopPropagation();
        const row = event.currentTarget.closest('[data-unified-anchor]');
        if (row instanceof HTMLElement) openConfig(row, true);
      }}
      title={t('newChat.modelSelector.unified.customize')}
      aria-label={t('newChat.modelSelector.unified.customize')}
      className={cn(
        'flex h-5 w-5 shrink-0 items-center justify-center rounded-[6px] transition-opacity',
        active
          ? 'text-[var(--text-secondary)] opacity-100'
          : 'text-[var(--text-tertiary)] opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100 hover:text-[var(--text-secondary)]',
      )}
    >
      <SlidersHorizontal size={14} />
    </button>
  );

  return (
    <div
      {...rowRootProps}
      className={cn(
        // DESIGN §4 Composer dropdown rows: shared row text and motion; the list's glide
        // highlight marks the pointer / keyboard-focused row and the row whose config is open.
        // The model panel is the one exception on the chosen row: whole-row fill, no check.
        COMPOSER_MENU_ROW,
        '[&+[data-unified-anchor]]:mt-1 group/row flex w-full cursor-pointer flex-col px-3 py-2',
        // The glide layer covers the hovered row, so the static fill steps aside there.
        selected && 'bg-sidebar-item-hover data-[menu-active]:bg-transparent',
        interactionDisabled && 'cursor-not-allowed opacity-50',
      )}
    >
      <div className="flex items-center gap-2">
        {/* 设计稿 .mark:18×18 定位盒(图标本体 13-17px 居中)。没有这个盒,名字起点
            随图标实际宽度浮动,第二行描述的 26px 缩进(18+8)就对不上第一行的名字。 */}
        <span className="flex h-[18px] w-[18px] shrink-0 items-center justify-center">
          {!measurementOnly && <ModelIconMark
            {...(entry.icon !== undefined ? { icon: entry.icon } : {})}
            providerId={entry.providerId}
            {...(provider?.name !== undefined ? { name: provider.name } : {})}
            {...(provider?.routing !== undefined ? { routing: provider.routing } : {})}
            {...(provider?.logoKind !== undefined ? { logoKind: provider.logoKind } : {})}
            colorClass="text-[var(--text-secondary)]"
            withMargin={false}
          />}
        </span>
        <span
          // 布局同设计稿 .m-name:内容宽、不 grow —— 徽标/钱串紧贴模型名左排,
          // 右侧三元组由 ml-auto 推到最右;空间不足时名字先收缩截断,title 给全名。
          // 字号/字重**不跟设计稿的 13.5px/normal**,按旧选择器恢复(text-14 + medium):
          // Chris 2026-08-13 实测裁决 —— 名字变小去粗后与描述行难以区分。
          title={entry.displayName}
          className="min-w-0 truncate font-medium leading-5"
        >
          {entry.displayName}
        </span>
        {subscriptionLabel && (
          <span
            data-subscription-badge
            className="inline-flex shrink-0 items-center rounded-full bg-[var(--surface-chip)] px-2 py-[1px] text-10 font-normal leading-[1.45] text-[var(--text-secondary)]"
          >
            {subscriptionLabel}
          </span>
        )}
        {priceDisplay?.kind === 'free' && (
          <span
            data-price-free
            className="inline-flex shrink-0 items-center rounded-full px-2 py-[1px] text-10 font-medium leading-[1.45]"
            style={{
              color: EFFORT_TIER_COLORS.low,
              backgroundColor: `color-mix(in srgb, ${EFFORT_TIER_COLORS.low} 14%, transparent)`,
            }}
          >
            {t('newChat.modelSelector.pricing.free')}
          </span>
        )}
        {priceDisplay?.kind === 'tier' && priceDisplay.tier !== undefined && (
          <PriceTierMarks
            priceDisplay={priceDisplay}
            symbol={priceSymbol}
            tier={priceDisplay.tier}
          />
        )}
        {starButton}
        {configurationEnabled && customizeButton}
        {/* 常驻三元组:引擎图标 + 推理强度 + ⚡。所有行同构,自定义行整组提亮一档。
            设计稿 .l1-right:margin-left auto 把右侧簇推到最右,左侧簇贴名字排。 */}
        <span data-model-row-meta className="ml-auto flex shrink-0 items-center gap-2">
          <span
            title={tripleTitle}
            data-unified-triple
            // 颜色恒定,不随「已自定义」提亮(Chris 2026-08-16 裁决,所有行一致)。
            className="flex max-w-[118px] shrink-0 items-center gap-1 truncate text-12 font-normal text-[var(--text-tertiary)]"
          >
            {measurementOnly
              ? <span className="h-3 w-3 shrink-0" />
              : <engineOption.Mark size={12} className="shrink-0" />}
            {configurationEnabled && config.effort && (
              <span className="truncate">{effortLabelOf(config.agent, config.effort)}</span>
            )}
            {configurationEnabled && config.fast && (measurementOnly
              ? <span className="h-[11px] w-[11px] shrink-0" />
              : <Zap
                size={11}
                fill="currentColor"
                className="shrink-0"
                aria-label={t('newChat.modelSelector.meta.fastBadge')}
              />
            )}
          </span>
        </span>
        {/* 行尾不放 ✅(Chris 2026-08-13 裁决:选中已有整行底色,再加勾是重复信号,
            还平白吃掉一列宽度);选中态语义由 aria-selected 承载。模型面板是输入框菜单
            「选中 = 勾 + 500」约定的唯一例外,2026-10-04 用户再次确认保留整行底色、不加勾。 */}
      </div>
      {entry.description && (
        // 单行截断 + title 全文;宽度上限收紧到约等于最长模型名的量级(~30ch)——
        // 描述是辅助信息,不该比模型名更长地占据视线(2026-08-13 实测反馈)。
        // 颜色按旧选择器恢复用 --text-secondary(同日裁决:tertiary 太淡看不清;
        // 与名字的区分靠名字的 14px/medium,不靠把描述压淡)。
        <div
          title={entry.description}
          className="min-w-0 max-w-[30ch] truncate pl-[26px] pt-px text-12 font-normal leading-[1.4] text-[var(--text-secondary)]"
        >
          {entry.description}
        </div>
      )}
    </div>
  );
}
