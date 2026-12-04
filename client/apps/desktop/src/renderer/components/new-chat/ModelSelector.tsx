// Modified by the Kwork project.
import { ErrorNotice } from '@/components/ui/error-notice';
import { Button } from '@/components/ui/button';
import {
  useCallback,
  useState,
  useMemo,
  useEffect,
  useRef,
  type CSSProperties,
  type ReactNode,
} from 'react';
import {
  Check,
  ChevronDown,
  CircleAlert,
  Clock3,
  Loader2,
  PlugZap,
  Plus,
  RefreshCw,
  Search,
  Unplug,
  Zap,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { flashScrollbar } from '@/lib/scrollbarAutoHide';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { MorphPopover } from '@/components/ui/morph-popover';
import { currentFocusedRow } from '@/components/ui/dropdown-menu-highlight';
import {
  COMPOSER_MENU_ROW,
  MenuHighlightLayer,
  menuPanelAttrs,
  menuRowAttrs,
  useMenuPanel,
  withMenuLabels,
} from '@/components/ui/menu-row';
import { EffortSlider } from '@/components/ui/effort-slider';
import { AnthropicMark } from '@/components/icons/AnthropicMark';
import { OpenAIMark } from '@/components/icons/OpenAIMark';
import { XDIncMark } from '@/components/icons/XDIncMark';
import { hasProviderLogo, ProviderLogoMark } from '@/components/icons/ProviderLogoMark';
import { agentOptionOf } from './agentOptions';
import type { SelectableVendor } from '@/lib/agentVendors';
import {
  UnifiedModelPanel,
  type UnifiedModelPanelProps,
  type UnifiedSelectedRow,
} from './UnifiedModelPanel';
import { useModelDiscoveryPending } from './useModelDiscoveryPending';
import { VendorSegmentedSwitcher } from './VendorSegmentedSwitcher';
import {
  evictDeviceCapabilities,
  prefetchDeviceCapabilities,
  useAgentCapabilities,
  type AgentCapabilities,
  type AgentKind,
} from '@/hooks/useAgentCapabilities';
import { useApiKey } from '@/hooks/useApiKey';
import { useGatewayModelPricing, useReferenceModelPricing } from '@/hooks/useModelPricing';
import { useProviders } from '@/hooks/useProviders';
import {
  evictDeviceProviders,
  prefetchDeviceProviders,
  useDeviceProviders,
} from '@/hooks/useDeviceProviders';
import {
  modelPriceDiscountLabelValues,
  modelPricePresentation,
} from '@/lib/modelPriceFormat';
import {
  filterChatBridgedCodexProviders,
  isChatBridgedCodexProvider,
  isDeviceModelVisible,
  providerMonogram,
  resolveVisibleModelAgentKind,
  selectVisibleModels,
} from '@/lib/providerModels';
import type { Effort } from '@/lib/userPreferences.types';
import type { ComposerSelectionProfile } from './composerModelSelection';
import {
  CHATGPT_MODEL_PREFIX,
  XAI_MODEL_PREFIX,
  isSubscriptionDirectModel,
} from '../../../shared/subscriptionModels';
import { isAwbProductModeEnabled } from '../../../shared/awbProductMode';
import { isModelEnabled, useModelVisibilityVersion } from '@/state/modelVisibilityPrefs';
import { seedDefaultFavorite } from '@/state/modelFavorites';
import { useProviderModelMemoryVersion } from '@/state/providerModelMemory';
import { useDeviceLinkModelMirrorVersion } from '@/state/deviceLinkModelMirror';
import {
  chatEligibleSourcesForModel,
  connectedProvidersForAgent,
  actualSourceIdForModel,
  effectiveSourceIdForModel,
  findCatalogModel,
  nativeDefaultSourceId,
  getModel,
  modelSupportsFastMode,
  providerOffersModel,
  resolveModelIconKind,
  sourcesForModel,
  unifiedModelEntries,
  visibleModelUnion,
  type ProviderView,
} from '@cindy/model-providers';
import { isProviderLogoKind } from '@cindy/model-providers/branding';
import { getModelPriceQuote } from '../../../shared/modelPriceQuote';
import { applyProviderOrder } from '../../../shared/providerOrder';
import type { ModelPricingCatalog } from '../../../shared/regionalMoney';
import { buildProviderSections } from './sourceSwitch';

// 短刷新（尤其 auto-refresh cooldown 命中）不应让状态行参与 MorphPopover 的首帧量高：
// 否则它在 220ms 开场内消失后，settle 补量会把面板再缩一次，形成“先变大再变小”。
// 300ms 门槛也与仓库其它本地/远程混合 loading 提示一致；真正的秒级发现仍会明确反馈。
const MODEL_DISCOVERY_INDICATOR_DELAY_MS = 300;

/**
 * 工具栏紧凑统一面板宽度。规格 `docs/product-rules/model-selector-unified.md` §1.2：
 * max-content，下限 300px，上限 min(460px, 100vw-48px)。完整 class 字面量必须留在
 * 源码里给 Tailwind 扫描；改数字时同步规格。
 */
export const UNIFIED_COMPACT_PANEL_MAX_WIDTH_PX = 460;
export const UNIFIED_COMPACT_PANEL_WIDTH_CLASS =
  'w-max min-w-[300px] max-w-[min(460px,calc(100vw-48px))]';

/**
 * 标签降级按选择器 pane 宽度生效。这里的 width 是整个 pane 宽度，不是模型名
 * 实际可用宽度；行还要扣掉左右 padding、来源图标、effort 和选中勾选。因此不能把
 * 300px 当成“能放下全部标签”的阈值，否则英文 Subscription 会先把模型名压成省略号。
 * 模型名优先：促销标签先收起，订阅标签随后收起，只保留「已隐藏」和选中勾选。
 * full 只在宽过紧凑面板上限时启用，避免 460px 触顶时促销标签把刚留给长模型名的空间吃回去。
 */
export type ModelTagDensity = 'full' | 'subscription' | 'hidden';

export function modelTagDensityForWidth(width: number | null): ModelTagDensity {
  if (width === null || width > UNIFIED_COMPACT_PANEL_MAX_WIDTH_PX) return 'full';
  if (width >= 370) return 'subscription';
  return 'hidden';
}

// 厂商分类 / 分组标题 key 表的纯逻辑在 ./sourceSwitch。这里 re-export 给 ChatInput
// (它从 './ModelSelector' import categorize / CATEGORY_LABEL_KEY / ModelCategory 做跨厂商确认弹窗)。
export { categorize, CATEGORY_LABEL_KEY, type ModelCategory } from './sourceSwitch';

/**
 * 【非当前选中】模型行的 effort/fast 全局预设读写器,由调用方按设备边界注入(ModelSelector 本身
 * 不耦合具体存储)。
 *   - 本地草稿 / 已创建会话 → providerModelMemory(跨对话、跨重启持久)
 *   - device-link 远程草稿 / 会话 → 被控端全局预设的纯显示镜像(写穿被控端),控制端本地不落记忆
 *   - 不传(flat 选择器:CreateWorkerPopover 等)→ 非选中行不读不写任何记忆,只显示模型默认
 * 选中行仍只读调用方 props:已创建会话的 props 来自 live DB/runtime,因此不会被其它对话覆盖;
 * 首页草稿的 props 则由 NewMakerDraftRoute 从同一份全局预设派生,没有“当前会话保护”。
 */
export interface ModelMemoryAccessors {
  getEffort: (agent: AgentKind, providerId: string, modelId: string) => Effort | undefined;
  setEffort: (agent: AgentKind, providerId: string, modelId: string, effort: Effort) => void;
  /** 真正选中 / 使用模型时同时更新该来源 lastModel;只编辑非选中行不调用。 */
  setChoice?: (agent: AgentKind, providerId: string, modelId: string, effort: Effort) => void;
  getFast: (agent: AgentKind, providerId: string, modelId: string) => boolean | undefined;
  setFast: (agent: AgentKind, providerId: string, modelId: string, enabled: boolean) => void;
  /**
   * 「恢复推荐 / 回落默认」用的**删除**入口(2026-08-17 review H3)。
   *
   * 记忆表是 override 表:表里**没有**该键 ⇒ 跟随当前版本的目录默认。恢复推荐若把这一版的
   * defaultEffort **快照**写回去,用户就被钉死在旧默认上 —— 服务端之后改了推荐档,没自定义过
   * 的人吃不到(与 modelEnginePrefs 的 clear 语义、configuration-and-overrides §4 同一条)。
   *
   * **可选**:device-link 的被控端镜像走隧道写穿,协议里没有「删除」这一笔(加它属于跨端
   * wire protocol 变更,不在本次范围)。没注入时 `resetToRecommended` 退回既有的快照写法,
   * 行为与改动前一致。
   */
  clearEffort?: (agent: AgentKind, providerId: string, modelId: string) => void;
  /** 同 `clearEffort`,针对 Fast(缺省即关,所以删除与写 false 显示等价,但不钉住默认)。 */
  clearFast?: (agent: AgentKind, providerId: string, modelId: string) => void;
}

// 供应商完整展示名:三个内置 id 复用设置页 i18n 标题(settings.providers.<id>.title),
// 自定义供应商使用目录里的 provider.name。
const PROVIDER_TITLE_KEY: Record<string, string> = {
  anthropic: 'settings.providers.anthropic.title',
  openai: 'settings.providers.openai.title',
  xd: 'settings.providers.xd.title',
};

const MODEL_LIST_DEFAULT_MAX_HEIGHT_PX = 300;
// 一级菜单只保留单行模型信息与必要标签：20px 内容 + 16px 纵向 padding。
const MODEL_LIST_ROW_HEIGHT_PX = 36;
const MODEL_LIST_ROW_GAP_PX = 2;

export function modelListMaxHeightForRows(maxVisibleRows?: number): number | undefined {
  if (maxVisibleRows === undefined || !Number.isFinite(maxVisibleRows)) return undefined;
  const rows = Math.max(1, Math.floor(maxVisibleRows));
  return Math.min(
    MODEL_LIST_DEFAULT_MAX_HEIGHT_PX,
    rows * MODEL_LIST_ROW_HEIGHT_PX + Math.max(0, rows - 1) * MODEL_LIST_ROW_GAP_PX,
  );
}

function providerDisplayName(p: ProviderView, t: (key: string) => string): string {
  const key = PROVIDER_TITLE_KEY[p.id];
  return key ? t(key) : p.name;
}

/**
 * 按来源 id + 引擎找供应商视图。AWB 会话的 providersOverride 里有**两份同 id**
 * ('awb-server')的合成来源——claude-code / codex 各一份,logoKind、模型目录、
 * Fast 支持都只挂在自己引擎名下。只按 id find 会永远命中排在前面的 claude-code
 * 那份:Codex 会话的 trigger 图标 / 模型条目 / Fast 门控就全查到 Claude 的拷贝上。
 * 所以凡按 activeSourceId / currentProviderId 反查来源,必须带 agent 收窄。
 */
function findProviderForAgent(
  providers: ProviderView[],
  providerId: string,
  agentKind?: AgentKind | null,
): ProviderView | undefined {
  return agentKind
    ? providers.find((p) => p.id === providerId && p.agents.includes(agentKind))
    : providers.find((p) => p.id === providerId);
}

/** Display-only alias lookup; implicit choices retain the default-source eligibility/order. */
function modelDisplayProvider(
  providers: ProviderView[], providerId: string | null | undefined,
  modelId: string, agent: AgentKind, actualRoute: boolean,
): ProviderView | undefined {
  if (providerId) return providers.find((provider) => provider.id === providerId);
  const resolveSource = actualRoute ? actualSourceIdForModel : effectiveSourceIdForModel;
  const eligible = providers.filter((provider) => {
    // Source eligibility must preserve distinct products such as [1m]. Metadata
    // may fall back to the base model only after the source has been selected.
    const model = findCatalogModel(provider, modelId, agent, { exact: true });
    return model && resolveSource([provider], provider.id, model.id, agent) === provider.id;
  });
  const defaultId = nativeDefaultSourceId(eligible, agent);
  return eligible.find((provider) => provider.id === defaultId);
}

// 来源供应商 → 单色官方 mark(fill=currentColor)。trigger 默认右间距 + trigger 文字色;
// 列表行前缀通过 colorClass / withMargin 改用 secondary 色 + 由 flex gap 控间距。
export function ProviderMark({
  providerId,
  name,
  routing,
  logoKind,
  colorClass = 'text-[var(--model-trigger-text)]',
  withMargin = true,
  dense = false,
}: {
  providerId: string;
  name?: string;
  routing?: ProviderView['routing'];
  logoKind?: ProviderView['logoKind'];
  colorClass?: string;
  withMargin?: boolean;
  /** 列表行前缀用 dense:比 trigger 小一档(约 -10%)。两套静态尺寸,JIT 友好。 */
  dense?: boolean;
}) {
  const common = cn(withMargin && 'mr-1.5', 'shrink-0', colorClass);
  const markSize = dense ? 12.3 : 13;
  if (isProviderLogoKind(logoKind) || hasProviderLogo(providerId, routing)) {
    return (
      <ProviderLogoMark
        providerId={providerId}
        routing={routing}
        logoKind={logoKind}
        size={markSize}
        className={
          providerId === 'xd'
            ? cn(dense ? 'h-[8.4px] w-[14.2px]' : 'h-[9px] w-[15px]', common)
            : common
        }
      />
    );
  }
  if (!name) return null;
  // 未知自定义供应商:首字母描边方盒(border 跟随 currentColor = colorClass 设定的文字色)。
  return (
    <span
      className={cn(
        withMargin && 'mr-1.5',
        'flex shrink-0 items-center justify-center rounded-[4px] border border-current font-semibold leading-none',
        dense ? 'h-[14.2px] w-[14.2px] text-10' : 'h-[15px] w-[15px] text-10',
        colorClass,
      )}
      aria-hidden
    >
      {providerMonogram(name)}
    </span>
  );
}

/**
 * 模型行 / trigger 的图标 —— 统一规则(桌面与手机同源,见 resolveModelIconKind):
 * 模型条目带 `icon`(**AI Gateway / 目录设定**)就渲染对应厂牌 mark;缺省或未知值
 * 回落该行来源供应商标(ProviderMark)。禁止在客户端按 model id 猜厂牌。
 */
export function ModelIconMark({
  icon,
  providerId,
  name,
  routing,
  logoKind,
  colorClass = 'text-[var(--model-trigger-text)]',
  withMargin = true,
  dense = false,
}: {
  /** 模型条目的展示图标 id(CatalogModel.icon);undefined = 未设定。 */
  icon?: string;
  /** 回落用的来源供应商 id / 展示名(与 ProviderMark 同语义)。 */
  providerId: string;
  name?: string;
  routing?: ProviderView['routing'];
  logoKind?: ProviderView['logoKind'];
  colorClass?: string;
  withMargin?: boolean;
  dense?: boolean;
}) {
  const kind = resolveModelIconKind(icon);
  if (kind) {
    const common = cn(withMargin && 'mr-1.5', 'shrink-0', colorClass);
    const markSize = dense ? 12.3 : 13;
    if (kind === 'claude') return <AnthropicMark size={markSize} className={common} />;
    if (kind === 'codex') return <OpenAIMark size={markSize} className={common} />;
    return (
      <XDIncMark
        size={markSize}
        className={cn(dense ? 'h-[8.4px] w-[14.2px]' : 'h-[9px] w-[15px]', common)}
      />
    );
  }
  return (
    <ProviderMark
      providerId={providerId}
      name={name}
      routing={routing}
      logoKind={logoKind}
      colorClass={colorClass}
      withMargin={withMargin}
      dense={dense}
    />
  );
}

// 单栏列表里每行消费的最小模型形状(SectionModel 与 renderer ModelDescriptor 都满足)。
interface RowModel {
  id: string;
  displayName: string;
  efforts: readonly Effort[];
  defaultEffort: Effort | null;
  effortDisplayNames?: Partial<Record<string, string>>;
  /** 展示图标 id(AI Gateway / 目录设定,SectionModel.icon);flat 列表的 ModelDescriptor 无此字段。 */
  icon?: string;
}

type Translate = (key: string, options?: { defaultValue?: string }) => string;

export function modelEffortLabel(
  t: Translate,
  m: Pick<RowModel, 'effortDisplayNames'> | null | undefined,
  e: Effort,
  agentDisplayName?: string,
): string {
  return t(`effortLevels.${e}`, {
    defaultValue: m?.effortDisplayNames?.[e] ?? agentDisplayName ?? e,
  });
}

function ModelPromotionBadge({ children }: { children: ReactNode }) {
  return (
    <span
      data-model-promotion-badge
      className="inline-flex shrink-0 items-center rounded-full bg-[var(--accent-cta-bg)] px-2 py-[1px] text-11 font-medium leading-[1.45] text-[var(--accent-pure-cta-fg)]"
    >
      {children}
    </span>
  );
}

function RemoteModelLoadNotice({
  status,
  onRetry,
  compact = false,
}: {
  status: 'loading' | 'error';
  onRetry: () => void;
  compact?: boolean;
}) {
  const { t } = useTranslation();
  if (status === 'loading') {
    return (
      <div
        className={cn(
          'flex items-center gap-1.5 text-[var(--text-tertiary)]',
          compact ? 'px-3 pt-0.5 text-12' : 'justify-center px-3 py-6 text-13',
        )}
      >
        <span className="inline-flex shrink-0 animate-spinner motion-reduce:animate-none">
          <Loader2 size={compact ? 12 : 14} />
        </span>
        <span>{t('newChat.modelSelector.remoteLoading')}</span>
      </div>
    );
  }
  return (
    <ErrorNotice
      role="alert"
      className="mx-1"
      message={t('newChat.modelSelector.remoteLoadFailed')}
      actions={
        <Button size="sm" compact onClick={onRetry}>
          <RefreshCw size={12} />
          {t('newChat.modelSelector.retryRemoteModels')}
        </Button>
      }
    />
  );
}

export interface ModelSelectorAgentIdentity {
  vendorKey: 'cc' | 'codex' | 'pi';
  /**
   * current = 已由会话/runtime 元数据确认的当前 Agent；
   * pending = 已登记、将在下一条消息应用的切换目标。
   */
  state: 'current' | 'pending';
}

export function resolveModelSelectorAgentIdentity(
  runtimeAgentKind: AgentKind | null | undefined,
  pendingTarget: AgentKind | null | undefined,
): ModelSelectorAgentIdentity | undefined {
  const toVendorKey = (kind: AgentKind): 'cc' | 'codex' | 'pi' =>
    kind === 'codex' ? 'codex' : kind === 'pi' ? 'pi' : 'cc';
  if (pendingTarget) {
    return {
      vendorKey: toVendorKey(pendingTarget),
      state: 'pending',
    };
  }
  if (!runtimeAgentKind) return undefined;
  return {
    vendorKey: toVendorKey(runtimeAgentKind),
    state: 'current',
  };
}

interface ModelSelectorProps {
  currentSelection?: ComposerSelectionProfile;
  /** Open recovery for the selected source; generic Add model navigation stays separate. */
  onReconnectSource?: () => void;
  modelId: string;
  effort: Effort;
  onModelChange: (modelId: string) => void | boolean | Promise<void | boolean>;
  /**
   * 改深度。返回值(若有)= **这次写入真的落下去了没有**(`false` / 抛错 = 没落;返回 void 的
   * 调用方视为落了)。统一面板的三个「先应用、后清存储」入口(恢复推荐 / 删选中收藏 /
   * 编辑选中收藏)靠它决定要不要收尾;其余调用方照旧无视返回值。
   */
  onEffortChange: (effort: Effort) => void | boolean | Promise<void | boolean>;
  /**
   * per-session 来源选择(B · Provider-first)。
   *   - currentProviderId:本会话当前显式选定的供应商 id(null = 跟随默认路由)。
   *   - onProviderChange:选某行(供应商, 模型)时调用,第 2 参为该行模型 id,第 3 参为该来源该模型的
   *     当前 effort(无 effort 档时为空串),由各调用方一次性落下 provider/model/effort。
   *   - onNavigateToProviders:0 个可连来源时空态 CTA / 列表底部「连接来源」跳设置→供应商页。
   * 三者都不传 → 单栏纯列表(无供应商分段),选行只 onModelChange(老入口 / CreateWorkerPopover)。
   */
  currentProviderId?: string | null;
  /**
   * 返回值(若有)= **这次选择真的应用了没有**(`false` / 抛错 = 没应用;返回 void 的调用方
   * 视为应用了)。统一面板的会话路径靠它决定要不要记收藏锚点 —— 取消上下文容量确认、
   * 远程写穿失败、settingsLocked 都会走到 `false` 那一支(2026-08-17 review 第五轮 M4);
   * 其余调用方照旧无视返回值。
   */
  onProviderChange?: (
    providerId: string | null,
    reconciledModelId?: string,
    reconciledEffort?: Effort,
    reconciledFast?: boolean,
  ) => void | boolean | Promise<void | boolean>;
  onNavigateToProviders?: () => void;
  /**
   * 会话显式选中的来源已断开(由 ChatInput 按 sessionId / deviceLink scoping 计算,见
   * isSelectedSourceDisconnected)。true → trigger 显示**真实选中来源** + 「已断开」错误态,
   * 不回落默认来源图标(否则界面显示的来源与发送实际使用的来源分叉,用户无法自查)。
   * 其他消费方(ScheduleChips / ImDefaultSettingsSection / CreateWorkerPopover 等)不传 = 行为不变。
   */
  sourceDisconnected?: boolean;
  /** 语义同 ModelSelectorContentProps.actualRoute(仅已建会话传 true)。 */
  actualRoute?: boolean;
  /** 当前模型的 Fast 状态和统一面板的配置回调。 */
  fastMode?: boolean;
  /** 语义同 onEffortChange(含返回值口径)。 */
  onFastModeChange?: (enabled: boolean) => void | boolean | Promise<void | boolean>;
  /** 非选中模型行的 effort/fast 全局预设读写器(按本机 / 被控设备隔离)。 */
  modelMemory?: ModelMemoryAccessors;
  /** When provided, only models with this vendorKey are shown in the dropdown. */
  vendorKey?: 'cc' | 'codex' | 'pi';
  /**
   * 已创建会话的 trigger 同时展示 Agent 与模型，避免 Claude Code 使用 OpenAI 模型时
   * 只看来源图标而误判成 Codex。必须由权威 session/runtime 身份或明确切换 intent 提供，
   * 不得从用于模型列表过滤的 vendorKey 推断。紧凑布局仅视觉收起，aria/title 保留完整语义。
   */
  agentIdentity?: ModelSelectorAgentIdentity;
  /** device-link 远程会话所属被控端 id;非空 = 列被控端的模型 + 退化为纯列表(不分供应商段)。 */
  deviceId?: string;
  /**
   * AWB / 测试注入:覆盖供应商目录(优先于本机与 device-link)。
   * 用于 Kwork Server 合成 ProviderView，避免本地空 catalog 挡住远程模型。
   */
  providersOverride?: ProviderView[];
  /**
   * AWB / 测试注入:按引擎覆盖能力(模型 + permission/effort 元数据)。key 缺失的引擎
   * 落回本机 useAgentCapabilities —— session-agent-switch 浏览态需要同时看到 Claude
   * 与 Codex 两桶,只覆盖当前引擎会让浏览另一引擎时空桶(见 useAwbRemoteCatalog 按
   * agent 分缓存的说明)。
   */
  capabilitiesOverride?: Partial<Record<'claude-code' | 'codex', AgentCapabilities | null>> | null;
  /**
   * SSH 远程会话(remoteHostId)传 true:隐藏订阅直连模型(chatgpt/ / xai/)——bridge 只挂在
   * 本地 compat-proxy,远程模式不经它,选了必失败(见 selectVisibleModels 同名参数)。
   */
  excludeSubscriptionDirect?: boolean;
  /**
   * SSH 远程会话(remoteHostId)传 true:隐藏 `wireProtocol: 'openai-chat'` 的 Codex 供应商
   * (DeepSeek / Kimi / GLM 等)——Responses→Chat 桥只挂在本地 codex-proxy,远程不经它
   * (见 selectVisibleModels 同名参数)。
   */
  excludeChatBridgedCodex?: boolean;
  /**
   * device-link 远程切换 in-flight:trigger 置灰 + 禁用点击,直到被控端 echo 回流。
   * 配合 ChatInput 的乐观显示(chip 已显示目标值)给一个「正在生效」的视觉提示,避免回落默认态的跳变。
   * 仅远程会话会为 true;本地会话恒 false。
   */
  switching?: boolean;
  /** 禁用 trigger。用于断线远程会话等只读 composer 状态。 */
  disabled?: boolean;
  /** 窄容器下把 trigger 字号/高度各压一档,默认 false。 */
  dense?: boolean;
  /** 窄 composer 的简略触发器:隐藏 effort / Fast 次要信息并限制模型名宽度。 */
  compactToolbar?: boolean;
  /** 极窄 composer 进一步隐藏模型文字，只保留模型图标和下拉箭头。 */
  ultraCompactToolbar?: boolean;
  /** Trigger presentation: toolbar keeps the compact chat pill; field renders a settings input-like control. */
  triggerVariant?: 'toolbar' | 'field';
  /** CREATE AGENT 首页按 Figma 185:2724 使用独立私有 token。 */
  visualVariant?: 'default' | 'create-agent';
  /** 仅普通 composer 显式开启 chip → panel 容器形变；设置页/worker 等维持 Radix。 */
  useMorphPopover?: boolean;
  /**
   * 指针关闭后的回焦目标(composer 输入框)。选完模型 / 点空白后立刻送回输入框;
   * Esc 仍回 pill(§14.2)。设置页等非 composer 入口不传。
   */
  restoreFocusTarget?: () => HTMLElement | null;
  /** Popover 弹出方向,默认 "top"（底部工具栏向上弹），dialog 内嵌场景传 "bottom"。 */
  popoverSide?: 'top' | 'bottom';
  /**
   * 模型列表最多露出的标准行数；超出后列表自身滚动。
   * 不传时沿用通用面板的 300px 上限，供 Settings 等紧凑场景按行数收窄。
   */
  maxVisibleModelRows?: number;
  /** 关闭模型的 effort / Fast 编辑入口与行内状态摘要；只选择模型 id 的设置项使用。 */
  configurationEnabled?: boolean;
  /** 语义同 ModelSelectorContentProps.unifiedPanel（统一模型选择器面板，默认关闭）。 */
  unifiedPanel?: boolean;
  /** 语义同 ModelSelectorContentProps.sessionEngineFilter（统一面板的会话内形态）。 */
  sessionEngineFilter?: UnifiedModelPanelProps['sessionEngineFilter'];
  /** 语义同 ModelSelectorContentProps.unifiedAgents（参与联合列表的引擎集合）。 */
  unifiedAgents?: readonly AgentKind[];
  /**
   * composer pill 尾部的**引擎小标**(model-selector-unified §1.1)。
   *
   * 传入 = pill 不再写 harness 名字文本(旧形态「Codex · GPT-5.6-Luna · 最高」),改成
   * 「模型名 + 引擎图标 + 思考深度」——图标与档字挨在一起收尾,和面板里每一行右侧的
   * 三元组同构。宽度紧张时**先截模型名**,图标与档字保留(它们是定宽的身份信息,
   * 截掉等于把「现在用哪个引擎、多深」这件事藏起来)。
   *
   * 只有 composer(新会话 / 会话内)传;scheduler / IM / Hook / Subagent / Worker /
   * GhostErrand / 设置这些入口不传,展示逐像素不变。
   *
   * 与 `agentIdentity` 的关系:传了本 prop 就不再渲染 agentIdentity 的名字前缀
   * (含「即将切到 X」),但 title / aria-label 仍原样保留那份措辞 —— 读屏与 hover
   * 拿得到的信息不减,只是视觉上换成图标。
   */
  engineMarkVendor?: SelectableVendor | null;
  /** 语义同 ModelSelectorContentProps.selectedFavoriteUid（统一面板的收藏锚点选中态）。 */
  selectedFavoriteUid?: string | null;
  /** 语义同 ModelSelectorContentProps.onSessionFavoriteAnchorChange（会话内收藏锚点回传）。 */
  onSessionFavoriteAnchorChange?: ModelSelectorContentProps['onSessionFavoriteAnchorChange'];
  /** 语义同 ModelSelectorContentProps.onUnifiedSelect（统一面板选中直通）。 */
  onUnifiedSelect?: ModelSelectorContentProps['onUnifiedSelect'];
  /** 可选的列表首行兜底值，例如“不指定（使用原逻辑）”。 */
  fallbackOption?: { active: boolean; label: string; onSelect: () => void | boolean | Promise<void | boolean> };
  /**
   * 点击**当前已选中**的行时照常回调 onModelChange / onProviderChange（默认 false = 收起了事）。
   * 供「当前值是解析出的继承值、点一下才落成显式值」的调用方（IM 工作目录偏好）使用；
   * 会话场景不要开——那里 modelId 本就是已持久化的值，重选自己是纯无操作。
   */
  reselectEmitsChange?: boolean;
  /**
   * modelId 非空但不在可见清单时的 trigger 文案（默认落「选择模型」占位符）。
   * 供展示已持久化偏好的调用方给出诊断性文案，避免把「存过但当前不可用」显示成「没选过」。
   */
  unknownModelLabel?: (modelId: string) => string;
  /**
   * 可及名上下文前缀(如「模型 · chat」)。多实例同屏(IM 目录偏好逐行一个)时前置到
   * trigger 的 aria-label,行与行才能被读屏区分 —— 与 VendorSegmentedSwitcher.ariaLabel
   * 同一动机;单实例的 composer 不传,行为不变。
   */
  ariaContext?: string;
  /** Increasing value requests opening the picker from an adjacent action. */
  openRequest?: number;
  /**
   * session-agent-switch:会话内显式两步切换引擎(先选 Agent,再选模型)。
   * 传入后列表顶部渲染 Claude / Codex 分段;切到非当前引擎的 tab 进入「浏览目标
   * 引擎模型」态(带提示行),此时点模型行调 onSwitch(而非 onModelChange),由调用方
   * 执行切换事务。切回当前引擎 tab 恢复原行为。仅本机已建会话传入;草稿 /
   * device-link / SSH 远程不传(v1 不支持切换)。
   */
  agentSwitch?: {
    currentVendor: 'cc' | 'codex' | 'pi';
    /**
     * 进入非当前 Agent 浏览态前确认；false 时保持原分段，什么都不改。
     *
     * ★ 必须把**本次目标引擎**交出去(Chris 2026-08-19):调用方的「已确认过就不再问」
     * 判据是「会话上已有**指向该目标**的切换意图」。不传目标,它只能判「有没有意图」,
     * 于是先切 Codex 再选 Pi 时确认框永久静默(见 agentSwitchConfirmation.hasSwitchIntent)。
     */
    confirmBrowseSwitch?: (targetVendor: 'cc' | 'codex' | 'pi') => Promise<boolean>;
    /**
     * 返回值(若有)= 切换事务**真的登记成功了没有**;本两步分段路径不消费它,
     * 声明成宽联合只是为了让同一个 `performAgentSwitch` 能同时喂给这里与统一面板的
     * `onCrossEngineSelect`(后者按真实结果决定要不要做清理动作)。
     */
    onSwitch: (
      targetAgentKind: 'claude-code' | 'codex' | 'pi',
      modelId: string,
      providerId: string | null,
    ) => void | boolean | Promise<void | boolean>;
  };
}

interface ModelSelectorContentProps {
  modelId: string;
  effort: Effort;
  onModelChange: (modelId: string) => void | boolean | Promise<void | boolean>;
  /**
   * 改深度。返回值(若有)= **这次写入真的落下去了没有**(`false` / 抛错 = 没落;返回 void 的
   * 调用方视为落了)。统一面板的三个「先应用、后清存储」入口(恢复推荐 / 删选中收藏 /
   * 编辑选中收藏)靠它决定要不要收尾;其余调用方照旧无视返回值。
   */
  onEffortChange: (effort: Effort) => void | boolean | Promise<void | boolean>;
  fastMode?: boolean;
  /** 语义同 onEffortChange(含返回值口径)。 */
  onFastModeChange?: (enabled: boolean) => void | boolean | Promise<void | boolean>;
  modelMemory?: ModelMemoryAccessors;
  vendorKey?: 'cc' | 'codex' | 'pi';
  /** device-link 远程会话所属被控端 id(列被控端模型)。 */
  deviceId?: string;
  /** AWB 等远程 catalog 注入(语义同 ModelSelectorProps)。 */
  providersOverride?: ProviderView[];
  capabilitiesOverride?: Partial<Record<'claude-code' | 'codex', AgentCapabilities | null>> | null;
  /** SSH 远程会话隐藏订阅直连模型(语义同 ModelSelectorProps 同名字段)。 */
  excludeSubscriptionDirect?: boolean;
  /** SSH 远程会话隐藏 Chat 桥接的 Codex 供应商模型(语义同 ModelSelectorProps 同名字段)。 */
  excludeChatBridgedCodex?: boolean;
  /** 选中后是否自动关闭。Popover 场景传入,内嵌场景不传。 */
  onDismiss?: () => void;
  /**
   * 当前来源解析口径。true = 实际路由口径(actualSourceIdForModel,不剔除停用拷贝)
   * —— 仅**已建会话**的选择器传(ChatInput sessionId 在时):运行中会话的图标/价格/
   * Fast/选中行豁免必须跟真实扣费路由。缺省 false = 准入口径
   * (effectiveSourceIdForModel):草稿 / worker / IM 默认 / hook 配置等**新路由
   * 选择**场景,高亮与元数据必须指向真正会被路由到的启用来源
   * (PR #744 review 第十轮)。
   */
  actualRoute?: boolean;
  /** 语义同 ModelSelectorProps.maxVisibleModelRows。 */
  maxVisibleModelRows?: number;

  currentProviderId?: string | null;
  /** 语义同 ModelSelectorProps.onProviderChange(含返回值口径)。 */
  onProviderChange?: (
    providerId: string | null,
    reconciledModelId?: string,
    reconciledEffort?: Effort,
    reconciledFast?: boolean,
  ) => void | boolean | Promise<void | boolean>;
  onNavigateToProviders?: () => void;
  /**
   * 可选「跟随会话」行(opt-in)。仅 scheduler 的 heartbeat(绑定会话)任务传入:
   * 在模型列表顶部加一行,选中 = model 留空(跟随绑定会话的模型 / 来源)。
   */
  followSession?: { active: boolean; label: string; onFollow: () => void | boolean | Promise<void | boolean> };
  /** 是否显示模型的 effort / Fast 编辑入口。 */
  configurationEnabled?: boolean;
  /** Restrict Fast to the Harnesses this entry can persist and dispatch; false disables it. */
  fastModeConfigurable?: boolean | readonly AgentKind[];
  /**
   * 统一模型选择器面板（UnifiedModelPanel）。默认关闭，所有入口用分引擎的旧面板；
   * 传 true 才启用（device-link 老被控端只有 capabilities 时仍强制旧面板）。
   */
  unifiedPanel?: boolean;
  /**
   * 统一面板的**会话内形态**(model-selector-unified §1.6,M6 面板侧)。仅在
   * `unifiedPanel` 为 true 时生效;新会话 / 草稿不传。
   *
   * 传入后默认展示全部，保留有损切换警示；选中跨引擎行时走 `onCrossEngineSelect`
   * (调用方在那里执行既有的 performAgentSwitch 事务)。
   *
   * 与 `agentSwitch` 的关系:两者**不要同时用**。旧的两步分段(先选引擎 tab、再选模型)
   * 被这套「同引擎默认 + 显式跨引擎入口 + 行浮层引擎胶囊」完整取代,统一面板下不渲染
   * 分段。切换的执行链路没变,仍是调用方的 performAgentSwitch。
   */
  sessionEngineFilter?: UnifiedModelPanelProps['sessionEngineFilter'];
  /**
   * 参与统一面板联合列表的引擎集合。缺省 = 三个引擎全参与。
   *
   * **刻意不按 `vendorKey` 收窄**:vendorKey 在这里是「当前正在用哪个引擎」,不是
   * 「只准看这个引擎」—— 拿它收窄会把跨引擎联合列表压回单引擎,统一面板也就没了。
   * 当前引擎的身份由 `liveAgentKind` / `sessionEngineFilter.currentAgent` 表达。
   *
   * 调用方该传什么:**运行时已注册**的引擎(maker:list-available-agents),不是模型目录
   * 里出现过的。Pi 二进制缺失时目录照样投影 Pi 模型,只看目录会让用户一路选到
   * `requireAgent` 的 not-registered —— 这条门禁原本挂在新会话工具条的 AgentSelect
   * (hiddenVendors)上,工具条撤了就得由这里接住。未加载完成时**不传**(fail-open,
   * 不隐藏任何引擎);当前引擎必须始终在列。
   */
  unifiedAgents?: readonly AgentKind[];
  /**
   * 统一面板里被选中的**收藏锚点** uid(规格 §1.5:选中的是那一条收藏副本,不是模型本体)。
   * 由调用方持有(草稿层),因为它与 (来源, 模型) 一样属于「当前选了什么」这份状态。
   * 传 null / 不传 = 当前选中的是模型行;锚点在收藏里查无此条时面板自动回落模型行。
   */
  selectedFavoriteUid?: string | null;
  /**
   * 会话内经统一面板选中一行后回传该行的**收藏锚点**(选普通模型行 = null)。
   *
   * 草稿的锚点由 `onUnifiedSelect` 的 `favoriteUid` 一并带走(那条链路整行直通),这个回调
   * 只服务**已建会话**:同引擎行走 `onProviderChange` 那条单引擎链路,锚点在那里会被丢掉,
   * 于是重开面板选中的是模型行而不是刚用的那条收藏,「删除选中收藏回落默认」在会话内也永远
   * 不可达。只在**真的应用了**这次选择时回调(同引擎直切是同步成功;跨引擎由调用方在切换
   * 事务返回非 false 后自行记录,不经本回调)。
   */
  onSessionFavoriteAnchorChange?: (
    anchor: {
      uid: string;
      wireModelId: string;
      engine: SelectableVendor;
      /** 选中时的显式来源。来源也是锚点身份的一部分:同 wire id 同引擎、仅来源不同的
       *  配置是两份配置,少了它,别的窗口把会话来源从 A 切到 B 后,面板仍在 A 的收藏上
       *  打勾(2026-08-17 review)。 */
      providerId: string;
    } | null,
  ) => void;
  /**
   * 统一面板的**选中直通**(M5 新会话接线)。传入后,联合列表里的每一次行选中都原样交给
   * 调用方 —— (来源, 模型, 深度, 该行生效引擎, Fast, 收藏锚点) 一次给全,不再走
   * `onProviderChange` / `onModelChange` 那条**单引擎**链路。
   *
   * 为什么必须直通:那条链路的下游按「当前正在用的引擎」查目录解析档位
   * (ChatInput.resolveModelEfforts 在显式来源下是 fail-closed 的),而统一面板的一行可能
   * 落在**另一个**引擎上 —— 会拿旧引擎的档位表去校验目标行,把面板已经解析好的档清成空。
   * 草稿换引擎无损(会话还没建),所以直接写下去,不经切换事务。
   *
   * 只有**草稿**传;已建会话用 `sessionEngineFilter`(跨引擎走 performAgentSwitch)。
   * 两者不要同时传:同时传时本 prop 生效,跨引擎行就不会再走切换事务了。
   */
  onUnifiedSelect?: (selection: {
    providerId: string;
    modelId: string;
    /** 该行生效档位;该 (模型, 引擎) 不可调档时为 undefined。 */
    effort?: Effort;
    engine: SelectableVendor;
    fast: boolean;
    favoriteUid: string | null;
    /** 配置浮层「恢复推荐」的应用动作；调用方应删除 override，不得重新记忆推荐值。 */
    resetToRecommended?: true;
  }) => void | boolean | Promise<void | boolean>;
  /** 语义同 ModelSelectorProps.reselectEmitsChange(点当前行照常回调)。 */
  reselectEmitsChange?: boolean;
  /**
   * field 形态:面板宽度绑定 trigger(DESIGN.md §4「Panel width must bind to the
   * trigger width」),主菜单列由固定 320 改为撑满外层 PopoverContent。
   */
  fluidWidth?: boolean;
  /** 语义同 ModelSelectorProps.agentSwitch(显式两步引擎切换)。 */
  agentSwitch?: {
    currentVendor: 'cc' | 'codex' | 'pi';
    /** 语义同 ModelSelectorProps.agentSwitch.confirmBrowseSwitch(带本次目标引擎)。 */
    confirmBrowseSwitch?: (targetVendor: 'cc' | 'codex' | 'pi') => Promise<boolean>;
    /**
     * 返回值(若有)= 切换事务**真的登记成功了没有**;本两步分段路径不消费它,
     * 声明成宽联合只是为了让同一个 `performAgentSwitch` 能同时喂给这里与统一面板的
     * `onCrossEngineSelect`(后者按真实结果决定要不要做清理动作)。
     */
    onSwitch: (
      targetAgentKind: 'claude-code' | 'codex' | 'pi',
      modelId: string,
      providerId: string | null,
    ) => void | boolean | Promise<void | boolean>;
  };
  /**
   * 是否显示打开选择器触发的供应商模型发现提示。调用方可延迟短任务的提示，但一旦传 true，
   * 对应的发现仍必须在途。
   *
   * 为什么需要它:发现不是本地读取 —— ChatGPT 订阅那条要起一个 codex app-server 再 RPC 列
   * 模型,秒级到十几秒。以前这个过程完全静默,列表在用户看完关掉之后才更新,于是「只能看到
   * 少数模型,进一次设置页再回来就全了」——用户以为是设置页刷新的功劳,其实是那几秒没等到。
   *
   * 刻意做成列表**下方追加一行**,不是 loading 态界面:已有清单照常可读可选(它多半是上次
   * 成功的结果),列表结构不动、不产生跳变,只是明说「还在找」。
   */
  discoveringModels?: boolean;
  /** 外层异步切换进行中时锁住已打开面板，避免重复提交互相覆盖。 */
  interactionDisabled?: boolean;
}

function vendorKeyToAgentKind(v?: 'cc' | 'codex' | 'pi'): AgentKind | null {
  if (v === 'cc') return 'claude-code';
  if (v === 'codex') return 'codex';
  if (v === 'pi') return 'pi';
  return null;
}

export type RemoteModelListStatus = 'idle' | 'loading' | 'ready' | 'error';

interface RemoteCapabilityLoadState {
  capabilities: unknown | null;
  loading?: boolean;
  error?: string | null;
}

interface RemoteProviderLoadState {
  loading?: boolean;
  error?: string | null;
  unsupported?: boolean;
}

/**
 * device-link 模型列表的权威状态：目标 agent 的 capabilities 与 provider 目录必须都结算。
 * 只有老被控端明确不支持 provider:list 时允许 capabilities-only flat fallback。
 */
export function resolveRemoteModelListStatus({
  deviceId,
  agentKind,
  cc,
  codex,
  pi,
  providers,
}: {
  deviceId?: string;
  agentKind: AgentKind | null;
  cc: RemoteCapabilityLoadState;
  codex: RemoteCapabilityLoadState;
  pi: RemoteCapabilityLoadState;
  providers: RemoteProviderLoadState;
}): RemoteModelListStatus {
  if (!deviceId) return 'idle';
  const required = agentKind
    ? [agentKind === 'claude-code' ? cc : agentKind === 'codex' ? codex : pi]
    : [cc, codex, pi];
  if (required.some((state) => !!state.error)) return 'error';
  if (providers.error && !providers.unsupported) return 'error';
  if (providers.loading || required.some((state) => state.loading || state.capabilities == null)) {
    return 'loading';
  }
  return 'ready';
}

export function ModelSelectorContent(props: ModelSelectorContentProps) {
  const gatewayPricing = useGatewayModelPricing();
  const referencePricing = useReferenceModelPricing();
  return (
    <ModelSelectorContentView
      {...props}
      gatewayPricing={gatewayPricing}
      referencePricing={referencePricing}
    />
  );
}

function ModelSelectorContentView({
  modelId,
  effort,
  onModelChange,
  onEffortChange,
  fastMode = false,
  onFastModeChange,
  modelMemory,
  vendorKey,
  deviceId,
  providersOverride,
  capabilitiesOverride,
  excludeSubscriptionDirect,
  excludeChatBridgedCodex,
  onDismiss,
  actualRoute = false,
  maxVisibleModelRows,
  currentProviderId,
  onProviderChange,
  onNavigateToProviders: onNavigateToProvidersProp,
  followSession,
  configurationEnabled = true,
  fastModeConfigurable = true,
  unifiedPanel: useUnifiedPanel = false,
  sessionEngineFilter,
  unifiedAgents: requestedUnifiedAgents,
  selectedFavoriteUid = null,
  onSessionFavoriteAnchorChange,
  onUnifiedSelect,
  reselectEmitsChange = false,
  fluidWidth = false,
  agentSwitch,
  discoveringModels = false,
  interactionDisabled = false,
  gatewayPricing,
  referencePricing,
}: ModelSelectorContentProps & {
  gatewayPricing: ModelPricingCatalog | null;
  referencePricing: ModelPricingCatalog | null;
}) {
  // 当前来源解析器:已建会话 = 实际路由口径(含停用拷贝),其余 = 准入口径。
  const resolveCurrentSourceId = actualRoute ? actualSourceIdForModel : effectiveSourceIdForModel;
  const { t, i18n } = useTranslation();
  const onNavigateToProviders = isAwbProductModeEnabled() ? undefined : onNavigateToProvidersProp;
  // 列表样式试用开关(本机偏好):footer 的切换按钮 + 面板行样式共用。
  const constrainedListMaxHeight = modelListMaxHeightForRows(maxVisibleModelRows);
  const [paneElement, setPaneElement] = useState<HTMLDivElement | null>(null);
  const [paneWidth, setPaneWidth] = useState<number | null>(null);
  const bindPaneElement = useCallback((node: HTMLDivElement | null) => {
    setPaneElement(node);
  }, []);
  useEffect(() => {
    if (!paneElement || typeof ResizeObserver === 'undefined') {
      setPaneWidth(null);
      return;
    }
    setPaneWidth(paneElement.getBoundingClientRect().width);
    const observer = new ResizeObserver((entries) => {
      const entry = entries.find((candidate) => candidate.target === paneElement) ?? entries[0];
      if (entry) setPaneWidth(entry.contentRect.width);
    });
    observer.observe(paneElement);
    return () => observer.disconnect();
  }, [paneElement]);
  // 非 fluid 选择器的契约宽度就是 320px。此前这里直接传 null，导致固定宽度的聊天
  // 选择器永远处于 full 密度，英文 Subscription 会把当前模型名挤成 GPT-...。
  // ResizeObserver 可用时仍以实际宽度为准；测试/首帧则用契约宽度避免标签闪现。
  const modelTagDensity = modelTagDensityForWidth(paneWidth ?? (fluidWidth ? null : 320));
  // session-agent-switch:两步式引擎切换的浏览态。browseVendor 初始 = 会话当前引擎;
  // 切到另一家 tab 只是「浏览目标引擎的模型」,选中模型行才真正触发切换事务。
  const [browseVendor, setBrowseVendor] = useState<'cc' | 'codex' | 'pi'>(
    agentSwitch?.currentVendor ?? vendorKey ?? 'cc',
  );
  const browseSwitchPendingRef = useRef(false);
  const handleBrowseVendorChange = async (next: 'cc' | 'codex' | 'pi') => {
    if (interactionDisabled || next === browseVendor || browseSwitchPendingRef.current) return;
    // 返回当前引擎（含已有意图时浏览原引擎准备撤销）不需要确认；只有从
    // currentVendor 进入另一 Agent 浏览态才调用上层风险确认。确认前绝不翻分段。
    if (agentSwitch && next !== agentSwitch.currentVendor && agentSwitch.confirmBrowseSwitch) {
      browseSwitchPendingRef.current = true;
      try {
        if (!(await agentSwitch.confirmBrowseSwitch(next))) return;
      } finally {
        browseSwitchPendingRef.current = false;
      }
    }
    setBrowseVendor(next);
  };
  // 会话引擎在外部变化(切换完成 / 换会话)时重置浏览态,跟随新的当前引擎。
  useEffect(() => {
    if (agentSwitch) setBrowseVendor(agentSwitch.currentVendor);
  }, [agentSwitch?.currentVendor]);
  const browsing = !!agentSwitch && browseVendor !== agentSwitch.currentVendor;
  const agentKind = agentSwitch
    ? vendorKeyToAgentKind(browseVendor)
    : vendorKeyToAgentKind(vendorKey);
  // A field that only persists a model must not offer another Harness.
  const unifiedAgents = requestedUnifiedAgents ??
    (vendorKey && agentKind && !onUnifiedSelect && !sessionEngineFilter ? [agentKind] : undefined);
  const browseTargetLabel =
    browseVendor === 'codex' ? 'Codex' : browseVendor === 'pi' ? 'Pi' : 'Claude Code';
  const enqueueAgentSwitch = (
    targetAgentKind: 'claude-code' | 'codex' | 'pi',
    targetModelId: string,
    targetProviderId: string | null,
  ) => {
    if (!agentSwitch) return;
    // 立即交给调用方同步登记目标 session 的 pending token。真正的顺序由
    // agentSwitchCoordinator 按 session 串行；组件级 Promise 队列会把不同 session
    // 错误地串在一起，并在回调尚未启动时留下可发送窗口。
    void agentSwitch.onSwitch(targetAgentKind, targetModelId, targetProviderId);
  };
  // 同时拉三个 agent —— vendorKey 不传时把三边模型一起展示。hooks 必须按固定顺序调用。
  const ccLocal = useAgentCapabilities('claude-code', deviceId);
  const codexLocal = useAgentCapabilities('codex', deviceId);
  const pi = useAgentCapabilities('pi', deviceId);
  // session-agent-switch 浏览态两个引擎都要能覆盖:按 key 分别落回本机 hook,不能像
  // 历史实现那样把 override 整体塞进 cc 桶(那样浏览 Codex 时读到的是本机空能力)。
  const cc = capabilitiesOverride?.['claude-code']
    ? { capabilities: capabilitiesOverride['claude-code'], loading: false, error: null }
    : ccLocal;
  const codex = capabilitiesOverride?.codex
    ? { capabilities: capabilitiesOverride.codex, loading: false, error: null }
    : codexLocal;
  // 本机折扣 GPT 仍按本机 API key gate；device-link 必须只看被控端 provider 状态。
  // 旧被控端不支持 provider:list 时按远端 capabilities 退化，不得误用控制端 key。
  const { hasSavedKey } = useApiKey();
  // 供应商来源:本机会话用本机 useProviders;device-link 远程会话用**被控端**供应商目录
  // (useDeviceProviders,隧道 maker:provider:list)。两 hook 都无条件调用(hooks 规则),按 deviceId 取。
  // providersOverride(AWB / 专用白名单) 优先于本机 / device-link;传了就是权威目录(空 = 还没有可选
  // 模型),不回落本机 catalog —— AWB 的模型只来自 Server。
  const localProviders = useProviders();
  const remoteProviders = useDeviceProviders(deviceId);
  const providers =
    providersOverride !== undefined
      ? providersOverride
      : deviceId
        ? remoteProviders.providers
        : localProviders.providers;
  const providersLoading =
    providersOverride !== undefined
      ? false
      : deviceId
        ? remoteProviders.loading
        : localProviders.loading;
  // Old device-link hosts expose capabilities only. Never substitute local routes.
  const unifiedPanel = useUnifiedPanel && !(deviceId && remoteProviders.unsupported);
  const remoteModelListStatus = resolveRemoteModelListStatus({
    deviceId,
    agentKind,
    cc,
    codex,
    pi,
    providers: remoteProviders,
  });
  const retryRemoteModels = useCallback(() => {
    if (!deviceId) return;
    evictDeviceCapabilities(deviceId);
    evictDeviceProviders(deviceId);
    void Promise.allSettled([
      prefetchDeviceCapabilities(deviceId),
      prefetchDeviceProviders(deviceId),
    ]);
  }, [deviceId]);

  const visibilityVersion = useModelVisibilityVersion();
  const [query, setQuery] = useState('');
  // 模型行随本机预设和被控端镜像刷新。
  useProviderModelMemoryVersion();
  useDeviceLinkModelMirrorVersion();

  const listRef = useRef<HTMLDivElement | null>(null);
  const legacyListHighlightRef = useMenuPanel(listRef, {
    lockWidth: false,
    options: { current: currentFocusedRow },
  });
  const previousSelectionRef = useRef<{ modelId: string; sourceId: string | null } | null>(null);

  // ── 统一面板的联合列表入参 —— **组件作用域单点定义** ────────────────────────
  // 种子收藏 effect 与面板渲染必须用同一份口径:effect 里裸调 unifiedModelEntries
  // (不带可见性 / 排除 / agents / scope)会枚举出面板里根本不显示的行,于是投出一条
  // 永远看不见的收藏 —— 而 `seeded` 是一次性标记(投完不复种),用户就此永远等不到
  // 那条官方推荐。谓词走 useCallback / useMemo 保持引用稳定,免得 effect 每次 render 重跑。
  const unifiedIsVisible = useCallback(
    (
      providerId: string,
      model: { id: string; defaultEnabled?: boolean },
      agent: AgentKind,
    ): boolean =>
      providersOverride ? true : deviceId
        ? isDeviceModelVisible(remoteProviders.modelVisibilityOverrides, agent, providerId, model)
        : isModelEnabled(agent, providerId, model),
    // biome-ignore lint/correctness/useExhaustiveDependencies: visibilityVersion 是本机可见性偏好的外部刷新信号(值本身不进判定)。
    [providersOverride, deviceId, remoteProviders.modelVisibilityOverrides, visibilityVersion],
  );
  const unifiedExcludeProvider = useMemo(
    () =>
      excludeChatBridgedCodex
        ? (provider: ProviderView, agent: AgentKind): boolean =>
            agent === 'codex' && isChatBridgedCodexProvider(provider)
        : undefined,
    [excludeChatBridgedCodex],
  );
  const unifiedExcludeModel = useMemo(
    () =>
      excludeSubscriptionDirect
        ? (model: { id: string }): boolean => isSubscriptionDirectModel(model.id)
        : undefined,
    [excludeSubscriptionDirect],
  );
  const unifiedScope: 'draft' | 'session' = actualRoute ? 'session' : 'draft';
  const unifiedAgentsKey = unifiedAgents ? unifiedAgents.join(',') : 'all';

  // 官方默认推荐 → 一次性**种子收藏**(Chris 2026-08-16 裁决,替代列表里的「默认」
  // 小节):服务端目录用 `newSessionDefault` 标记推荐模型(gateway 下发),首个命中
  // 项以收藏形态投放。只投一次、取消不复种、已有收藏的用户不打扰 —— 这三条都由
  // seedDefaultFavorite 内部保证,这里重复跑只是 no-op。device-link 远程视图不投:
  // 标记来自被控端目录,控制端的本机收藏不该被它污染。
  useEffect(() => {
    if (!unifiedPanel || deviceId || providersOverride) return;
    const entries = unifiedModelEntries({
      providers,
      ...(unifiedAgents ? { agents: unifiedAgents } : {}),
      isVisible: unifiedIsVisible,
      ...(unifiedExcludeProvider ? { excludeProvider: unifiedExcludeProvider } : {}),
      ...(unifiedExcludeModel ? { excludeModel: unifiedExcludeModel } : {}),
      scope: unifiedScope,
    });
    for (const entry of entries) {
      const provider = providers.find((item) => item.id === entry.providerId);
      if (!provider) continue;
      const markedAgents = entry.candidates.filter((agent) => {
        const wireId = entry.capabilities[agent]?.wireModelId ?? entry.modelId;
        const marked = getModel(provider, wireId, agent)?.newSessionDefault;
        return Array.isArray(marked) && marked.includes(agent as 'claude-code' | 'codex');
      });
      if (markedAgents.length === 0) continue;
      // 引擎按**该行的推荐引擎**优先取:同一行在 cc / codex 下都带标记时,无脑取候选序
      // 第一个会把用户钉在与官方推荐不符的引擎上(种子收藏是配置副本,引擎写死在里面)。
      const markedAgent = markedAgents.includes(entry.recommended)
        ? entry.recommended
        : markedAgents[0]!;
      // seedDefaultFavorite 只认 cc/codex（本仓统一选择器不接 Pi）；markedAgents 的过滤条件
      // 已把它限定在 'claude-code' | 'codex' 里，这里不再留 Pi 分支。
      seedDefaultFavorite({
        providerId: entry.providerId,
        modelId: entry.modelId,
        agent: markedAgent === 'claude-code' ? 'cc' : 'codex',
      });
      break;
    }
    // 一行都没命中 → **什么都不做**(不落 seeded):目录还没到 / 这一版没下发推荐时落
    // 标记,等于把这一版的官方推荐永久作废。
    // biome-ignore lint/correctness/useExhaustiveDependencies: unifiedAgents 以 unifiedAgentsKey 表达身份(数组每次 render 都是新引用)。
  }, [
    providers,
    providersOverride,
    unifiedPanel,
    deviceId,
    unifiedIsVisible,
    unifiedExcludeProvider,
    unifiedExcludeModel,
    unifiedScope,
    unifiedAgentsKey,
  ]);

  // 模型清单来源:本机会话从 live providers 派生(builtin + 自定义合集);device-link 远程会话
  // 必须列**被控端**模型(cc/codex.capabilities.availableModels,deviceId 作用域),不读控制端本地
  // catalog —— 见 selectVisibleModels 的「以被控端为准」契约。merged 入口(无 vendorKey)cc+codex 去重。
  // providersOverride(AWB) 时强制走 provider 派生，避免空 device caps 盖住 Server 模型。
  const visibleModels = useMemo(
    () =>
      selectVisibleModels({
        agentKind,
        deviceId: providersOverride !== undefined ? undefined : deviceId,
        providers,
        deviceCcModels: cc.capabilities?.availableModels ?? [],
        deviceCodexModels: codex.capabilities?.availableModels ?? [],
        devicePiModels: pi.capabilities?.availableModels ?? [],
        excludeSubscriptionDirect,
        excludeChatBridgedCodex,
      }),
    [
      agentKind,
      deviceId,
      providersOverride,
      providers,
      cc.capabilities,
      codex.capabilities,
      pi.capabilities,
      excludeSubscriptionDirect,
      excludeChatBridgedCodex,
    ],
  );

  const currentModel = visibleModels.find((m) => m.id === modelId);

  // 显式 vendor / 浏览分段已给出 agentKind 时直接采用；浏览目标引擎期间 modelId 仍是
  // 旧引擎当前模型，通常不在目标 catalog，不能先因 currentModel 缺失判 null（否则目标
  // 引擎的 connected sources / sections / per-(引擎,来源,模型) 记忆链会全部退化）。
  // 只有 merged picker 没有显式 agentKind 时，才按 currentModel 判归属。
  const currentAgentKind: AgentKind | null = useMemo(() => {
    if (agentKind) return agentKind;
    if (!currentModel) return null;
    return resolveVisibleModelAgentKind({
      modelId: currentModel.id,
      agentKind,
      ccModels: cc.capabilities?.availableModels ?? [],
      codexModels: codex.capabilities?.availableModels ?? [],
      piModels: pi.capabilities?.availableModels ?? [],
      providers,
    });
  }, [agentKind, cc.capabilities, codex.capabilities, pi.capabilities, currentModel, providers]);

  const effortMeta = useMemo(() => {
    const levels =
      currentAgentKind === 'claude-code'
        ? (cc.capabilities?.effortLevels ?? [])
        : currentAgentKind === 'codex'
          ? (codex.capabilities?.effortLevels ?? [])
          : currentAgentKind === 'pi'
            ? (pi.capabilities?.effortLevels ?? [])
            : [];
    return new Map(levels.map((e) => [e.id, e.displayName]));
  }, [currentAgentKind, cc.capabilities, codex.capabilities, pi.capabilities]);
  // 档名多语言:i18n 词表(effortLevels.*) → 模型级 effortDisplayNames →
  // capabilities displayName(未知档兜底) → 原 id。
  const effortLabelFor = (m: RowModel, e: Effort) => modelEffortLabel(t, m, e, effortMeta.get(e));

  // 当前 agent 是否支持 Fast Mode(agent 级能力,叠加 per-model supportsFastMode 才显示开关)。
  const hasFastModeCap = useMemo(() => {
    if (currentAgentKind === 'claude-code') return !!cc.capabilities?.hasFastMode;
    if (currentAgentKind === 'codex') return !!codex.capabilities?.hasFastMode;
    if (currentAgentKind === 'pi') return !!pi.capabilities?.hasFastMode;
    return false;
  }, [currentAgentKind, cc.capabilities, codex.capabilities, pi.capabilities]);
  // ── 来源(供应商)栏 ──────────────────────────────────────────────────────
  // 本机 + device-link 远程会话都支持来源分段:providers 已按 deviceId 切到被控端目录,
  // 远程切来源经隧道 set-model(providerId)生效(见 ChatInput.handleProviderChange 的远程分支)。
  // 浏览目标引擎态**必须**保留分段:分段走 connectedProvidersForAgent(只列已连接
  // 来源的模型),与正常模式同口径——flat 列表不过滤连接态,会把未连接来源的模型
  // 列出来,切过去后来源解析不到(trigger 无 icon、发送必失败)。行点击语义由
  // handleRowSelect 的 browsing 分支先行接管(连来源一起交给切换事务)。
  const sourcesEnabled = !!onProviderChange;
  const connected = useMemo(() => {
    if (!sourcesEnabled || !currentAgentKind) return [];
    const candidates = connectedProvidersForAgent(providers, currentAgentKind);
    return filterChatBridgedCodexProviders(
      candidates,
      currentAgentKind,
      excludeChatBridgedCodex === true,
    );
  }, [sourcesEnabled, providers, currentAgentKind, excludeChatBridgedCodex]);
  // 生效来源必须按当前模型收窄。只按 agent 从 connected 里兜底，会在 XD key 缺失但
  // OpenAI 已连接时拼出「OpenAI 图标 + Opus」这种不存在的路由。
  // 用「实际路由口径」(actualSourceIdForModel,不剔除停用拷贝):这里描述的是**当前
  // 会话正在用的来源**——运行中的会话不因停用打断,实际请求仍走原来源;若按准入过滤
  // 后解析,图标/价格/Fast/选中行豁免会显示成替代来源,与真实扣费路由不符
  // (PR #744 review 第五轮)。新路由选择(行点击/浏览)另走 connected 分段,不受影响。
  const activeSourceId = useMemo(
    () =>
      currentAgentKind
        ? resolveCurrentSourceId(providers, currentProviderId, modelId, currentAgentKind)
        : null,
    [providers, currentProviderId, modelId, currentAgentKind, resolveCurrentSourceId],
  );
  const currentModelProvider = useMemo(
    () =>
      activeSourceId
        ? findProviderForAgent(providers, activeSourceId, currentAgentKind)
        : undefined,
    [activeSourceId, providers, currentAgentKind],
  );
  const currentCatalogModel =
    currentModelProvider && currentAgentKind
      ? getModel(currentModelProvider, modelId, currentAgentKind)
      : undefined;
  const isCurrentModelHidden =
    !browsing &&
    !!currentAgentKind &&
    !!currentModelProvider &&
    (deviceId
      ? !isDeviceModelVisible(
          remoteProviders.modelVisibilityOverrides,
          currentAgentKind,
          currentModelProvider.id,
          { id: modelId, defaultEnabled: currentCatalogModel?.defaultEnabled },
        )
      : !isModelEnabled(currentAgentKind, currentModelProvider.id, {
          id: modelId,
          defaultEnabled: currentCatalogModel?.defaultEnabled,
        }));

  // Fast 可用性由引擎与当前模型来源的能力共同决定。
  // Fast 能力是 per-(provider, agent) 的(见 CatalogModel)：按该行供应商现查它自己的模型条目,
  // 同一 model id 在不同供应商下可不同(如某网关剥掉 fast 字段 ⇒ 那家配 false)。providerId 为 null
  // (flat / device-link 退化)回退 activeSourceId;取不到供应商 / 该来源不提供此模型 ⇒ false。
  // cc / codex 同一套门控,仅各供应商的配置数据不同。查找用全量 providers:activeSourceId
  // 可能指向 suspended 来源(实际路由口径),connected 里查不到会误判 Fast 不可用。
  const fastEditable = (providerId: string | null, id: string): boolean => {
    if (!onFastModeChange || !hasFastModeCap || !currentAgentKind) return false;
    const sourceId = providerId ?? activeSourceId;
    if (!sourceId) return false;
    const provider = findProviderForAgent(providers, sourceId, currentAgentKind);
    return modelSupportsFastMode(provider, id, currentAgentKind);
  };

  // ── 模型单价 ─────────────────────────────────────────────────────────────
  // XD 实际报价与非 XD Catalog 参考价是两份独立快照。这里只按行来源选择快照，
  // 相同 modelId 不跨 Provider 复用或兜底。
  // agentOverride:统一面板的行各自有自己的生效引擎(不共用面板级 currentAgentKind),
  // 报价必须按**该行的引擎**查(同一 id 跨引擎可以是两条不同的路由 / 两份不同的价)。
  const pricePresentationOf = (
    providerId: string | null,
    id: string,
    agentOverride?: AgentKind,
  ) => {
    // device-link 只同步被控端 provider 目录，不同步价格快照；不能把控制端价格与
    // 被控端 CatalogModel.cost 拼成一个展示结果。在协议补齐前远程选择器不展示价格。
    if (deviceId) return null;
    const priceAgentKind = agentOverride ?? currentAgentKind;
    const effectiveProviderId =
      providerId ??
      (priceAgentKind
        ? resolveCurrentSourceId(providers, currentProviderId, id, priceAgentKind)
        : null);
    const pricing = effectiveProviderId === 'xd' ? gatewayPricing : referencePricing;
    const quote = getModelPriceQuote(
      pricing,
      effectiveProviderId,
      id,
      priceAgentKind ?? undefined,
    );
    if (effectiveProviderId === 'xd' && (!quote || quote.source === 'gateway')) {
      if (!quote && gatewayPricing == null) return null;
      const effectiveProvider = providers.find((provider) => provider.id === effectiveProviderId);
      const effectiveCost =
        effectiveProvider && priceAgentKind
          ? getModel(effectiveProvider, id, priceAgentKind)?.cost
          : undefined;
      return modelPricePresentation(quote ?? null, effectiveCost);
    }
    if (!quote) return null;
    const displayQuote = quote.approximate ? { ...quote, approximate: false } : quote;
    return modelPricePresentation(displayQuote, undefined);
  };
  // SSH 远程会话里订阅直连模型(chatgpt/ / xai/)不可路由:远端 cc 不经本地
  // compat-proxy 的 responses-bridge,选了必失败。保留在列表但置灰 + 原因提示,
  // 避免静默消失让用户误以为订阅掉了。device-link 远程(deviceId 非空)不受此限。
  const subscriptionDirectDisabledReason = (id: string): string | null => {
    if (!excludeSubscriptionDirect || !isSubscriptionDirectModel(id)) return null;
    return id.startsWith(CHATGPT_MODEL_PREFIX)
      ? t('newChat.modelSelector.subscriptionDirectDisabled.chatgpt')
      : id.startsWith(XAI_MODEL_PREFIX)
        ? t('newChat.modelSelector.subscriptionDirectDisabled.xai')
        : t('newChat.modelSelector.subscriptionDirectDisabled.generic');
  };
  const modelDisabledOf = (provider: ProviderView | null, id: string): boolean => {
    if (!deviceId) {
      if (subscriptionDirectDisabledReason(id)) return true;
      // codex/ 的本机 key gate 只属于 XD 网关折扣路由。自定义(user)供应商目录里的
      // 同前缀模型由该供应商自身配置路由(codex-proxy-host 按会话显式供应商解析,
      // 不按前缀落网关),不依赖 Cindy 登录/网关 key(#1568)。flat 列表(provider
      // 为 null,无供应商概念)与内置来源保持原前缀判定。
      if (provider?.source === 'user') return false;
      return id.startsWith('codex/') && !hasSavedKey;
    }
    if (remoteModelListStatus !== 'ready') return true;
    if (remoteProviders.error) return remoteProviders.unsupported ? false : true;
    const rowAgentKind = resolveVisibleModelAgentKind({
      modelId: id,
      agentKind,
      ccModels: cc.capabilities?.availableModels ?? [],
      codexModels: codex.capabilities?.availableModels ?? [],
      piModels: pi.capabilities?.availableModels ?? [],
      providers,
    });
    if (!rowAgentKind) return true;
    // 逐模型停用与供应商级 suspended 同为准入硬门:被控端某来源整体启用但该模型被
    // 点名停用(CatalogModel.disabled,由被控端把 override 烘进 provider 视图)时,
    // 该拷贝不算可路由 —— 只数「来源连接且启用 + 模型条目未停用」的拷贝,否则远程
    // flat picker(如 CreateWorkerPopover)选中后到 Main 准入才失败
    // (PR #744 review 第二十二轮)。
    return !providers.some(
      (provider) =>
        provider.connected &&
        !provider.suspended &&
        provider.agents.includes(rowAgentKind) &&
        providerOffersModel(provider, id, rowAgentKind) &&
        getModel(provider, id, rowAgentKind)?.disabled !== true,
    );
  };

  // ── 供应商分段 / flat 列表 ────────────────────────────────────────────────
  // sections 非空 = 按供应商分段(每行 = (供应商, 模型));null = flat(无供应商概念)。
  // 当前会话的实际来源(activeSourceId)被供应商级停用时,connected(经
  // connectedProvidersForAgent,剔除 suspended)不含它 —— 选中行会整个消失,
  // keepSelected 豁免无从生效。把这个仍然连接着的 suspended 来源补进分段输入,
  // 但只保留选中行(isVisible 收口):它的其它模型不可作为新路由选择
  // (PR #744 review 第七轮)。
  const sectionProviders = useMemo(() => {
    if (!currentAgentKind || !activeSourceId) return connected;
    if (connected.some((p) => p.id === activeSourceId)) return connected;
    const actual = findProviderForAgent(providers, activeSourceId, currentAgentKind);
    // 只补「已连接但 suspended」的当前来源;未连接来源仍走既有空态/断链路径。
    if (!actual?.connected || !actual.agents.includes(currentAgentKind)) return connected;
    return [...connected, actual];
  }, [connected, providers, activeSourceId, currentAgentKind]);
  // Provider order is a display preference. Apply it only to local picker sections so source
  // resolution and first-wins catalog derivation keep their canonical catalog order.
  const orderedSectionProviders = useMemo(
    () =>
      deviceId
        ? sectionProviders
        : applyProviderOrder(sectionProviders, localProviders.providerOrder),
    [deviceId, localProviders.providerOrder, sectionProviders],
  );
  const suspendedActiveSourceId = sectionProviders === connected ? null : activeSourceId;
  // biome-ignore lint/correctness/useExhaustiveDependencies: visibilityVersion 是外部可见性偏好的刷新信号,需要强制重算分段列表。
  const sections = useMemo(() => {
    if (!sourcesEnabled || !currentAgentKind) return null;
    // 0 个可连来源 → 返回 null 退化到 flat 列表(而非空 sections 触发「无结果」)。覆盖:
    //  · device-link 老被控端不认 maker:provider:list(invoke reject)→ device providers 为空 → flat 兜底;
    //  · providers 拉取中的瞬态窗口;· 本机 0 来源已由上方 emptyState 引导卡先行接管。
    if (sectionProviders.length === 0) return null;
    // 被停用的当前来源只保留选中行(keepSelected 豁免语义)。
    const restrictSuspended = (pid: string, mid: string): boolean =>
      !(suspendedActiveSourceId && pid === suspendedActiveSourceId && mid !== modelId);
    return buildProviderSections({
      providers: orderedSectionProviders,
      agent: currentAgentKind,
      selectedModelId: modelId,
      selectedProviderId: activeSourceId,
      // device-link 远程会话使用被控端随 provider:list 返回的 override 快照，绝不套
      // 控制端本机 modelVisibilityPrefs。旧被控端不回传快照时 fail-open，保持兼容。
      isVisible: deviceId
        ? (pid, mid) => {
            if (!restrictSuspended(pid, mid)) return false;
            const p = sectionProviders.find((x) => x.id === pid);
            const cat = p ? getModel(p, mid, currentAgentKind) : undefined;
            return isDeviceModelVisible(
              remoteProviders.modelVisibilityOverrides,
              currentAgentKind,
              pid,
              { id: mid, defaultEnabled: cat?.defaultEnabled },
            );
          }
        : (pid, mid) => {
            if (!restrictSuspended(pid, mid)) return false;
            const p = sectionProviders.find((x) => x.id === pid);
            const cat = p ? getModel(p, mid, currentAgentKind) : undefined;
            return isModelEnabled(currentAgentKind, pid, {
              id: mid,
              defaultEnabled: cat?.defaultEnabled,
            });
          },
      query,
    });
    // visibilityVersion 仅作刷新触发器(设置页改显示开关后强制重算);deviceId 切换需重算分段。
  }, [
    sourcesEnabled,
    sectionProviders,
    orderedSectionProviders,
    suspendedActiveSourceId,
    currentAgentKind,
    modelId,
    activeSourceId,
    query,
    visibilityVersion,
    deviceId,
    remoteProviders.modelVisibilityOverrides,
  ]);

  const flatModels = useMemo(() => {
    if (sections) return null;
    const q = query.trim().toLowerCase();
    // 浏览目标引擎态的 flat 兜底(目标引擎 0 已连接来源时 sections 为 null)同样
    // 只列已连接来源提供的模型,与分段口径一致——未连接来源的模型切过去后来源
    // 解析不到(trigger 无 icon)、发送必失败。非浏览态保持历史行为不变。
    const base =
      browsing && agentKind
        ? visibleModels.filter((m) => sourcesForModel(providers, m.id, agentKind).length > 0)
        : visibleModels;
    // 本地 flat 入口（子代理模型、Worker 等）没有 provider sections 帮忙过滤，必须显式复用
    // 会话选择器 / IM `/model` 的同一套「已连接来源 × 用户可见模型」规则。否则设置页里
    // 已忽略或仅由断开来源提供的目录项仍会被列出来，选中后没有可用路由。
    // device-link 使用被控端 override；旧被控端没有快照时保持历史 fail-open。
    const selectableIds = deviceId
      ? remoteProviders.modelVisibilityOverrides === undefined
        ? null
        : new Set(
            (agentKind ? [agentKind] : (['claude-code', 'codex', 'pi'] as const)).flatMap((agent) =>
              visibleModelUnion(providers, agent, (providerId, model) =>
                isDeviceModelVisible(
                  remoteProviders.modelVisibilityOverrides,
                  agent,
                  providerId,
                  model,
                ),
              ).map((model) => model.id),
            ),
          )
      : new Set(
          (agentKind ? [agentKind] : (['claude-code', 'codex', 'pi'] as const)).flatMap((agent) =>
            visibleModelUnion(providers, agent, (providerId, model) =>
              isModelEnabled(agent, providerId, model),
            ).map((model) => model.id),
          ),
        );
    // flat 清单没有 buildProviderSections 的 keepSelected。这里只豁免当前且确实已隐藏的
    // 模型，避免它从已有会话的选择器消失；其它隐藏模型仍按正常可见性过滤。
    const selectable = selectableIds
      ? base.filter(
          (model) => selectableIds.has(model.id) || (isCurrentModelHidden && model.id === modelId),
        )
      : base;
    if (!q) return selectable;
    return selectable.filter(
      (m) => m.displayName.toLowerCase().includes(q) || m.id.toLowerCase().includes(q),
    );
  }, [
    sections,
    visibleModels,
    query,
    browsing,
    agentKind,
    providers,
    deviceId,
    isCurrentModelHidden,
    modelId,
    visibilityVersion,
    remoteProviders.modelVisibilityOverrides,
  ]);

  // 选中判定:flat 模式只比模型 id;分段模式还要比供应商(同模型多供应商下只高亮当前来源那行)。
  // 浏览目标引擎态恒 false:当前会话模型属于旧引擎,目标列表里同 id 行(如 gpt-5.5
  // 两家都提供)高亮会误导成「已选中」。
  const isSelectedRow = (providerId: string | null, id: string): boolean =>
    !browsing && id === modelId && (providerId === null || providerId === activeSourceId);

  // 行内 Fast 闪电:选中行 → 调用方 fastMode(会话 = live;首页草稿 = 全局预设派生);其余行 → (agent,model) 全局预设(本机 =
  // providerModelMemory / 远程 = 被控端镜像),并由 fastEditable 按当前来源 capability 过滤。
  const fastOnOf = (providerId: string | null, m: RowModel): boolean => {
    if (!fastEditable(providerId, m.id)) return false;
    if (isSelectedRow(providerId, m.id)) return fastMode;
    if (!currentAgentKind || !providerId) return false;
    return modelMemory?.getFast(currentAgentKind, providerId, m.id) ?? false;
  };

  // 某 (供应商, 模型) 行当前要展示的 effort(选中 → 调用方值;否则全局模型预设 → 模型默认)。
  // 预设若不被该来源支持,在这里按行 capabilities 回落;无 effort 档返回 null。
  const rowEffortOf = (providerId: string | null, m: RowModel): Effort | null => {
    if (!m.efforts || m.efforts.length === 0) return null;
    if (isSelectedRow(providerId, m.id)) {
      return m.efforts.includes(effort) ? effort : (m.defaultEffort ?? m.efforts[0]);
    }
    const pe =
      currentAgentKind && providerId
        ? modelMemory?.getEffort(currentAgentKind, providerId, m.id)
        : undefined;
    const cand = pe ?? m.defaultEffort ?? undefined;
    return cand && m.efforts.includes(cand) ? cand : (m.defaultEffort ?? m.efforts[0] ?? null);
  };

  // 列表变化时只在选中行跑出可视区域时做最小滚动。
  // 选中模型 / 来源本身变化触发的分组重算不做任何对齐,否则用户刚点击一行后列表会
  // 突然跳位;真正的过滤、加载或排序变化仍保留“确保选中项可见”的能力。
  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const raf = requestAnimationFrame(() => {
      const previousSelection = previousSelectionRef.current;
      const selectionChanged =
        previousSelection !== null &&
        (previousSelection.modelId !== modelId || previousSelection.sourceId !== activeSourceId);
      previousSelectionRef.current = { modelId, sourceId: activeSourceId };
      if (selectionChanged) {
        flashScrollbar(el);
        return;
      }
      const sel = el.querySelector<HTMLElement>('[data-model-selected="true"]');
      if (sel) {
        const listRect = el.getBoundingClientRect();
        const selectedRect = sel.getBoundingClientRect();
        const delta =
          selectedRect.top < listRect.top
            ? selectedRect.top - listRect.top
            : selectedRect.bottom > listRect.bottom
              ? selectedRect.bottom - listRect.bottom
              : 0;
        const next = Math.max(0, el.scrollTop + delta);
        if (Math.abs(delta) > 1 && next !== el.scrollTop) {
          el.scrollTop = next;
        }
      }
      flashScrollbar(el);
    });
    return () => cancelAnimationFrame(raf);
  }, [sections, flatModels, modelId, activeSourceId]);

  // ── 行选择 ───────────────────────────────────────────────────────────────
  /**
   * 返回值 = **这次选择真的应用了没有**,原样透传自 `onProviderChange`
   * (`false` / 抛错 = 没应用;返回 void 视为应用了 —— 与 `onCrossEngineSelect` 同一条约定)。
   * 统一面板的会话路径靠它决定要不要记收藏锚点(2026-08-17 review 第五轮 M4);
   * 其余调用点照旧无视返回值,行为一个字没变。
   */
  const handleRowSelect = (
    providerId: string | null,
    id: string,
  ): void | boolean | Promise<void | boolean> => {
    if (interactionDisabled) return false;
    // 浏览目标引擎态:选中模型 = 确认切换引擎(两步式的第二步),走切换事务。
    // providerId 一起带上:切换后 sessions.provider_id 直接落用户选的来源,
    // trigger 来源 icon / 路由立即正确(null = flat 退化行,交给默认路由)。
    if (browsing && agentSwitch) {
      enqueueAgentSwitch(
        browseVendor === 'codex' ? 'codex' : browseVendor === 'pi' ? 'pi' : 'claude-code',
        id,
        providerId,
      );
      onDismiss?.();
      return;
    }
    const selectedModel = sections
      ? sections
          .find((section) => section.provider.id === providerId)
          ?.models.find((m) => m.id === id)
      : flatModels?.find((m) => m.id === id);
    // Provider rows own their effort metadata.  Return the value rendered on the
    // clicked row so every caller (chat, scheduler, settings, worker) applies the
    // same provider/model/effort tuple instead of re-deriving it locally.
    const reconciledEffort = selectedModel ? (rowEffortOf(providerId, selectedModel) ?? '') : undefined;
    if (isSelectedRow(providerId, id) && !reselectEmitsChange) {
      onDismiss?.();
      return;
    }
    if (sections && providerId) {
      // 原子切 provider+model+effort; effort 由目标来源行的 catalog/记忆统一解析。
      const applied = onProviderChange?.(providerId, id, reconciledEffort);
      onDismiss?.();
      return applied;
    }
    const applied = onModelChange(id);
    onDismiss?.();
    return applied;
  };

  /**
   * 归一「这次实时写入真的落下去了没有」:只有明确的 `false` 与抛错算失败,返回 void 的
   * 调用方视为落了 —— 与统一面板 `useUnifiedRowActions.runLive` 逐字同一条约定。
   */
  const runLiveWrite = async (
    call: () => void | boolean | Promise<void | boolean>,
  ): Promise<boolean> => {
    try {
      return (await call()) !== false;
    } catch {
      return false;
    }
  };

  /**
   * 把一份行配置的**深度 + Fast**应用到正在跑的这一份上(来源 / 模型 / 引擎都没变,差的只有
   * 这两格)。
   *
   * 两笔要么都落、要么回滚:第二笔失败时用同一条实时通道把第一笔写回原值,绝不留下
   * 「新深度 + 旧 Fast」这个用户从没选过的组合(口径与 useUnifiedRowActions.applyDefaultsLive
   * 一致,2026-08-17 review 第五轮 M1)。回滚本身也失败时两侧都脏,但**锚点不记、面板不收**,
   * 用户重试整段即可。与当前值相同的那一格不写(省掉一次可能失败的往返)。
   */
  const applyLiveRowConfig = async (
    targetEffort: Effort | undefined,
    targetFast: boolean,
  ): Promise<boolean> => {
    const previousEffort = effort;
    let effortWritten = false;
    if (targetEffort && targetEffort !== previousEffort) {
      if (!(await runLiveWrite(() => onEffortChange(targetEffort)))) return false;
      effortWritten = true;
    }
    if (onFastModeChange && targetFast !== (fastMode ?? false)) {
      const fastChange = onFastModeChange;
      if (!(await runLiveWrite(() => fastChange(targetFast)))) {
        if (effortWritten) await runLiveWrite(() => onEffortChange(previousEffort));
        return false;
      }
    }
    return true;
  };

  /**
   * 统一面板在**已建会话**里选中一行(跨引擎行在 selectRow 里就改道 `onCrossEngineSelect`,
   * 到不了这里)。两件事必须收在这一条上:
   *
   *   · **同来源 + 同模型 + 同引擎、只有深度 / Fast 不同的收藏**(2026-08-17 review 第五轮 M3):
   *     按 (来源, 模型) 判重的 handleRowSelect 会把它当成「点了当前行」直接收起 —— 界面勾上
   *     这条收藏,任务却还在旧配置上跑。这类行改为把副本的深度 / Fast 当一次实时应用,
   *     两笔都落才算选中(失败不记锚点、不收面板,与跨引擎被取消同一条待遇)。
   *   · **锚点只在选择真的应用之后才记**(M4):handleRowSelect → onProviderChange →
   *     performProviderChange 的取消(上下文容量确认)/ 远程写穿失败 / settingsLocked 出口都
   *     返回 false,此前那个结果被丢掉,于是会话还在旧配置上跑、面板已经勾了新收藏。
   *     `await` 之后再记同时保住既有顺序(G4:单引擎链路内部会按新的 (来源, 模型) 收敛调用方
   *     状态,先记锚点会被它顺手清掉)。
   */
  const applyUnifiedSessionSelect = async (args: {
    providerId: string;
    /** 该行生效引擎的 **wire model id**(选择链路唯一可发送的 id)。 */
    wireModelId: string;
    effort: Effort | undefined;
    config: UnifiedSelectedRow;
    dismiss?: boolean;
  }): Promise<boolean> => {
    const anchor = args.config.favoriteUid
      ? {
          uid: args.config.favoriteUid,
          wireModelId: args.wireModelId,
          engine: args.config.engine,
          providerId: args.providerId,
        }
      : null;
    // 「正在跑的是哪个引擎」以会话形态给的那一个为准(已确认的会话引擎);没有会话形态的
    // 入口回落 currentAgentKind —— 与列表行三元组同一个口径,不另推一份。
    const liveAgentKind = sessionEngineFilter?.currentAgent ?? currentAgentKind;
    if (
      anchor &&
      !reselectEmitsChange &&
      isSelectedRow(args.providerId, args.wireModelId) &&
      liveAgentKind !== null &&
      vendorKeyToAgentKind(args.config.engine) === liveAgentKind
    ) {
      if (!(await applyLiveRowConfig(args.effort, args.config.fast))) return false;
      onSessionFavoriteAnchorChange?.(anchor);
      if (args.dismiss !== false) {
        onDismiss?.();
      }
      return true;
    }
    const applied = await runLiveWrite(async () => {
      if (onProviderChange) {
        return onProviderChange(args.providerId, args.wireModelId, args.effort ?? '', args.config.fast);
      }
      if ((await onModelChange(args.wireModelId)) === false) return false;
      return applyLiveRowConfig(args.effort, args.config.fast);
    });
    if (!applied) return false;
    onSessionFavoriteAnchorChange?.(anchor);
    if (args.dismiss !== false) {
      onDismiss?.();
    }
    return true;
  };
  // ── 单个模型行 ───────────────────────────────────────────────────────────
  // provider 非空(分段模式)→ 名字前缀该来源的 mark;null(flat / device-link)→ 无前缀。
  const renderModelItem = (provider: ProviderView | null, model: RowModel) => {
    const providerId = provider?.id ?? null;
    const isSelected = isSelectedRow(providerId, model.id);
    // flat 行仍保持 providerId=null 的选择语义，但当前行的状态展示要读取会话实际来源：
    // 否则拍平后既看不到 Subscription，也无法判断该 (agent,provider,model) 是否已隐藏。
    const statusProvider = provider ?? (isSelected ? currentModelProvider : undefined);
    const isSubscriptionModel = statusProvider?.access?.kind === 'subscription';
    const selectedCatalogModel =
      statusProvider && currentAgentKind
        ? getModel(statusProvider, model.id, currentAgentKind)
        : undefined;
    const isHiddenSelectedModel =
      isSelected &&
      !!statusProvider &&
      !!currentAgentKind &&
      (deviceId
        ? !isDeviceModelVisible(
            remoteProviders.modelVisibilityOverrides,
            currentAgentKind,
            statusProvider.id,
            { id: model.id, defaultEnabled: selectedCatalogModel?.defaultEnabled },
          )
        : !isModelEnabled(currentAgentKind, statusProvider.id, {
            id: model.id,
            defaultEnabled: selectedCatalogModel?.defaultEnabled,
          }));
    const disabled = interactionDisabled || modelDisabledOf(provider, model.id);
    const disabledReason = subscriptionDirectDisabledReason(model.id);
    // 只选择模型 id 的入口没有 effort / Fast 语义；继续展示目录默认档会让用户
    // 误以为该值可在当前入口调整。选择事务仍由 handleRowSelect 独立解析 effort，
    // 此处只收窄可见摘要，不改变支持配置入口的行为。
    const rowEffort = configurationEnabled ? rowEffortOf(providerId, model) : null;
    const rowFastOn = configurationEnabled ? fastOnOf(providerId, model) : false;
    const rowPrice = pricePresentationOf(providerId, model.id);
    const rowPromotionLabel =
      rowPrice?.kind === 'free'
        ? t('newChat.modelSelector.pricing.free')
        : rowPrice?.kind === 'priced' && rowPrice.discount !== undefined
          ? t(
              'newChat.modelSelector.pricing.discount',
              modelPriceDiscountLabelValues(rowPrice.discount),
            )
          : null;
    // 普通模型沿用订阅标识；只有“当前模型已隐藏”这一额外状态与订阅标签争抢空间时，
    // 才按宽度收起订阅标签，确保模型名、已隐藏状态和选中勾选都完整可见。
    const showSubscriptionTag =
      isSubscriptionModel && (!isHiddenSelectedModel || modelTagDensity !== 'hidden');
    const showPromotionTag =
      !!rowPromotionLabel && (!isHiddenSelectedModel || modelTagDensity === 'full');
    return (
      <div
        key={`${providerId ?? ''}::${model.id}`}
        role="option"
        aria-selected={isSelected}
        aria-disabled={disabled}
        title={disabledReason ?? undefined}
        data-model-selected={isSelected ? 'true' : undefined}
        tabIndex={disabled ? -1 : 0}
        onClick={() => {
          if (disabled) return;
          handleRowSelect(providerId, model.id);
        }}
        onKeyDown={(ev) => {
          if (ev.target !== ev.currentTarget || disabled) return;
          if (ev.key !== 'Enter' && ev.key !== ' ') return;
          ev.preventDefault();
          handleRowSelect(providerId, model.id);
        }}
        // Shared menu row (DESIGN §4 Composer dropdown rows): the list's glide highlight
        // marks the pointer or keyboard-focused row.
        {...menuRowAttrs()}
        data-state={isSelected ? 'checked' : undefined}
        className={cn(
          COMPOSER_MENU_ROW,
          'group/row flex w-full cursor-pointer flex-col px-3 py-2',
          // Model menu exception (DESIGN §4): the chosen row keeps its whole-row fill.
          isSelected && 'bg-sidebar-item-hover data-[menu-active]:bg-transparent',
          constrainedListMaxHeight !== undefined && 'min-h-9',
          disabled && 'cursor-not-allowed opacity-50',
        )}
      >
        <div className="flex w-full min-w-0 items-center justify-between">
          <span className="flex min-w-0 flex-1 items-center gap-2.5">
            {provider && (
              <ModelIconMark
                icon={model.icon}
                providerId={provider.id}
                name={provider.name}
                routing={provider.routing}
                logoKind={provider.logoKind}
                colorClass="text-[var(--text-secondary)]"
                withMargin={false}
                dense
              />
            )}
            <span className="flex min-w-0 flex-1 items-center gap-1.5">
              <span className="flex min-w-0 flex-1 items-center gap-1.5">
                <span className="truncate font-medium leading-5">
                  {model.displayName}
                </span>
                {rowEffort && (
                  <span className="shrink-0 text-13 font-normal text-[var(--text-tertiary)]">
                    {effortLabelFor(model, rowEffort)}
                  </span>
                )}
                {rowFastOn && (
                  <Zap
                    size={13}
                    className="shrink-0 text-[var(--text-tertiary)]"
                    aria-label={t('newChat.modelSelector.meta.fastBadge')}
                  />
                )}
              </span>
              {(isHiddenSelectedModel || showSubscriptionTag || showPromotionTag) && (
                <span data-model-tags className="ml-auto flex shrink-0 items-center gap-1.5">
                  {isHiddenSelectedModel && (
                    <span
                      data-model-hidden-label
                      className="shrink-0 select-none text-11 font-normal text-[var(--text-tertiary)]"
                    >
                      {t('newChat.modelSelector.hidden')}
                    </span>
                  )}
                  {showSubscriptionTag && (
                    <span className="inline-flex shrink-0 items-center rounded-full bg-[var(--surface-chip)] px-2 py-[1px] text-11 font-medium text-[var(--text-secondary)]">
                      {t('settings.providers.models.subscription')}
                    </span>
                  )}
                  {showPromotionTag && rowPromotionLabel && (
                    <ModelPromotionBadge>{rowPromotionLabel}</ModelPromotionBadge>
                  )}
                </span>
              )}
            </span>
          </span>
          {isSelected && (
            <span className="ml-2 flex shrink-0 items-center">
              <Check size={15} className="shrink-0 text-[var(--model-item-check)]" />
            </span>
          )}
        </div>
      </div>
    );
  };

  // 0 个可连来源:整张引导卡取代列表(仅 providers 加载完成后判,避免拉取期闪空态)。
  // device-link 远程会话不显示该引导(控制端无法替被控端连来源)→ 退化为扁平兜底列表。
  const emptyState =
    !unifiedPanel &&
    sourcesEnabled &&
    !deviceId &&
    currentAgentKind &&
    !providersLoading &&
    connected.length === 0 ? (
      <div className="flex flex-col gap-[14px] p-2">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[8px] bg-[var(--model-item-hover)]">
            <Unplug size={16} className="text-[var(--text-secondary)]" />
          </div>
          <div className="flex min-w-0 flex-1 flex-col gap-[3px]">
            <span className="truncate text-sm font-medium text-[var(--model-item-text)]">
              {t('newChat.modelSelector.source.emptyTitle')}
            </span>
            <span className="text-12 font-normal text-[var(--text-secondary)]">
              {t('newChat.modelSelector.source.emptyDesc')}
            </span>
          </div>
        </div>
        {onNavigateToProviders && (
          <button
            type="button"
            disabled={interactionDisabled}
            onClick={onNavigateToProviders}
            className={cn(
              'flex h-[34px] w-full items-center justify-center rounded-[8px]',
              'bg-[var(--accent-cta-bg)] transition-opacity hover:opacity-90',
            )}
          >
            <span className="text-13 font-medium text-[var(--accent-pure-cta-fg)]">
              {t('newChat.modelSelector.source.connectCta')}
            </span>
          </button>
        )}
      </div>
    ) : null;

  // 统一面板的三个标签 / 能力回调(2026-08-19 预审 P2-4):包 useCallback 免得 render body
  // 裸函数每帧换引用,把面板内 useCallback / useMemo 的缓存全部打穿。
  // ★ 位置必须在下面 `if (emptyState) return` 这个**提前返回之前**:hooks 数量在空态与
  // 正常态之间必须一致(2026-08-19 实测:放在 emptyState 之后,providers 从空到有的那一次
  // 渲染直接 "Rendered more hooks" 崩溃)。
  const unifiedProviderLabel = useCallback(
    (providerId: string): string => {
      const provider = providers.find((entry) => entry.id === providerId);
      return provider ? providerDisplayName(provider, t) : providerId;
    },
    [providers, t],
  );
  // 档名多语言按**该行自己的引擎**取 capabilities 兜底名(不同 agent 的同名档可能有
  // 各自的英文名),优先仍是 i18n 词表 effortLevels.*。
  const unifiedEffortLabel = useCallback(
    (agent: AgentKind, value: Effort): string => {
      const levels =
        agent === 'claude-code'
          ? (cc.capabilities?.effortLevels ?? [])
          : agent === 'codex'
            ? (codex.capabilities?.effortLevels ?? [])
            : (pi.capabilities?.effortLevels ?? []);
      return modelEffortLabel(t, null, value, levels.find((e) => e.id === value)?.displayName);
    },
    [cc.capabilities, codex.capabilities, pi.capabilities, t],
  );
  const unifiedAgentFastCapable = useCallback(
    (agent: AgentKind): boolean =>
      (typeof fastModeConfigurable === 'boolean' ? fastModeConfigurable : fastModeConfigurable.includes(agent)) && !!(onFastModeChange || onUnifiedSelect) && (agent === 'claude-code'
        ? !!cc.capabilities?.hasFastMode
        : agent === 'codex'
          ? !!codex.capabilities?.hasFastMode
          : !!pi.capabilities?.hasFastMode),
    [cc.capabilities, codex.capabilities, pi.capabilities, onFastModeChange, onUnifiedSelect, fastModeConfigurable],
  );

  if (emptyState) return emptyState;

  const hasAnyModel = sections ? sections.length > 0 : (flatModels?.length ?? 0) > 0;
  const trimmedQuery = query.trim();
  const remoteStatusInList =
    deviceId && (remoteModelListStatus === 'loading' || remoteModelListStatus === 'error')
      ? remoteModelListStatus
      : null;
  const showRemoteStatusFooter =
    remoteStatusInList !== null && (hasAnyModel || trimmedQuery.length > 0);

  // 搜索框 —— 药丸样式,**只给既有分段面板用**。统一面板的搜索行是设计稿的无框平铺形态
  // (见下方 unifiedPanel 分支),与这里的胶囊框是两套视觉,刻意不共用;共用的只有
  // placeholder / a11y 名的同一条 i18n key。
  const searchField = (
    <div
      className={cn(
        'flex items-center gap-2 rounded-full border border-[var(--model-dropdown-border)] px-3 py-[7px] transition-colors',
        interactionDisabled
          ? 'cursor-not-allowed bg-[var(--surface-elevated-soft)]'
          : 'bg-[var(--surface)]',
      )}
    >
      <Search
        size={16}
        className={cn(
          'shrink-0',
          interactionDisabled
            ? 'text-[var(--text-disabled-tertiary)]'
            : 'text-[var(--text-tertiary)]',
        )}
      />
      <input
        type="text"
        disabled={interactionDisabled}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder={t('newChat.modelSelector.search.placeholderAll')}
        className={cn(
          'min-w-0 flex-1 bg-transparent text-14 outline-none',
          interactionDisabled
            ? 'cursor-not-allowed text-[var(--text-disabled)] placeholder:text-[var(--text-disabled)]'
            : 'text-[var(--model-item-text)] placeholder:text-[var(--text-placeholder)]',
        )}
        aria-label={t('newChat.modelSelector.search.placeholderAll')}
      />
    </div>
  );

  // ── 统一模型选择器面板(opt-in,M3 / M4)────────────────────────────────────
  // 联合列表的可见性 / 排除口径必须与既有面板**逐条对齐**(否则「统一面板里能看到、
  // 切回旧面板就没了」),故这里复用同一批判定函数,只是补上 agent 维度。
  // unifiedProviderLabel / unifiedEffortLabel / unifiedAgentFastCapable 三个回调声明在
  // emptyState 提前返回之前(hooks 数量恒定的硬要求,见彼处注释)。
  if (unifiedPanel) {
    // 可见性 / 排除谓词与 scope 一律从组件作用域取(见 unifiedIsVisible 的定义处):
    // 种子收藏 effect 用的是同一份,两边不能各写一遍。
    return (
      // 外层多包一层「百分比钳制」:面板列自身的 max-h 公式(560px/100vh)不知道宿主
      // popover 实际给了多少纵向空间 —— morph 弹层按锚点位置算出的可用高度可能更小,
      // 面板列超出的部分被宿主 overflow-hidden 裁掉,最后一行和 footer 永远缺一截
      // (2026-08-13 实测:外层 456px、面板列 511px,底部 55px 被裁)。这层 max-h-full
      // 在宿主高度**确定**时把面板列钳到宿主内(flex 拉伸 → 列内 min-h-0 让列表收缩滚动),
      // 宿主高度不确定时百分比落空为 none,由面板列自己的绝对上限兜底 —— 两个分支各管一头。
      <div className="flex max-h-full min-h-0 w-full min-w-0">
      <div
        ref={bindPaneElement}
        data-model-tag-density={modelTagDensity}
        data-unified-model-panel="true"
        className={cn(
          // 设计稿的面板骨架:搜索行贴顶(border-b 分隔)、列表贴边(自带 8px 内距)、
          // footer 用 border-t 分隔 —— 外层不再加统一 padding。
          // grow:stickyWidth 下宿主可能比内容宽(筛选后内容变窄、面板不回缩),
          // 面板列拉伸填满,不在边框内留空条。
          'flex min-h-0 grow flex-col',
          // 高度上限必须给在**面板**上:不给的话,列表按内容撑到比视口还高,外层
          // popover 裁掉超出部分,用户就翻不到最后几行(2026-08-13 实测)。列表侧配
          // min-h-0 + flex-1 收缩并内部滚动,搜索框与底部 footer 始终露着。
          'max-h-[min(560px,calc(100vh-120px))]',
          // 紧凑宽度契约见 UNIFIED_COMPACT_PANEL_WIDTH_CLASS；field 入口仍绑 trigger。
          fluidWidth ? 'w-full min-w-0' : UNIFIED_COMPACT_PANEL_WIDTH_CLASS,
        )}
      >
        {/* 设计稿 .search-wrap:无框平铺行 + 底部 hairline(不是独立的胶囊输入框)。 */}
        <div
          className={cn(
            'flex shrink-0 items-center gap-2 border-b border-[var(--model-dropdown-border)] px-3.5 py-3',
            interactionDisabled ? 'text-[var(--text-disabled-tertiary)]' : 'text-[var(--text-tertiary)]',
          )}
        >
          <Search size={14} className="shrink-0" />
          <input
            type="text"
            disabled={interactionDisabled}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('newChat.modelSelector.search.placeholderAll')}
            className={cn(
              'min-w-0 flex-1 bg-transparent text-13 outline-none',
              interactionDisabled
                ? 'cursor-not-allowed text-[var(--text-disabled)] placeholder:text-[var(--text-disabled)]'
                : 'text-[var(--model-item-text)] placeholder:text-[var(--text-placeholder)]',
            )}
            aria-label={t('newChat.modelSelector.search.placeholderAll')}
          />
        </div>
        <UnifiedModelPanel
          providers={providers}
          providerOrder={deviceId ? undefined : localProviders.providerOrder}
          {...(unifiedAgents ? { agents: unifiedAgents } : {})}
          scope={unifiedScope}
          isVisible={unifiedIsVisible}
          {...(unifiedExcludeProvider ? { excludeProvider: unifiedExcludeProvider } : {})}
          {...(unifiedExcludeModel ? { excludeModel: unifiedExcludeModel } : {})}
          sourceVersion={[
            visibilityVersion,
            deviceId ?? '',
            excludeSubscriptionDirect ? 1 : 0,
            excludeChatBridgedCodex ? 1 : 0,
            remoteProviders.modelVisibilityOverrides ? 'ov' : 'no-ov',
          ].join('|')}
          query={query}
          // field 形态的面板宽度绑 trigger,定宽 sizer 无用武之地(见该 prop 说明)。
          panelWidthFluid={fluidWidth}
          selected={{ providerId: activeSourceId, modelId }}
          selectedFavoriteUid={selectedFavoriteUid}
          liveAgentKind={currentAgentKind}
          fastMode={fastMode}
          selectedEffort={effort}
          {...(modelMemory ? { modelMemory } : {})}
          agentFastModeCapable={unifiedAgentFastCapable}
          priceOf={(providerId, id, agent) => pricePresentationOf(providerId, id, agent)}
          providerLabel={unifiedProviderLabel}
          effortLabelOf={unifiedEffortLabel}
          {...(constrainedListMaxHeight !== undefined
            ? { listMaxHeight: constrainedListMaxHeight }
            : {})}
          interactionDisabled={interactionDisabled}
          configurationEnabled={configurationEnabled}
          isRouteDisabled={(providerId, id) => providersOverride ? false : modelDisabledOf(providers.find((provider) => provider.id === providerId) ?? null, id)}
          {...(sessionEngineFilter ? { sessionEngineFilter } : {})}
          {...(followSession ? { followSession: {
            ...followSession,
            onFollow: async () => {
              if (!(await runLiveWrite(followSession.onFollow))) return false;
              onDismiss?.();
              return true;
            },
          } } : {})}
          onSelect={(providerId, id, rowEffort, rowConfig) => {
            const rowEffortValue = rowEffort === '' ? undefined : rowEffort;
            // 草稿(M5):整行原样直通给调用方 —— 引擎跟着模型一起落，中途不再被单引擎
            // 链路重解析一次(见 onUnifiedSelect 的说明)。
            if (onUnifiedSelect) {
              return runLiveWrite(() =>
                onUnifiedSelect({
                  providerId,
                  modelId: id,
                  ...(rowEffortValue ? { effort: rowEffortValue } : {}),
                  engine: rowConfig.engine,
                  fast: rowConfig.fast,
                  favoriteUid: rowConfig.favoriteUid,
                  ...(rowConfig.resetToRecommended
                    ? { resetToRecommended: true as const }
                    : {}),
                }),
              ).then((applied) => {
                if (applied) {
                  onDismiss?.();
                }
                return applied;
              });
            }
            // 已建会话(M6):同引擎行照旧走 onProviderChange 直切;跨引擎行在 selectRow
            // 里就已经改道 sessionEngineFilter.onCrossEngineSelect,到不了这里。
            // 「同模型不同配置的收藏」与「锚点只在真的应用后才记」两件事收在
            // applyUnifiedSessionSelect 里(见其头注,M3 / M4)。
            return applyUnifiedSessionSelect({
              providerId,
              wireModelId: id,
              effort: rowEffortValue,
              config: rowConfig,
            });
          }}
          onConfigure={(providerId, id, rowEffort, rowConfig) => {
            const nextEffort = rowEffort === '' ? undefined : rowEffort;
            if (onUnifiedSelect) {
              return onUnifiedSelect({
                providerId,
                modelId: id,
                ...(nextEffort ? { effort: nextEffort } : {}),
                engine: rowConfig.engine,
                fast: rowConfig.fast,
                favoriteUid: rowConfig.favoriteUid,
                ...(rowConfig.resetToRecommended ? { resetToRecommended: true as const } : {}),
              });
            }
            return applyUnifiedSessionSelect({
              providerId,
              wireModelId: id,
              effort: nextEffort,
              config: rowConfig,
              dismiss: false,
            });
          }}
          onSelectedFavoriteAnchorClear={(providerId, id, rowEffort, rowConfig) => {
            // 用户在**同模型的普通模型行**上改了实时深度 / Fast:正在跑的配置已经不再等于那份
            // 收藏副本(2026-08-17 review 第五轮 M2)。这里只清锚点 —— 模型 / 引擎一个字没变,
            // 不是一次行选择,**刻意不收面板**(用户还在浮层里继续调)。
            const rowEffortValue = rowEffort === '' ? undefined : rowEffort;
            if (onUnifiedSelect) {
              // 草稿:锚点由这条直通链路的 favoriteUid 承载(草稿层没有第二个清锚入口),
              // 原样把当前 (来源, 模型, 引擎) 连同刚改完的深度 / Fast 重写一遍并置空 uid。
              return onUnifiedSelect({
                providerId,
                modelId: id,
                ...(rowEffortValue ? { effort: rowEffortValue } : {}),
                engine: rowConfig.engine,
                fast: rowConfig.fast,
                favoriteUid: null,
              });
            }
            onSessionFavoriteAnchorChange?.(null);
          }}
          {...(onEffortChange ? { onEffortChangeLive: onEffortChange } : {})}
          {...(onFastModeChange ? { onFastModeChangeLive: onFastModeChange } : {})}
          panelElement={paneElement}
        />
        {/* 连接来源入口只对本机展示。 */}
        {onNavigateToProviders && !deviceId && (
          <div className="flex shrink-0 items-center justify-between gap-2 border-t border-[var(--model-dropdown-border)] px-3.5 py-[9px]">
            <button
              type="button"
              disabled={interactionDisabled}
              onClick={onNavigateToProviders}
              className={cn(
                'flex min-w-0 items-center gap-1.5 text-13 text-[var(--text-secondary)]',
                'transition-colors hover:text-[var(--text-primary)]',
                interactionDisabled && 'cursor-not-allowed opacity-50',
              )}
            >
              <Plus size={14} className="shrink-0" />
              <span className="truncate">{t('newChat.modelSelector.source.connect')}</span>
            </button>
          </div>
        )}
      </div>
      </div>
    );
  }

  // Read from the active route even when search hides the selected model row.
  const footerModel = currentCatalogModel ?? currentModel;
  const footerEfforts: readonly Effort[] = footerModel?.efforts ?? [];
  const footerEffort = footerEfforts.includes(effort)
    ? effort
    : (footerModel?.defaultEffort ?? footerEfforts[0] ?? null);

  // 普通菜单宽 320，字段形态跟随触发按钮的宽度。
  const pane = (
    <div
      ref={bindPaneElement}
      data-model-tag-density={modelTagDensity}
      className={cn(
        'flex shrink-0 flex-col gap-1.5 p-2',
        fluidWidth ? 'w-full min-w-0' : 'w-[320px]',
      )}
    >
      {/* session-agent-switch:显式两步引擎切换——先在分段里选 Agent,再选模型。
          复用新建会话的 VendorSegmentedSwitcher 视觉(dense),宽度撑满列表列。 */}
      {agentSwitch && (
        <>
          <VendorSegmentedSwitcher
            value={browseVendor}
            onChange={(next) => {
              if (next !== 'orca') void handleBrowseVendorChange(next);
            }}
            dense
            width={304}
            className="mx-auto"
            // 浮层内选中段用黑白反转强对比(default 的暗色 Card 凸起在浮层
            // 表面上分不清"当前选的是哪家",2026-07-20 产品实测反馈)。
            visualVariant="dropdown"
          />
          {browsing && (
            <div className="px-2 pb-0.5 text-12 text-[var(--text-tertiary)]">
              {t('newChat.modelSelector.agentSwitch.hint', { agent: browseTargetLabel })}
            </div>
          )}
          <div className="mx-1 h-px bg-[var(--model-dropdown-border)]" />
        </>
      )}
      {/* 「跟随会话」行(opt-in,仅 scheduler heartbeat) */}
      {followSession && (
        <>
          <button
            type="button"
            disabled={interactionDisabled}
            onClick={() => {
              followSession.onFollow();
              onDismiss?.();
            }}
            role="option"
            aria-selected={followSession.active}
            data-state={followSession.active ? 'checked' : undefined}
            className={cn(
              COMPOSER_MENU_ROW,
              'flex w-full items-center justify-between px-3 py-2',
              'hover:bg-sidebar-item-hover focus-visible:bg-sidebar-item-hover',
              followSession.active && 'bg-sidebar-item-hover',
            )}
          >
            {withMenuLabels(<span>{followSession.label}</span>)}
            {followSession.active && (
              <Check size={16} className="ml-2 shrink-0 text-[var(--model-item-check)]" />
            )}
          </button>
          <div className="mx-1 h-px bg-[var(--model-dropdown-border)]" />
        </>
      )}
      {searchField}

      {/* 模型列表 —— 单栏;分段(供应商)或 flat。 */}
      <div
        ref={legacyListHighlightRef}
        {...menuPanelAttrs}
        // -mr-2 把滚动条挪进面板右侧 8px 留白;scrollbar-gutter:stable 让无滚动时
        // 行宽与有滚动时一致(否则行会比搜索框宽 8px);细滚动条见 globals.css
        className="morph-panel-list-scroll relative -mr-2 flex max-h-[300px] flex-col gap-0.5 overflow-y-auto overscroll-contain [scrollbar-gutter:stable]"
        style={
          constrainedListMaxHeight === undefined
            ? undefined
            : { maxHeight: `${constrainedListMaxHeight}px` }
        }
        role="listbox"
        aria-label={t('newChat.modelSelector.modelListAria')}
      >
        <MenuHighlightLayer />
        {!hasAnyModel ? (
          // 发现还在途、且用户没在搜索时不摆「无结果」:那句话和下方的「正在获取」自相矛盾,
          // 而用户看到「没有模型」就会走。搜索无命中是本地过滤的确定结论,照常显示。
          remoteStatusInList && trimmedQuery.length === 0 ? (
            <RemoteModelLoadNotice status={remoteStatusInList} onRetry={retryRemoteModels} />
          ) : discoveringModels && trimmedQuery.length === 0 ? null : (
            <div className="px-3 py-6 text-center text-13 text-[var(--text-tertiary)]">
              {t(
                deviceId && remoteModelListStatus === 'ready' && trimmedQuery.length === 0
                  ? 'newChat.modelSelector.remoteEmpty'
                  : 'newChat.modelSelector.search.noResults',
              )}
            </div>
          )
        ) : sections ? (
          // 按供应商分组:每组一个轻量标题 + 该供应商下的模型行。
          sections
            .filter((sec) => sec.models.length > 0)
            .map((sec, index) => (
              <div
                key={sec.provider.id}
                role="group"
                aria-label={providerDisplayName(sec.provider, t)}
              >
                {index > 0 && <div className="mx-1 my-1 h-px bg-[var(--model-dropdown-border)]" />}
                <div className="truncate px-3 pb-0.5 pt-1 text-12 font-medium leading-[1.33] text-[var(--cmd-palette-item-meta)]">
                  {providerDisplayName(sec.provider, t)}
                </div>
                <div className="flex flex-col gap-0.5">
                  {sec.models.map((m) => renderModelItem(sec.provider, m))}
                </div>
              </div>
            ))
        ) : (
          (flatModels ?? []).map((m) => renderModelItem(null, m))
        )}
      </div>

      {!browsing && !followSession?.active && configurationEnabled && footerEfforts.length > 1 && (
        <div
          data-testid="model-effort-footer"
          className="shrink-0 border-t border-[var(--model-dropdown-border)] px-2 pt-2"
        >
          <EffortSlider
            key={JSON.stringify([activeSourceId, modelId, currentAgentKind])}
            stops={footerEfforts}
            value={footerEffort}
            labelOf={(value) => modelEffortLabel(t, footerModel, value, effortMeta.get(value))}
            onChange={onEffortChange}
            disabled={interactionDisabled || modelDisabledOf(currentModelProvider ?? null, modelId)}
          />
        </div>
      )}

      {showRemoteStatusFooter && remoteStatusInList && (
        <RemoteModelLoadNotice status={remoteStatusInList} onRetry={retryRemoteModels} compact />
      )}

      {/* 发现在途提示 —— 追加在列表下方,不接管列表(见 discoveringModels 注释)。
          spinner 挂 HTML wrapper + animate-spinner(DESIGN.md §14.4 / 工程规范 §7)。 */}
      {discoveringModels && (
        <div className="flex items-center gap-1.5 px-3 pt-0.5 text-12 text-[var(--text-tertiary)]">
          <span className="inline-flex shrink-0 animate-spinner motion-reduce:animate-none">
            <Loader2 size={12} />
          </span>
          <span className="truncate">{t('newChat.modelSelector.discovering')}</span>
        </div>
      )}

      {/* 连接来源入口只对本机展示。 */}
      {onNavigateToProviders && !deviceId && (
        <>
          <div className="mx-1 h-px bg-[var(--model-dropdown-border)]" />
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              disabled={interactionDisabled}
              onClick={onNavigateToProviders}
              className={cn(
                COMPOSER_MENU_ROW,
                'flex min-w-0 items-center gap-1.5 px-3 py-2',
                'hover:bg-sidebar-item-hover focus-visible:bg-sidebar-item-hover',
              )}
            >
              <Plus size={14} className="shrink-0 text-[var(--text-tertiary)]" />
              <span className="truncate text-13 font-normal text-[var(--text-tertiary)]">
                {t('newChat.modelSelector.source.connect')}
              </span>
            </button>
          </div>
        </>
      )}
    </div>
  );

  return pane;
}

export function ModelSelector({
  modelId,
  currentSelection,
  onReconnectSource,
  effort,
  onModelChange,
  onEffortChange,
  fastMode,
  onFastModeChange,
  modelMemory,
  vendorKey,
  agentIdentity,
  deviceId,
  providersOverride,
  capabilitiesOverride,
  excludeSubscriptionDirect,
  excludeChatBridgedCodex,
  switching = false,
  disabled = false,
  dense = false,
  compactToolbar = false,
  ultraCompactToolbar = false,
  triggerVariant = 'toolbar',
  visualVariant = 'default',
  useMorphPopover = false,
  popoverSide = 'top',
  maxVisibleModelRows,
  configurationEnabled = true,
  unifiedPanel: useUnifiedPanel = false,
  sessionEngineFilter,
  unifiedAgents,
  engineMarkVendor = null,
  selectedFavoriteUid = null,
  onSessionFavoriteAnchorChange,
  onUnifiedSelect,
  fallbackOption,
  reselectEmitsChange = false,
  unknownModelLabel,
  ariaContext,
  openRequest,
  currentProviderId,
  sourceDisconnected = false,
  actualRoute = false,
  onProviderChange,
  onNavigateToProviders,
  agentSwitch,
}: ModelSelectorProps) {
  const { t, i18n } = useTranslation();
  const [open, setOpen] = useState(false);
  const openRef = useRef(false);
  const [keepOpenForAgentConfirmation, setKeepOpenForAgentConfirmation] = useState(false);
  // 打开触发的那次模型发现是否仍在途(并发语义与理由见 useModelDiscoveryPending)。
  const discovery = useModelDiscoveryPending();
  const [showDiscoveryPending, setShowDiscoveryPending] = useState(false);
  const showDiscoveryPendingRef = useRef(false);
  const discoveryIndicatorTimerRef = useRef<number | null>(null);
  const resetDiscoveryPresentation = useCallback((): void => {
    if (discoveryIndicatorTimerRef.current !== null) {
      window.clearTimeout(discoveryIndicatorTimerRef.current);
      discoveryIndicatorTimerRef.current = null;
    }
    if (!showDiscoveryPendingRef.current) return;
    showDiscoveryPendingRef.current = false;
    setShowDiscoveryPending(false);
  }, []);
  useEffect(() => {
    resetDiscoveryPresentation();
    if (!discovery.pending) return;
    const timer = window.setTimeout(() => {
      discoveryIndicatorTimerRef.current = null;
      showDiscoveryPendingRef.current = true;
      setShowDiscoveryPending(true);
    }, MODEL_DISCOVERY_INDICATOR_DELAY_MS);
    discoveryIndicatorTimerRef.current = timer;
    return () => {
      window.clearTimeout(timer);
      if (discoveryIndicatorTimerRef.current === timer) {
        discoveryIndicatorTimerRef.current = null;
      }
    };
  }, [discovery.pending, resetDiscoveryPresentation]);
  const setOpenWithoutAutoRefresh = useCallback(
    (next: boolean): void => {
      openRef.current = next;
      if (!next) {
        discovery.reset();
        resetDiscoveryPresentation();
      }
      setOpen(next);
    },
    [discovery, resetDiscoveryPresentation],
  );
  const handleOpenChange = useCallback(
    (next: boolean): void => {
      const nextOpen = disabled ? false : next;
      const wasOpen = openRef.current;
      openRef.current = nextOpen;
      if (nextOpen && !wasOpen && !deviceId) {
        discovery.begin(() =>
          window.electronAPI.maker.requestProviderModelsAutoRefresh('model-selector-open'),
        );
      }
      if (!nextOpen) {
        discovery.reset();
        resetDiscoveryPresentation();
      }
      setOpen(nextOpen);
    },
    [deviceId, disabled, discovery, resetDiscoveryPresentation],
  );

  // AlertDialog 打开时会被 Popover 视作外部交互并请求关闭。Agent 分段确认期间
  // 强制保留已展开的模型面板；确认结束后把底层 open 恢复为 true，避免弹窗关闭
  // 时的焦点回落再次把面板收掉。模型行确认及其它消费者不经过这层包装。
  const contentAgentSwitch = useMemo(() => {
    const confirmBrowseSwitch = agentSwitch?.confirmBrowseSwitch;
    if (!confirmBrowseSwitch) return agentSwitch;
    return {
      ...agentSwitch,
      confirmBrowseSwitch: async (targetVendor: 'cc' | 'codex' | 'pi') => {
        setKeepOpenForAgentConfirmation(true);
        try {
          return await confirmBrowseSwitch(targetVendor);
        } finally {
          setOpenWithoutAutoRefresh(true);
          setKeepOpenForAgentConfirmation(false);
        }
      },
    };
  }, [agentSwitch, setOpenWithoutAutoRefresh]);

  const handledOpenRequest = useRef(0);
  useEffect(() => {
    if (!openRequest || openRequest === handledOpenRequest.current) return;
    handledOpenRequest.current = openRequest;
    handleOpenChange(true);
  }, [openRequest, handleOpenChange]);

  // 统一面板下没有「先切分段再选模型」那一步,跨引擎的确认落在**真正选中那一行**的这一下。
  // 确认用的 AlertDialog 同样会被 Popover 当成外部交互顺手把面板收掉,所以复用上面那把
  // 保命锁。模型行选中成功后关掉选单；配置浮层切换成功后保持展开；
  // 取消 / 失败留在原地,方便重选。
  //
  // 2026-08-17 review 第二项之后,这个 await 等的是**整条切换事务**(确认框 + 登记往返),
  // 不再只是确认框那一下。保命锁刻意**覆盖整个 await 期**:事务在途时面板被 Popover 的
  // 外点判定收掉,收尾再把 open 设回 true,就成了「面板闪一下又自己弹回来」。锁按住期间
  // 面板恒可见,切换 in-flight 由 interactionDisabled 置灰。
  //
  // ★ open 的表达式必须是 `open || keepOpenForAgentConfirmation`,disabled **不能**参与
  // 开关(Chris 2026-08-19「面板原地刷新」+ 2026-08-20「改思维闪关菜单」):
  // 事务一进 beginAgentSwitchOperation,调用方的 agentSwitchInFlight 就把 disabled 拉高。
  // `(open && !disabled) || keepOpen` 只保住确认框那条路,改思维 / 同引擎重登记不走
  // keepOpen,选单照关。disabled 只该让面板置灰(interactionDisabled),不该有权把窗口关掉。
  // 不能写成 `(open || keepOpen) && !disabled` —— 那是 08-19 的原症状。
  // 不能写成 `(open && !disabled) || keepOpen` —— 那是 08-20 改思维仍闪关。
  const contentSessionEngineFilter = useMemo(() => {
    if (!sessionEngineFilter) return undefined;
    const { onCrossEngineSelect } = sessionEngineFilter;
    const switchEngine = async (
      args: Parameters<typeof onCrossEngineSelect>[0],
      configuring: boolean,
    ): Promise<boolean> => {
      setKeepOpenForAgentConfirmation(true);
      try {
        const applied = await onCrossEngineSelect(args);
        // 配置浮层里的切换保持展开；选中模型行成功后才收起。
        setOpenWithoutAutoRefresh(configuring || applied === false);
        return applied !== false;
      } catch {
        setOpenWithoutAutoRefresh(true);
        return false;
      } finally {
        setKeepOpenForAgentConfirmation(false);
      }
    };
    return {
      ...sessionEngineFilter,
      onCrossEngineSelect: (args: Parameters<typeof onCrossEngineSelect>[0]) =>
        switchEngine(args, false),
      onCrossEngineConfigure: (args: Parameters<typeof onCrossEngineSelect>[0]) =>
        switchEngine(args, true),
    };
  }, [sessionEngineFilter, setOpenWithoutAutoRefresh]);

  const agentKind = vendorKeyToAgentKind(agentIdentity?.vendorKey ?? vendorKey);
  const ccLocal = useAgentCapabilities('claude-code', deviceId);
  const codexLocal = useAgentCapabilities('codex', deviceId);
  const pi = useAgentCapabilities('pi', deviceId);
  // 语义同 ModelSelectorContentView 的同名赋值:按引擎分别落回本机 hook。
  const cc = capabilitiesOverride?.['claude-code']
    ? { capabilities: capabilitiesOverride['claude-code'], loading: false, error: null }
    : ccLocal;
  const codex = capabilitiesOverride?.codex
    ? { capabilities: capabilitiesOverride.codex, loading: false, error: null }
    : codexLocal;
  const gatewayPricing = useGatewayModelPricing();
  const referencePricing = useReferenceModelPricing();
  // trigger 的来源 icon / 当前模型也按来源取:device-link 用被控端供应商目录(否则控制端本地
  // 查不到被控端独有模型 → currentModel undefined → label 退成 "Select model")。
  // providersOverride(AWB) 优先。
  const localProviders = useProviders();
  const remoteProviders = useDeviceProviders(deviceId);
  const providers =
    providersOverride !== undefined
      ? providersOverride
      : deviceId
        ? remoteProviders.providers
        : localProviders.providers;
  // Old device-link hosts expose capabilities only. Never substitute local routes.
  const unifiedPanel = useUnifiedPanel && !(deviceId && remoteProviders.unsupported);
  const remoteModelListStatus = resolveRemoteModelListStatus({
    deviceId,
    agentKind,
    cc,
    codex,
    pi,
    providers: remoteProviders,
  });
  const remoteModelLoading =
    providersOverride === undefined &&
    !!deviceId &&
    remoteModelListStatus === 'loading';
  const remoteModelLoadFailed =
    providersOverride === undefined &&
    !!deviceId &&
    remoteModelListStatus === 'error';
  const visibleModels = useMemo(
    () =>
      selectVisibleModels({
        agentKind,
        // AWB override: force provider-derived list (deviceId would prefer empty remote caps).
        deviceId: providersOverride !== undefined ? undefined : deviceId,
        providers,
        deviceCcModels: cc.capabilities?.availableModels ?? [],
        deviceCodexModels: codex.capabilities?.availableModels ?? [],
        devicePiModels: pi.capabilities?.availableModels ?? [],
        excludeSubscriptionDirect,
        excludeChatBridgedCodex,
      }),
    [
      agentKind,
      deviceId,
      providersOverride,
      providers,
      cc.capabilities,
      codex.capabilities,
      pi.capabilities,
      excludeSubscriptionDirect,
      excludeChatBridgedCodex,
    ],
  );

  // AWB providersOverride 里两个引擎各有一份同 id 合成来源,按引擎取(见 findProviderForAgent)。
  const routeProvider = currentProviderId
    ? findProviderForAgent(providers, currentProviderId, agentKind)
    : undefined;
  const routeModel = routeProvider && agentKind ? getModel(routeProvider, modelId, agentKind) : undefined;
  const currentModel = routeModel
    ? { ...routeModel, displayName: routeModel.name, id: modelId }
    : visibleModels.find((m) => m.id === modelId);
  // Wire IDs can differ from catalog IDs during a switch. Resolve display metadata
  // through the existing alias lookup without changing routing/capability decisions.
  const displayProvider = agentKind
    ? modelDisplayProvider(providers, currentProviderId, modelId, agentKind, actualRoute)
    : undefined;
  const resolvedModelName = (agentKind ? findCatalogModel(displayProvider, modelId, agentKind)?.name : undefined)
    ?? currentModel?.displayName;
  const labelKey = JSON.stringify([deviceId ?? null, currentProviderId ?? null, agentKind, modelId]);
  const lastModelName = useRef<{ key: string; name: string | undefined } | null>(null);
  const modelName = resolvedModelName
    ?? (lastModelName.current?.key === labelKey ? lastModelName.current.name : undefined);
  useEffect(() => {
    // Retain only this selection's label through catalog refresh/failure. Never
    // borrow the previous model, source, engine or device's name for a new choice.
    lastModelName.current = { key: labelKey, name: modelName };
  }, [labelKey, modelName]);
  // Explicit diagnostic fields can supply unknownModelLabel; ordinary triggers
  // must not expose internal wire IDs when no display metadata is available.
  // unknown label 空串/全空白按缺省处理(否则 ?? 不回落,trigger 渲染成空白)。
  const unknownLabel = modelId && unknownModelLabel ? unknownModelLabel(modelId).trim() : '';
  const displayLabel = fallbackOption?.active
    ? fallbackOption.label
    : (modelName ??
      (remoteModelLoading ? t('newChat.modelSelector.remoteLoading') : null) ??
      (remoteModelLoadFailed ? t('newChat.modelSelector.remoteLoadFailedShort') : null) ??
      (unknownLabel !== '' ? unknownLabel : null) ??
      t('newChat.modelSelector.trigger.placeholder'));
  const agentName =
    agentIdentity && !fallbackOption?.active
      ? agentIdentity.vendorKey === 'cc'
        ? t('newChat.modelSelector.trigger.agent.claudeCode')
        : agentIdentity.vendorKey === 'pi'
          ? t('newChat.modelSelector.trigger.agent.pi')
          : t('newChat.modelSelector.trigger.agent.codex')
      : null;
  const baseDisplayIdentityLabel = agentName
    ? `${agentName} · ${displayLabel}`
    : displayLabel;
  const remoteStatusLabel = currentModel
    ? remoteModelLoading
      ? t('newChat.modelSelector.remoteLoading')
      : remoteModelLoadFailed
        ? t('newChat.modelSelector.remoteLoadFailedShort')
        : null
    : null;
  const displayIdentityLabel = remoteStatusLabel
    ? `${baseDisplayIdentityLabel} · ${remoteStatusLabel}`
    : baseDisplayIdentityLabel;
  const efforts = currentModel?.efforts ?? [];

  const currentAgentKind: AgentKind | null = useMemo(() => {
    if (agentKind) return agentKind;
    if (!currentModel) return null;
    if (providers.some((p) => providerOffersModel(p, currentModel.id, 'claude-code'))) {
      return 'claude-code';
    }
    if (providers.some((p) => providerOffersModel(p, currentModel.id, 'codex'))) {
      return 'codex';
    }
    return null;
  }, [currentModel, providers, agentKind]);

  const effortMeta = useMemo(() => {
    const levels =
      currentAgentKind === 'claude-code'
        ? (cc.capabilities?.effortLevels ?? [])
        : currentAgentKind === 'codex'
          ? (codex.capabilities?.effortLevels ?? [])
          : [];
    return new Map(levels.map((e) => [e.id, e.displayName]));
  }, [currentAgentKind, cc.capabilities, codex.capabilities]);
  // 档名多语言(与列表侧 effortLabelFor 同序):i18n 词表 → 模型级覆盖 → capabilities 英文名 → id。
  const labelOf = (e: Effort) => modelEffortLabel(t, currentModel, e, effortMeta.get(e));

  // 「有没有可选来源」走统一判定 hook(与 ChatInput Send 门禁同一条规则)。
  // 连接态必须与上方 `providers` 同源(本机 / device-link / AWB providersOverride)。
  // 旧逻辑走 useConnectedSource(只读本机 catalog) → AWB 已注入远程模型列表时 trigger
  // 仍显示「添加模型」,与下拉清单分裂。
  const providersLoading =
    providersOverride !== undefined
      ? false
      : deviceId
        ? remoteProviders.loading
        : localProviders.loading;
  const hasConnectedSource = useMemo(() => {
    if (!currentAgentKind) return false;
    return modelId
      ? chatEligibleSourcesForModel(providers, modelId, currentAgentKind).length > 0
      : connectedProvidersForAgent(providers, currentAgentKind).length > 0;
  }, [providers, currentAgentKind, modelId]);
  // trigger 左侧来源 icon 必须是当前模型真正可路由的来源，不能拿“支持该 agent 但不提供
  // 此模型”的供应商作兜底。
  const activeSourceId = useMemo<string | null>(
    () =>
      currentAgentKind
        ? (actualRoute ? actualSourceIdForModel : effectiveSourceIdForModel)(
            providers,
            currentProviderId,
            modelId,
            currentAgentKind,
          )
        : null,
    [providers, currentAgentKind, currentProviderId, modelId, actualRoute],
  );
  // 草稿没有已连接来源时显示连接 CTA；已建任务保留保存的模型和恢复入口。
  // device-link 远程会话不走此 CTA(控制端无法替被控端连来源)。
  // AWB providersOverride 有已连接合成源时 hasConnectedSource=true,不进空態。
  const noSource =
    !actualRoute &&
    !!onProviderChange &&
    !!onNavigateToProviders &&
    !deviceId &&
    providersOverride === undefined &&
    !!currentAgentKind &&
    !providersLoading &&
    !hasConnectedSource;
  // trigger 上仍展示当前模型的 effort(模型支持时)。
  const showEffort = !fallbackOption?.active && efforts.length > 0 && efforts.includes(effort);
  const effortLabel = showEffort ? labelOf(effort) : null;
  // Fast 工具栏按钮已移除 → trigger 上用闪电标出当前是否 Fast(模型支持 + 已开启时)。
  // 支持性按「当前生效来源」现查 per-provider 条目;无法解析来源(flat / device-link 退化)时
  // 回退拍平值,避免误隐藏闪电。
  const triggerActiveProvider =
    actualRoute && routeProvider
      ? routeProvider
      : activeSourceId
        ? findProviderForAgent(providers, activeSourceId, currentAgentKind)
        : undefined;
  // trigger 图标的统一规则:当前 (来源, 模型) 条目的 icon(AI Gateway / 目录设定)优先,
  // 缺省回落来源供应商标 —— 与列表行、手机版同一套口径(ModelIconMark)。
  const triggerModelIcon =
    triggerActiveProvider && currentAgentKind
      ? getModel(triggerActiveProvider, modelId, currentAgentKind)?.icon
      : undefined;
  const disconnectedProvider = currentProviderId
    ? findProviderForAgent(providers, currentProviderId, currentAgentKind)
    : undefined;
  const disconnectedModelIcon =
    disconnectedProvider && currentAgentKind
      ? getModel(disconnectedProvider, modelId, currentAgentKind)?.icon
      : undefined;
  const triggerFastSupported =
    triggerActiveProvider && currentAgentKind
      ? modelSupportsFastMode(triggerActiveProvider, modelId, currentAgentKind)
      : !!currentModel?.supportsFastMode;
  const triggerFastOn = fastMode === true && triggerFastSupported;
  // 已建任务的断开态保留模型身份；菜单同时提供重新连接与改选其他来源。
  const showSourceDisconnected = !noSource && sourceDisconnected && !!currentProviderId;
  // A connected provider lacking this model is unavailable, not signed out.
  const selectedSourceUnavailable = showSourceDisconnected && disconnectedProvider?.connected === true &&
    !!currentAgentKind && chatEligibleSourcesForModel([disconnectedProvider], modelId, currentAgentKind, { includeDisabled: true }).length === 0;
  const sourceIssueLabel = t(selectedSourceUnavailable
    ? 'newChat.modelSelector.source.unavailable'
    : 'newChat.modelSelector.source.disconnected');
  const baseAriaLabel = noSource
    ? t('newChat.modelSelector.source.connect')
    : showSourceDisconnected
      ? `${sourceIssueLabel}: ${displayIdentityLabel}`
      : agentIdentity?.state === 'pending' && agentName
        ? effortLabel
          ? t('newChat.modelSelector.trigger.pendingAriaWithEffort', {
              agent: agentName,
              model: displayLabel,
              effort: effortLabel,
            })
          : t('newChat.modelSelector.trigger.pendingAria', {
              agent: agentName,
              model: displayLabel,
            })
        : effortLabel
          ? t('newChat.modelSelector.trigger.ariaWithEffort', {
              model: displayIdentityLabel,
              effort: effortLabel,
            })
          : t('newChat.modelSelector.trigger.aria', { model: displayIdentityLabel });
  // compact 会隐藏断连状态文字；原生 title 仍需保留同一状态，避免鼠标用户悬停
  // 错误图标时只看到模型名、无法判断发送为何被阻断。
  const describeSelection = (selection: ComposerSelectionProfile): string => {
    const provider = modelDisplayProvider(providers, selection.providerId, selection.model, selection.agentKind, true);
    const model = findCatalogModel(provider, selection.model, selection.agentKind);
    const selectionKey = JSON.stringify([deviceId ?? null, selection.providerId, selection.agentKind, selection.model]);
    const name = selectionKey === labelKey ? modelName : model?.name;
    const vendor = selection.agentKind === 'claude-code' ? 'Claude Code' : selection.agentKind === 'pi' ? 'Pi' : 'Codex';
    return [vendor, name ?? t('newChat.modelSelector.trigger.placeholder'), provider ? providerDisplayName(provider, t) : selection.providerId,
      selection.effort ? modelEffortLabel(t, model, selection.effort) : null,
      selection.fastMode ? t('newChat.modelSelector.meta.fastBadge') : null].filter(Boolean).join(' · ');
  };
  const pendingSelectionTitle = currentSelection && agentIdentity?.state === 'pending' && currentAgentKind
    ? t('newChat.modelSelector.trigger.currentAndNext', {
        current: describeSelection(currentSelection),
        next: describeSelection({ agentKind: currentAgentKind, model: modelId, providerId: currentProviderId ?? null, effort: showEffort ? effort : null, fastMode: triggerFastOn }),
      })
    : null;
  const triggerTitle = pendingSelectionTitle
    ? `${pendingSelectionTitle}${showSourceDisconnected ? ` · ${sourceIssueLabel}` : ''}`
    : showSourceDisconnected ? baseAriaLabel : displayIdentityLabel;
  // 多实例同屏(IM 目录偏好)时前置「字段名 · 行别名」,读屏才能区分行与行。
  const accessibleLabel = pendingSelectionTitle ? triggerTitle : baseAriaLabel;
  const ariaLabel = ariaContext ? `${ariaContext}:${accessibleLabel}` : accessibleLabel;
  const isBudget = modelId.startsWith('codex/');
  const isFieldTrigger = triggerVariant === 'field';
  const isCreateAgentVariant = visualVariant === 'create-agent';
  // compact 是 composer 容器宽度状态，不是 create-agent 的视觉私有状态。
  // 正常会话在侧栏 + 浏览器 split-pane 下也必须让长模型名承担收缩。
  const isCompactToolbar = compactToolbar && !isFieldTrigger;
  const isUltraCompactToolbar = ultraCompactToolbar && isCompactToolbar;
  // ── composer pill 的引擎小标(model-selector-unified §1.1)─────────────────────
  // 传了 engineMarkVendor 就走新形态:harness 名字文本让位给尾部的一枚 mark,和深度档字
  // 紧挨着收尾(与面板行右侧三元组同构)。没传的入口一个像素都不变。
  const engineMarkOption = engineMarkVendor ? agentOptionOf(engineMarkVendor) : null;
  // 引擎小标 + 深度是 pill 的**定宽身份位**:窄工具条下也要留着,先让模型名截断
  // (Chris 2026-08-12 裁决)。只有 ultra-compact(整段文字都收起、只剩图标)才一并隐藏。
  const showTriggerTail = engineMarkOption ? !isUltraCompactToolbar : !isCompactToolbar;
  const engineMarkNode = engineMarkOption ? (
    // aria-hidden:引擎名已经在 button 的 aria-label / title 里(displayIdentityLabel 仍带
    // agentIdentityLabel),这里再念一遍是重复。data 属性供接线测试定位。
    <span
      data-composer-engine-mark={engineMarkVendor}
      className="flex shrink-0 items-center"
      aria-hidden="true"
    >
      <engineMarkOption.Mark
        size={isCreateAgentVariant ? 11 : dense ? 11 : 12}
        className={cn(
          'ml-1 shrink-0',
          isCreateAgentVariant
            ? 'text-[var(--create-agent-control-icon)]'
            : 'text-[var(--composer-pill-icon,#3C3F43)] dark:text-[var(--composer-pill-icon,#D9D9D9)]',
        )}
      />
    </span>
  ) : null;
  const agentIdentityPrefix =
    agentName &&
    !isCompactToolbar &&
    (!engineMarkOption || agentIdentity?.state === 'pending') ? (
      <>
        <span
          className={cn(
            'shrink-0 font-normal text-[var(--model-trigger-meta)]',
            isCreateAgentVariant ? 'text-12' : dense ? 'text-12' : 'text-13',
          )}
        >
          {agentName}
        </span>
        <span
          className={cn(
            'shrink-0 font-normal text-[var(--model-trigger-meta)]',
            isCreateAgentVariant ? 'text-12' : dense ? 'text-12' : 'text-13',
          )}
          aria-hidden="true"
        >
          ·
        </span>
      </>
    ) : null;
  // 保留 useMorphPopover 作用域开关(仅 composer 工具条 opt-in;settings/CreateWorker 用 Radix 回退),
  // 但去掉 !isCreateAgentVariant —— 新建对话框工具条也走脱身上浮 morph,与会话内统一(2026-07-22)。
  const morphEnabled = useMorphPopover && !isFieldTrigger;
  const budgetGradientStyle: CSSProperties | undefined = isBudget
    ? {
        background: 'var(--model-budget-gradient)',
        WebkitBackgroundClip: 'text',
        backgroundClip: 'text',
        color: 'transparent',
      }
    : undefined;

  const trigger = (
    <button
      type="button"
      disabled={switching || disabled}
      onClick={morphEnabled ? () => handleOpenChange(!openRef.current) : undefined}
      aria-expanded={open && !disabled}
      aria-haspopup="listbox"
      title={triggerTitle}
      className={cn(
        'flex min-w-0 max-w-full items-center gap-1 transition-colors',
        isFieldTrigger
          ? cn(
              // pill 而非 8px:DESIGN.md §4 Select & Dropdown 规定单行 select trigger 同单行输入,胶囊形。
              'w-full rounded-full border border-[var(--border-default)] bg-[var(--settings-input-bg)] px-3',
              dense ? 'h-9' : 'h-10',
              'hover:bg-[var(--surface-hover-soft)]',
            )
          : cn(
              'rounded-full',
              // 裸态工具条(2026-07-22 用户定稿):默认无框,hover 才浮现胶囊外框。
              // create-agent(新建对话框)与会话内共用同一套裸态,不再分叉 —— 静息/hover 逐字一致。
              'h-[30px] max-w-full shrink overflow-hidden px-2.5',
              // 让相邻工具的 min-width 决定何时截断模型名。
              isUltraCompactToolbar ? 'min-w-[64px]' : 'min-w-[72px]',
              'border border-transparent bg-transparent',
              'hover:border-[var(--border-default)] hover:bg-[var(--composer-pill-bg,#FCFCFC)] dark:hover:bg-[var(--composer-pill-bg,#393838)]',
            ),
        // device-link 远程切换 in-flight:置灰 + 禁用点击(复用本文件 disabled 行的 opacity-50 习惯)。
        (switching || disabled) && 'pointer-events-none opacity-50',
      )}
      aria-label={ariaLabel}
    >
      {agentIdentity?.state === 'pending' && (
        <Clock3 size={dense ? 11 : 12} data-model-selection-pending aria-hidden className="shrink-0 text-[var(--model-trigger-meta)]" />
      )}
      {noSource ? (
        <>
          <PlugZap
            size={isCreateAgentVariant ? 11 : 13}
            className={cn(
              'mr-0.5 shrink-0',
              isCreateAgentVariant
                ? 'text-[var(--create-agent-control-icon)]'
                : 'text-[var(--text-primary)]',
            )}
          />
          <span
            className={cn(
              'min-w-0 font-medium',
              isCreateAgentVariant
                ? 'text-[var(--create-agent-control-text)]'
                : 'text-[var(--text-primary)]',
              cn('truncate', isFieldTrigger ? 'max-w-[260px]' : ''),
              isCreateAgentVariant ? 'text-12' : dense ? 'text-12' : 'text-13',
            )}
          >
            {t('newChat.modelSelector.source.connect')}
          </span>
        </>
      ) : showSourceDisconnected && currentProviderId ? (
        // 选中来源已断开:显示**真实来源**(currentProviderId)而非 activeSourceId 的默认回落
        // ——回落图标会让用户以为在用默认来源,而发送实际按 DB 里的断开来源走(no_oauth 事故)。
        // 错误态用语义豁免 error token(规则 16);trigger 保持可点击,下拉换源即恢复。
        <>
          <ModelIconMark
            icon={disconnectedModelIcon}
            providerId={currentProviderId}
            name={disconnectedProvider?.name}
            routing={disconnectedProvider?.routing}
            logoKind={disconnectedProvider?.logoKind}
            colorClass="text-[var(--error-fg)]"
          />
          {agentIdentityPrefix}
          <span
            className={cn(
              'min-w-0 font-normal text-[var(--text-primary)]',
              isFieldTrigger
                      ? 'max-w-[260px] truncate'
                      : 'truncate',
              isCreateAgentVariant ? 'text-12' : dense ? 'text-12' : 'text-13',
            )}
          >
            {displayLabel}
          </span>
          {/* 来源断开是**来源**的事,引擎身份位照常保留(规格 §1.2:引擎可见性靠一致的
              结构位,不靠出错才显示)。 */}
          {showTriggerTail && engineMarkNode}
          {selectedSourceUnavailable ? <CircleAlert size={dense ? 11 : 12} className="ml-0.5 shrink-0 text-[var(--error-fg)]" aria-hidden /> : <Unplug
            size={dense ? 11 : 12}
            className="ml-0.5 shrink-0 text-[var(--error-fg)]"
            aria-hidden
          />}
          {!isCompactToolbar && (
            <span
              className={cn(
                'shrink-0 font-medium text-[var(--error-fg)]',
                dense ? 'text-11' : 'text-12',
              )}
            >
              {sourceIssueLabel}
            </span>
          )}
        </>
      ) : (
        <>
          {!currentModel && remoteModelLoading && (
            <span className="inline-flex shrink-0 animate-spinner text-[var(--text-tertiary)] motion-reduce:animate-none">
              <Loader2 size={dense ? 12 : 13} />
            </span>
          )}
          {!currentModel && remoteModelLoadFailed && (
            <CircleAlert size={dense ? 12 : 13} className="shrink-0 text-[var(--error-fg)]" />
          )}
          {/* 图标统一规则:模型条目 icon(AI Gateway / 目录设定)优先、缺省回落
              当前真正路由的来源标(activeSourceId)——客户端不按 model id 猜厂牌。 */}
          {activeSourceId ? (
            <ModelIconMark
              icon={triggerModelIcon}
              providerId={activeSourceId}
              name={triggerActiveProvider?.name}
              routing={triggerActiveProvider?.routing}
              logoKind={triggerActiveProvider?.logoKind}
              colorClass={
                isCreateAgentVariant ? 'text-[var(--create-agent-control-icon)]' : undefined
              }
            />
          ) : null}
          {agentIdentityPrefix}
          <span
            className={cn(
              'min-w-0 font-normal',
              isFieldTrigger
                      ? 'max-w-[260px] truncate'
                      : 'truncate',
              !isBudget &&
                (isCreateAgentVariant
                  ? 'text-[var(--create-agent-control-text)]'
                  : 'text-[var(--text-primary)]'),
              isCreateAgentVariant ? 'text-12' : dense ? 'text-12' : 'text-13',
            )}
            style={budgetGradientStyle}
          >
            {displayLabel}
          </span>
          {/* 引擎小标 + 深度 = pill 的收尾身份组(新形态,见 engineMarkVendor)。
              旧形态没有 mark,深度前保留「·」分隔;有 mark 时图标本身就是分隔,再加点
              会读成「模型 · 引擎 · 深度」三段。 */}
          {showTriggerTail && engineMarkNode}
          {effortLabel && showTriggerTail && (
            <>
              {/* 固定表单入口尾部没有引擎 mark 作视觉分隔时,
                  深度前补「·」—— 否则「名字 深度」贴着读会粘成一个词。 */}
              {!engineMarkOption && (
                <span
                  className={cn(
                    'shrink-0 font-normal',
                    isCreateAgentVariant
                      ? 'text-[var(--create-agent-control-text)]'
                      : 'text-[var(--model-trigger-meta)]',
                    isCreateAgentVariant
                      ? 'shrink-0 text-12'
                      : dense
                        ? 'shrink-0 text-12'
                        : 'shrink-0 text-13',
                  )}
                  aria-hidden="true"
                >
                  ·
                </span>
              )}
              <span
                className={cn(
                  'min-w-0 font-normal',
                  isCreateAgentVariant
                    ? 'text-[var(--create-agent-control-text)]'
                    : 'text-[var(--text-primary)]',
                  engineMarkOption
                    ? 'shrink-0 whitespace-nowrap'
                    : isCreateAgentVariant
                      ? 'truncate'
                      : isFieldTrigger
                        ? 'max-w-[120px] truncate'
                        : 'shrink-0 whitespace-nowrap',
                  isCreateAgentVariant ? 'text-12' : dense ? 'text-12' : 'text-13',
                )}
              >
                {effortLabel}
              </span>
            </>
          )}
          {triggerFastOn && showTriggerTail && (
            <Zap
              size={isCreateAgentVariant ? 11 : dense ? 12 : 13}
              className={cn(
                'ml-0.5 shrink-0',
                isCreateAgentVariant
                  ? 'text-[var(--create-agent-control-icon)]'
                  : 'text-[var(--composer-pill-icon,#3C3F43)] dark:text-[var(--composer-pill-icon,#D9D9D9)]',
              )}
              aria-label={t('newChat.modelSelector.meta.fastBadge')}
            />
          )}
          {currentModel && remoteModelLoading && (
            <span className="ml-0.5 inline-flex shrink-0 animate-spinner text-[var(--text-tertiary)] motion-reduce:animate-none">
              <Loader2 size={dense ? 11 : 12} />
            </span>
          )}
          {currentModel && remoteModelLoadFailed && (
            <CircleAlert
              size={dense ? 11 : 12}
              className="ml-0.5 shrink-0 text-[var(--error-fg)]"
            />
          )}
        </>
      )}
      <ChevronDown
        size={isCreateAgentVariant ? 8 : dense ? 13 : 14}
        className={cn(
          'shrink-0',
          isCreateAgentVariant
            ? 'text-[var(--create-agent-control-icon)]'
            : 'text-[var(--composer-pill-icon,#3C3F43)] dark:text-[var(--composer-pill-icon,#D9D9D9)]' /* spec 2026-07-17, token by 一哥 */,
          isFieldTrigger && 'ml-auto',
        )}
      />
    </button>
  );

  // 切换事务在途(disabled / keepOpenForAgentConfirmation)期间面板保持打开、只置灰,
  // 不随 disabled 收起(75a543758:否则改思维 / 点引擎胶囊时面板闪关)。
  const panelOpen = open || keepOpenForAgentConfirmation;
  // 每次打开都是一块新面板(搜索词、展开的行选项从零开始)。MorphPopover / Radix 收合
  // 动画期间内容还挂着,动画没播完就再次打开会复用上一次的内容 —— 旧搜索词会把新列表
  // 过滤得只剩一两个模型,切过引擎后看起来就像目录残缺。按打开次数给内容换 key。
  const [panelSession, setPanelSession] = useState({ open: panelOpen, id: 0 });
  if (panelSession.open !== panelOpen) {
    setPanelSession({ open: panelOpen, id: panelOpen ? panelSession.id + 1 : panelSession.id });
  }

  const content = (
    <>
      {showSourceDisconnected && onReconnectSource && !deviceId && (
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border-default)] px-3 py-2" role="status">
          <span className="min-w-0 truncate text-12 text-[var(--text-secondary)]">
            {disconnectedProvider ? providerDisplayName(disconnectedProvider, t) : currentProviderId} · {sourceIssueLabel}
          </span>
          <button type="button" className="shrink-0 text-12 text-[var(--text-primary)] hover:underline" onClick={() => { setOpenWithoutAutoRefresh(false); onReconnectSource(); }}>
            {t(selectedSourceUnavailable ? 'newChat.modelSelector.source.manage' : 'newChat.modelSelector.source.reconnect')}
          </button>
        </div>
      )}
    <ModelSelectorContentView
      key={panelSession.id}
      modelId={modelId}
      effort={effort}
      onModelChange={onModelChange}
      onEffortChange={onEffortChange}
      fastMode={fastMode}
      onFastModeChange={onFastModeChange}
      modelMemory={modelMemory}
      vendorKey={vendorKey}
      deviceId={deviceId}
      providersOverride={providersOverride}
      capabilitiesOverride={capabilitiesOverride}
      excludeSubscriptionDirect={excludeSubscriptionDirect}
      excludeChatBridgedCodex={excludeChatBridgedCodex}
      onDismiss={() => setOpenWithoutAutoRefresh(false)}
      actualRoute={actualRoute}
      maxVisibleModelRows={maxVisibleModelRows}
      currentProviderId={currentProviderId}
      onProviderChange={onProviderChange}
      onNavigateToProviders={onNavigateToProviders}
      configurationEnabled={configurationEnabled}
      unifiedPanel={unifiedPanel}
      sessionEngineFilter={contentSessionEngineFilter}
      unifiedAgents={unifiedAgents}
      selectedFavoriteUid={selectedFavoriteUid}
      onSessionFavoriteAnchorChange={onSessionFavoriteAnchorChange}
      onUnifiedSelect={onUnifiedSelect}
      reselectEmitsChange={reselectEmitsChange}
      fluidWidth={isFieldTrigger}
      agentSwitch={contentAgentSwitch}
      discoveringModels={showDiscoveryPending && discovery.pending}
      interactionDisabled={switching || disabled}
      gatewayPricing={gatewayPricing}
      referencePricing={referencePricing}
      followSession={
        fallbackOption
          ? {
              active: fallbackOption.active,
              label: fallbackOption.label,
              onFollow: fallbackOption.onSelect,
            }
          : undefined
      }
    />
    </>
  );

  if (morphEnabled) {
    return (
      <MorphPopover
        open={open || keepOpenForAgentConfirmation}
        onOpenChange={handleOpenChange}
        side={popoverSide}
        align="end"
        // flex-col + min-h-0:morph 外层按可用空间钳了显式高度,但内容包装本身
        // height:auto + max-h-full 对子元素来说不是"确定高度",百分比钳制解析不出 ——
        // 面板列比可用空间高时被 overflow-hidden 裁掉底部(2026-08-13 实测:最后一行
        // 与 footer 缺一截)。改成弹性列后 flex 布局用 max-height 钳出的容器主轴尺寸
        // 收缩子项(min-h-0 链),列表在自己内部滚动,搜索行与 footer 完整露出。
        wrapperClassName="min-w-0 max-w-full shrink"
        panelClassName="flex min-h-0 flex-col p-0"
        // 宽度只进不退(2026-08-14 实测反馈):rail 筛选把内容变窄时面板宽度回缩,
        // rail 图标在指针底下移位。高度照常双向跟随(底边锚定向上收)。
        stickyWidth
        panelAriaLabel={ariaLabel}
        trigger={trigger}
      >
        {content}
      </MorphPopover>
    );
  }

  return (
    <Popover
      open={open || keepOpenForAgentConfirmation}
      onOpenChange={handleOpenChange}
    >
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent
        side={popoverSide}
        align="end"
        sideOffset={4}
        collisionPadding={8}
        className={cn(
          // field 形态面板宽度绑定 trigger(DESIGN.md §4 Select & Dropdown 宽度铁则,
          // 与隔壁权限字段同规则),且压掉共享 PopoverContent 的 shadow-md(§4 面板无
          // 阴影);toolbar 等非 field 的 Radix 分支维持既有视觉不动。
          isFieldTrigger ? 'w-[var(--radix-popover-trigger-width)] shadow-none' : 'w-auto',
          'overflow-hidden rounded-[12px] p-0',
          'bg-[var(--model-dropdown-bg)]',
          'border border-[var(--model-dropdown-border)]',
        )}
      >
        {content}
      </PopoverContent>
    </Popover>
  );
}
