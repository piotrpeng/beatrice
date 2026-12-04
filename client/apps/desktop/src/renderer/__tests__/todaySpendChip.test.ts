/**
 * TodaySpendChip source-level contract tests.
 *
 * The component itself depends on Electron globals and renderer hooks, so this
 * pins the small routing contract in the Node vitest environment.
 */
// Modified by the Kwork project.

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { TFunction } from 'i18next';
import {
  buildClaudeUsageCard,
  buildCodexUsageCard,
  buildXaiUsageCard,
} from '../components/status/usageCardModel';

const compact = (value: string) => value.replace(/\s+/g, '');
const sourcePath = resolve(__dirname, '..', 'components', 'status', 'TodaySpendChip.tsx');
const quotaHoverCardPath = resolve(__dirname, '..', 'components', 'status', 'QuotaHoverCard.tsx');
const usageCardModelPath = resolve(__dirname, '..', 'components', 'status', 'usageCardModel.ts');
const preloadPath = resolve(__dirname, '..', '..', 'preload', 'preload.ts');
const rendererTypesPath = resolve(__dirname, '..', 'vite-env.d.ts');
// Windows CRLF 检出下 \n 字面量断言会失配,统一归一化成 LF 再断言。
const source = readFileSync(sourcePath, 'utf8').replace(/\r\n/g, '\n');
const quotaHoverCardSource = readFileSync(quotaHoverCardPath, 'utf8').replace(/\r\n/g, '\n');
const usageCardModelSource = readFileSync(usageCardModelPath, 'utf8').replace(/\r\n/g, '\n');
const preloadSource = readFileSync(preloadPath, 'utf8').replace(/\r\n/g, '\n');
const rendererTypesSource = readFileSync(rendererTypesPath, 'utf8').replace(/\r\n/g, '\n');
const localeSources = ['en', 'zh-CN', 'zh-TW', 'ja', 'ko'].map((locale) =>
  readFileSync(resolve(__dirname, '..', 'i18n', 'locales', locale, 'common.json'), 'utf8').replace(
    /\r\n/g,
    '\n',
  ),
);

describe('TodaySpendChip dashboard routing', () => {
  it('keeps the latest user-round total separate while aggregating token/model details', () => {
    expect(compact(source)).toContain(compact('message.userTurnMoney?.amount'));
    expect(compact(source)).toContain(compact('const userTurnCostUsd ='));
    expect(compact(source)).toContain(compact('? { money: userTurnMoney }'));
    expect(compact(source)).toContain(
      compact('isUserTurnTotal: Boolean(userTurnMoney || userTurnCostUsd != null)'),
    );
    // 标题文案(「最近一轮」)已收进 QuotaHoverCard 的 TurnUsageSection,只按
    // isUserTurnTotal 布尔值决定是否渲染,不再区分 userTurn/segment 两套 title key。
    expect(compact(quotaHoverCardSource)).toContain(compact("t('quotaCard.latestMessageTitle')"));
    expect(compact(source)).toContain(compact('isUserTurnTotal: summary.isUserTurnTotal'));
    expect(compact(source)).toContain(
      compact('aggregateAssistantTurnUsageDetails(messages, message.clientId)'),
    );
    expect(compact(source)).toContain(compact('summary.money'));
    expect(compact(source)).not.toContain(compact('segmentMoney: message.turnMoney'));
    expect(compact(source)).not.toContain(compact('segmentCostUsd: message.turnCostUsd'));
    expect(compact(source)).toContain(compact('inputTokensText: formatCompactTokens(details.inputTokens)'));
    expect(compact(source)).toContain(compact('outputTokensText: formatCompactTokens(details.outputTokens)'));
  });

  it('routes Codex/CC/Pi subscription providers to their account usage pages, keeps gateway routes local, and suppresses AWB shared-quota dashboards', () => {
    expect(compact(source)).toContain(compact('https://chatgpt.com/codex/settings/usage'));
    expect(compact(source)).toContain(compact('https://accounts.x.ai'));
    expect(compact(source)).toContain(compact('https://claude.ai/settings/usage'));
    // 网关 / 托管账号 / AWB 节点共享订阅这一路 URL 落到 null(点击无跳转);
    // 本机三路指向各自公开看板。AWB 不跳 claude.ai / chatgpt.com,避免打开操作者自己的号。
    expect(source).toMatch(
      /isDeviceLinkRemote \|\| isAwbClaudeSubscriptionForm \|\| isAwbCodexSession\s*\?\s*null\s*:\s*usesXaiQuotaForm\s*\?\s*XAI_ACCOUNT_URL\s*:\s*isCodexOauth \|\| isChatgptBridge\s*\?\s*CODEX_USAGE_DASHBOARD_URL\s*:\s*isLocalClaudeSubscription\s*\?\s*CLAUDE_USAGE_DASHBOARD_URL\s*:\s*null/,
    );
    expect(compact(source)).toContain(compact('todaySpend.openCodexUsage'));
    expect(compact(source)).toContain(compact('todaySpend.openXaiUsage'));
    expect(compact(source)).toContain(compact('todaySpend.openClaudeUsage'));
    // 只有实际 Gateway 会话读取 Model Access quota；自定义供应商只保留本会话统计。
    expect(compact(source)).toContain(
      compact('const usesGatewayQuota = isClaudeGateway || isCodexGateway || isPiGateway;'),
    );
    expect(compact(source)).toContain(compact('useClaudeAccountUsage(usesGatewayQuota)'));
  });

  it('treats CC/Pi chatgpt/ and xai/ bridge sessions as subscription usage', () => {
    expect(compact(source)).toContain(compact('modelId.startsWith(CHATGPT_MODEL_PREFIX)'));
    expect(compact(source)).toContain(compact('modelId.startsWith(XAI_MODEL_PREFIX)'));
    expect(compact(source)).toContain(compact("(vendorKey === 'cc' || vendorKey === 'pi')"));
    expect(compact(source)).toContain(compact("providerId === 'openai'"));
    expect(compact(source)).toContain(compact("providerId === 'xai'"));
    expect(compact(source)).toContain(compact('const isSubscriptionBridge = isChatgptBridge || isXaiBridge;'));
    expect(compact(source)).toContain(compact('useClaudeAccountUsage(usesGatewayQuota)'));
    // gateway quota 对订阅 bridge 会话关闭;device-link 远程同样不读本机网关配额
    expect(compact(source)).toContain(compact('&& !isDeviceLinkRemote'));
    // chatgpt bridge 复用 codex 订阅 chip 形态;xai bridge / codex xai model 走价值估算 + 尽力限流卡片
    expect(compact(source)).toContain(compact('const usesCodexQuotaForm = isCodexOauth || isChatgptBridge;'));
    expect(compact(source)).toContain(compact('const usesXaiQuotaForm = isCodexXaiProvider || isXaiBridge;'));
    expect(compact(source)).toContain(compact('buildXaiUsageCard(xaiRateLimit, t)'));
    // 远程会话(SSH / device-link)抑制本机 xAI 限流快照读取
    expect(compact(source)).toContain(compact('useXaiRateLimit(usesXaiQuotaForm && !isAnyRemoteSession)'));
    // xAI 无订阅数据源时的空态文案由 usageCardModel.buildXaiUsageCard 负责(见下方
    // "shared usage-card provider projections" 用例),不在这里重复断言。
    // bridge 形态优先于 Claude 订阅形态(model 前缀决定实际消耗的额度);device-link 远程不读本机订阅余量
    expect(compact(source)).toContain(
      compact('isLocalClaudeSubscription && !isSubscriptionBridge && !isDeviceLinkRemote'),
    );
  });

  it('treats codex/ budget models + explicit XD selection as API usage on an oauth-bearer spawn', () => {
    expect(compact(source)).toContain(compact("modelId.startsWith('codex/')"));
    expect(compact(source)).toContain(compact("codexAuthInjection === 'oauth-bearer'"));
    expect(compact(source)).toContain(compact("vendorKey === 'codex' && !isCodexXaiProvider"));
    expect(compact(source)).toContain(compact('isRemoteCodexSession ||'));
    expect(compact(source)).toContain(compact("(providerId == null || providerId === 'openai')"));
    expect(compact(source)).toContain(compact('modelId.startsWith(XAI_MODEL_PREFIX)'));
    expect(compact(source)).toContain(compact("providerId === 'xai'"));
    expect(compact(source)).toContain(compact('const isCodexSubscription = isCodexOauth || isCodexXaiProvider;'));
    expect(compact(source)).toContain(compact("const isCodexApi = vendorKey === 'codex' && !isCodexSubscription"));
    expect(compact(source)).not.toContain(compact("codexAuthState.authSource === 'oauth'"));
  });

  it('renders device-link remote sessions data-driven without local-account classification', () => {
    // device-link 远程会话:计费形态事实在被控端,本机 route 观察 / 账号状态一律不用。
    expect(compact(source)).toContain(compact('const isDeviceLinkRemote = Boolean(deviceLinkDeviceId);'));
    // 本机 Codex runtime route 观察对 device-link 关闭(否则按控制端账号形态张冠李戴)
    expect(compact(source)).toContain(compact("enabled: vendorKey === 'codex' && !isDeviceLinkRemote,"));
    // Claude 默认路由观察(proxy 观察值 / OAuth / 网关 key 启发式)对 device-link 关闭
    expect(compact(source)).toContain(
      compact("vendorKey === 'cc' && !isRemoteClaudeSession && !isDeviceLinkRemote && providerId == null"),
    );
    // 订阅形态分类整体排除 device-link(专属分支接管渲染)
    expect(compact(source)).toContain(
      compact("(vendorKey === 'pi' && !remoteHostId && providerId === 'anthropic')"),
    );
    // 渲染走专属分支:估算价值 / 累计 cost 有哪个显哪个,不显示本机限额窗口
    expect(compact(source)).toContain(compact('if (isDeviceLinkRemote) {'));
    // 看板链接对 device-link / AWB 节点共享订阅 / AWB Codex 都落 null
    // (额度属于被控端或节点账号,本机浏览器打开的是操作者自己的号)
    expect(source).toMatch(
      /isDeviceLinkRemote \|\| isAwbClaudeSubscriptionForm \|\| isAwbCodexSession\s*\?\s*null/,
    );
  });

  it('does not classify remote Codex sessions from the local runtime route unless the AWB catalog says subscription', () => {
    expect(compact(source)).toContain(compact('remoteHostId?: string | null'));
    // AWB 托管的 codex 例外:订阅还是网关是 Server 侧事实(catalog auth_mode),
    // 不能跟上游原生 SSH remote 一样"有 remoteHostId 就当订阅"。
    expect(source).toMatch(
      /const isRemoteCodexSession =\s*vendorKey === 'codex' &&\s*\(Boolean\(remoteHostId\) \|\| isAwbCodexSession\) &&\s*\(!isAwbCodexSession \|\| awbCodexUsesSubscription\);/,
    );
    // SSH(remoteHostId)与 device-link(deviceLinkDeviceId)远程会话都抑制本机账户快照读取
    expect(compact(source)).toContain(compact('deviceLinkDeviceId?: string | null'));
    expect(compact(source)).toContain(
      compact('const isAnyRemoteSession = Boolean(remoteHostId || deviceLinkDeviceId) || isAwbClaudeSession || isAwbCodexSession;'),
    );
    expect(compact(source)).toContain(
      compact(
        'const shouldReadLocalCodexAccountUsage = usesCodexQuotaForm && (!isAnyRemoteSession || isAwbCodexSession);',
      ),
    );
    // 按会话形态选配额槽: bridge → WHAM(openai-web)槽, CLI → app-server 槽,
    // 不跨槽回退(账号多限额桶互相污染, 2026-07-24 实报 bug)
    expect(compact(source)).toContain(compact("shouldReadLocalCodexAccountUsage ? 'codex' : undefined,"));
    expect(compact(source)).toContain(compact("isChatgptBridge ? 'openai-web' : 'app-server',"));
  });

  it('shows the shared mobile Codex reset-credit summary for local Desktop sessions only', () => {
    // 主进程已有 authoritative read;Desktop renderer 需补齐 preload + 类型链路。
    expect(compact(preloadSource)).toContain(
      compact('getCodexRateLimits: (): Promise<MobileCodexRateLimitsResult>'),
    );
    expect(compact(preloadSource)).toContain(compact("ipcRenderer.invoke('maker:usage:codex-rate-limits')"));
    expect(compact(rendererTypesSource)).toContain(compact('getCodexRateLimits: () => Promise<'));
    // 重置额度读的是本机 codex 登录的账号:只有本机会话读。AWB 会话烧的是平台订阅,
    // 真实 SSH remote host / device-link 烧的是对端账号,都不张冠李戴。
    expect(compact(source)).toContain(compact('const isAwbCodexSession ='));
    expect(compact(source)).toContain(
      compact("vendorKey === 'codex' && isAwbBackedSession(workingDir, remoteHostId, deviceLinkDeviceId)"),
    );
    expect(compact(source)).toContain(
      compact('useCodexRateLimits(isCodexOauth && !isAnyRemoteSession,'),
    );
    // 复用 Mobile 的中性汇总字段；Desktop 按当前界面语言渲染 label / 次数 / 本地时间。
    expect(compact(source)).toContain(compact('summarizeCodexRateLimitReset'));
    // 复用 chip 现有 tick 时间基准,跨日时本地时间文案会重新格式化。
    expect(compact(source)).toContain(compact('summarizeCodexRateLimitReset(codexRateLimits, windowLabelNowMs)'));
    // 2026-09 起重置额度明细收进 usageCardModel.buildCodexUsageCard(结构化卡片 details),
    // 不再是 TodaySpendChip 自己拼的 tooltip 行;函数级行为见下方
    // "shared usage-card provider projections > preserves explicit zero reset credits" 用例。
    expect(compact(usageCardModelSource)).toContain(compact('resetSummary?.hasResetCreditCount'));
    expect(compact(usageCardModelSource)).toContain(compact('resetSummary?.earliestExpiryAt'));
    expect(compact(usageCardModelSource)).toContain(compact("t('todaySpend.codex.resetCreditsAvailableLine'"));
    expect(compact(usageCardModelSource)).toContain(compact("t('todaySpend.codex.resetCreditEarliestExpiryLine'"));
    expect(compact(source)).toContain(compact('i18n.resolvedLanguage ?? i18n.language'));
    expect(compact(usageCardModelSource)).not.toContain(compact('resetSummary?.resetRows'));
    for (const localeSource of localeSources) {
      expect(localeSource).toContain('"resetCreditsAvailableLine"');
      expect(localeSource).toContain('"resetCreditEarliestExpiryLine"');
    }
    // 长时间挂载时每次重新悬停都会刷新，首次瞬态失败与外部消费/授予不会永久陈旧。
    expect(compact(source)).toContain(compact('onMouseEnter={refreshCodexRateLimits}'));
  });

  it('keeps one route-independent session total while provider-specific quota details follow the current model', () => {
    expect(compact(source)).not.toContain(compact('CODEX_CREDIT_USD_RATE'));
    expect(compact(source)).not.toContain(compact('usdFormatted'));
    expect(compact(source)).not.toContain(compact('function getSessionCostSegment('));
    expect(compact(source)).toContain(compact('cost: DEFAULT_MONEY_PLACEHOLDER'));
    // 会话实际费用与价值估算都无条件读取；当前 provider 只影响配额窗口，
    // 不再决定“本对话”金额取哪一条链路。totalMoney 可能因旧版歧义估值口径归零，
    // 回退拼接 actualMoney / estimatedValueMoney 两个分量，不让累计价值消失。
    expect(source).toMatch(
      /useSessionUsageMoney\(sessionId, sessionInitialMoney, sessionInitialCostUsd\)/,
    );
    expect(compact(source)).toContain(
      compact("const sessionSegment = hasPositiveSessionTokens(sessionTokens) ? t('todaySpend.sessionTokensLabel',"),
    );
    expect(compact(source)).toContain(compact(': sessionUsage.totalMoney?.amount'));
    expect(compact(source)).toContain(
      compact("sessionUsage.totalMoney.kind === 'value-estimate'"),
    );
    expect(compact(source)).toContain(compact("t('todaySpend.tooltip.sessionUsed'"));
    expect(compact(source)).toContain(compact('function getCodexChipWindows('));
    expect(compact(source)).toContain(compact("'todaySpend.codex.windowSegment'"));
    expect(compact(source)).toContain(compact('if (sessionSegment) chipSegments.push(sessionSegment);'));
    expect(compact(source)).toContain(compact('buildCodexUsageCard('));
    // chip 主体 label 统一为距 reset 的剩余时长倒计时 (Claude / Codex 同一函数)
    expect(compact(source)).toContain(compact('function formatCompactTimeUntilReset('));
    expect(compact(source)).toContain(compact('function toCodexChipWindow('));
    expect(compact(source)).not.toContain(compact('todaySpend.codex.remainingSegment'));
    expect(compact(source)).not.toContain(compact('todaySpend.codex.sessionTokensSegment'));
    expect(compact(source)).not.toContain(compact('todaySpend.codex.creditsShort'));
  });

  it('formats gateway quota amounts with the gateway-native currency', () => {
    expect(compact(source)).toContain(
      compact('formatCompactMoney(gatewayMoney(claudeQuota.spend, claudeQuota.currency))'),
    );
    expect(compact(source)).toContain(
      compact('formatCompactMoney(gatewayMoney(claudeQuota.maxBudget, claudeQuota.currency))'),
    );
    expect(compact(source)).not.toContain(compact('formatCompactUsd(claudeQuota.'));
  });

  it('uses token and explicit empty-state fallbacks for Codex API sessions', () => {
    expect(compact(source)).toContain(
      compact('isCodexApi || isCodexSubscription || isSubscriptionBridge || isDeviceLinkRemote'),
    );
    expect(compact(source)).toContain(compact('function hasPositiveSessionTokens(sessionTokens: number | null)'));
    expect(compact(source)).toContain(compact('const codexApiEmptyState ='));
    expect(source.match(/getCodexApiEmptyState\(latestTurnUsage\)/g)).toHaveLength(1);
    expect(compact(source)).toContain(compact('todaySpend.codex.noUsageLabel'));
    expect(compact(source)).toContain(compact('todaySpend.codex.unavailableLabel'));
    expect(compact(source)).toContain(compact('todaySpend.codex.noUsageDetail'));
    expect(compact(source)).toContain(compact('todaySpend.codex.unavailableDetail'));
  });

  it('keeps Claude subscription details in the chip and card (plan B: follows current model), and re-sources them from the AWB node when local OAuth is unavailable', () => {
    // 方案 B: 第二栏跟随当前模型的 weekly_scoped 窗口, 匹配不到回退总周限
    expect(compact(source)).toContain(compact('function getClaudeChipWindows('));
    expect(compact(source)).toContain(compact('function resolveClaudeWeeklyWindow('));
    expect(compact(source)).toContain(compact('matchScopedWindowForModel(snapshot.scoped, modelId)'));
    // bridge 模型形态优先(不消耗 Claude 订阅额度),本机订阅余量 hook 对 bridge 关闭;
    // device-link 远程会话同样不读本机订阅余量。AWB 会话改读节点代查快照。
    expect(compact(source)).toContain(
      compact('isLocalClaudeSubscription && !isSubscriptionBridge && !isDeviceLinkRemote'),
    );
    expect(compact(source)).toContain(compact('useAwbClaudeSubscriptionUsage('));
    expect(compact(source)).toContain(compact('isAwbBackedSession(workingDir, remoteHostId, deviceLinkDeviceId)'));
    expect(compact(source)).toContain(compact('awbClaudeUsage.available'));
    expect(compact(source)).toContain(compact("t('quotaCard.sharedNodeNote')"));
    expect(compact(quotaHoverCardSource)).toContain(compact('data-testid="quota-shared-note"'));
    // 2026-09 统一用量卡片:配额、网关、会话合计一律经 usageCardModel 投影为
    // UsageCardAccount,由同一个 QuotaHoverCard 弹层渲染;不再有独立的纯文本 tooltip 分支。
    expect(compact(source)).toContain(compact('<QuotaHoverCard'));
    expect(compact(source)).toContain(compact('account={account}'));
    expect(compact(source)).toContain(compact('sessionUsage={quotaCardSessionUsage}'));
    expect(compact(source)).toContain(compact('turnUsage={quotaCardTurnUsage}'));
    expect(compact(source)).toContain(compact('buildClaudeUsageCard('));
    expect(compact(source)).toContain(compact("'todaySpend.claude.windowSegment'"));
    expect(compact(source)).toContain(compact("t('todaySpend.claude.modelWeeklyLabel'"));
    expect(compact(source)).toContain(compact('todaySpend.claude.weeklyLabel'));
    // chip 周限段: scoped 命中时倒计时前带模型名标注口径 (「Fable 7天 剩余 78%」)
    expect(compact(source)).toContain(
      compact('weekly.modelDisplayName ? `${weekly.modelDisplayName} ${countdown}` : countdown'),
    );
    expect(compact(source)).toContain(compact('if (sessionSegment) chipSegments.push(sessionSegment);'));
    // 告警判定是纯数据判定, 统一收在 shared/claudeSubscriptionUsage.ts (有直接单测:
    // main/usage/__tests__/claudeSubscriptionUsage.test.ts), 组件只消费, 不再本地重写。
    expect(compact(source)).toContain(compact('isClaudeSubscriptionRejected,'));
    expect(compact(source)).not.toContain(compact('function isClaudeSubscriptionAlerting('));
    expect(compact(source)).not.toContain(compact('function hasAlertingClaudeSessionWindow('));
    expect(compact(source)).toContain(compact('isClaudeUsageWindowAlerting(fiveHour)'));
    expect(compact(source)).toContain(compact('isClaudeUsageWindowAlerting(weekly.window)'));
    expect(source).toContain("t('todaySpend.claude.temporarilyLimited')");
    expect(compact(source)).toContain(compact('function interpolateRemaining('));
    // Claude 订阅 / bridge 订阅不读 gateway quota (不反映订阅花费); 默认路由 key reconcile
    // 完成前形态未定, 同样不放行网关 quota 读 (避免形态闪切)。这些前置条件收敛到
    // isClaudeGateway 里, 由 usesGatewayQuota 统一放行 quota 读取。
    expect(source).toMatch(
      /const isClaudeGateway =\s*vendorKey === 'cc' &&\s*!isAnyRemoteSession &&\s*!isSubscriptionBridge &&\s*!ccBillingFormPending/,
    );
    // 远端 Claude 会话不显示本机订阅余量; Server 托管会话(awb:// 与 ssh:// 项目)
    // 改读节点共享窗口。
    expect(compact(source)).toContain(
      compact("const isRemoteClaudeSession = vendorKey === 'cc' && (Boolean(remoteHostId) || isAwbClaudeSession);"),
    );
    expect(source).toMatch(
      /const isAwbClaudeSession =\s*vendorKey === 'cc' && isAwbBackedSession\(workingDir, remoteHostId, deviceLinkDeviceId\);/,
    );
    expect(localeSources.every((locale) => locale.includes('"sharedNodeNote"'))).toBe(true);
    // 订阅判定: 显式选 Anthropic; 默认路由优先用 proxy 观察到的会话生效路由
    // (spawn 凭证冻结, 活性重算会发散), 无观察值回落「无网关 key 且连了 Claude
    // OAuth」启发式 (新会话下一次 spawn 恰按当前凭证决定)
    expect(compact(source)).toContain(compact('useClaudeSessionRoute(sessionId, isDefaultRouteClaudeSession)'));
    expect(source).toMatch(
      /observedClaudeRoute != null\s*\?\s*observedClaudeRoute === 'subscription'\s*:\s*!gatewayKeyReconciling && !hasGatewayKey && claudeOAuthConnected === true/,
    );
    expect(compact(source)).toContain(
      compact('const { hasSavedKey: hasGatewayKey, isReconciling: gatewayKeyReconciling } = useApiKey()'),
    );
    expect(compact(source)).toContain(compact('useClaudeOAuthConnected(isDefaultRouteClaudeSession)'));
    // 无观察值且 key reconcile / OAuth 首查未完成时形态未定, 两侧 hook 都不启用
    // (避免形态闪切)
    expect(compact(source)).toContain(compact('observedClaudeRoute == null'));
    expect(compact(source)).toContain(
      compact('(gatewayKeyReconciling || (!hasGatewayKey && claudeOAuthConnected == null))'),
    );
    // AWB 节点共享 Claude 订阅 / Codex 订阅额度事实不能被 isAnyRemoteSession(remoteHostId='awb')
    // 一刀切挡在门外;卡片仍要构建出来。
    expect(compact(source)).toContain(compact('allowRemoteAccountCard'));
    expect(compact(source)).toContain(
      compact('isAwbClaudeSubscriptionForm || (isAwbCodexSession && usesCodexQuotaForm)'),
    );
  });

  it('labels the Codex chip windows by time until reset, tolerating OpenAI adjusting the window shape', () => {
    expect(compact(source)).toContain(compact('const DAY_MS = 24 * 60 * 60 * 1000'));
    // chip label = 紧凑倒计时 (天级向上取整, 与旧 getDaysUntilReset 口径一致; <1 天
    // 降到小时/分钟, 最后一分钟降到秒)
    expect(compact(source)).toContain(compact('Math.ceil(remainMs / DAY_MS)'));
    expect(compact(source)).toContain(compact('preferResetCountdown: true'));
    // 窗口构成不写死, 以上游接口返回为准 (OpenAI 会调整窗口策略, 如 2026-07 曾一度
    // 取消 5h 窗口): 窗口名由 windowMinutes/resetsAt 动态派生, primary/secondary
    // 兜底统一中性「限额」, 不猜 5h / 周等具体窗口名 (Claude 段的 '5h' 是 Anthropic
    // 订阅窗口, 不在此约束内)
    expect(compact(source)).not.toContain(compact("formatWindowLabel(snapshot.primary, '5h'"));
    expect(compact(source)).not.toContain(compact("t('todaySpend.codex.daysWindow', { days: 7 })"));
    expect(compact(source)).toContain(
      compact("formatWindowLabel(window, t('todaySpend.codex.limitWindow'), t, nowMs, {"),
    );
    expect(compact(source)).toContain(compact("t('todaySpend.codex.weekWindow')"));
  });

  it('ticks the reset countdown per second in the last minute and rolls remaining % up after a reset', () => {
    // 最后一分钟秒级倒计时: formatCompactTimeUntilReset 落到秒单位, tick 节奏由
    // computeCountdownTickDelayMs 决定 (setTimeout 链, 非固定 interval)
    expect(compact(source)).toContain(compact("t('todaySpend.unit.second')"));
    expect(compact(source)).toContain(compact('computeCountdownTickDelayMs(chipResetsAtMsList, Date.now())'));
    expect(compact(source)).toContain(compact('window.setTimeout('));
    expect(compact(source)).not.toContain(compact('window.setInterval('));
    // 重置滚动动画: chip 最多两个窗口段, 固定两个 slot 无条件调 hook (Rules of Hooks);
    // 剩余百分比经 useQuotaResetRollup 后再格式化 (重置时 0% → 100% 快速跳动)
    expect(compact(source)).toContain(
      compact('const rollupA = useQuotaResetRollup(windowSlotA === personalWindow ? null : windowSlotA);'),
    );
    expect(compact(source)).toContain(
      compact('const rollupB = useQuotaResetRollup(windowSlotB === personalWindow ? null : windowSlotB);'),
    );
    // 揭晓仪式: 重置滚动启动的上升沿放一次撒花 (QuotaResetConfetti, DESIGN §14.4
    // 第三类 sanctioned motion); 锚点 = 正在揭晓的窗口段元素(粒子沿整段文字宽度散布),
    // 兜底 chip 容器
    expect(compact(source)).toContain(compact("import { QuotaResetConfetti } from './QuotaResetConfetti';"));
    expect(compact(source)).toContain(compact('const key = quotaFullCelebrations.observe('));
    expect(compact(source)).toContain(compact('segmentElsRef.current[window.key] = el;'));
    expect(compact(source)).toContain(compact('?? chipRef.current;'));
    expect(compact(source)).toContain(compact('<QuotaResetConfetti'));
    expect(compact(source)).toContain(compact('onDone={() => setConfettiBurst(null)}'));
    expect(compact(source)).not.toContain(compact('card-status-done'));
    expect(compact(source)).toContain(compact('interface ChipWindowSegment extends ChipWindowSlot'));
    // 动画身份 key: 上游窗口策略变化 / 周限口径切换只重置基线, 不误触滚动
    expect(compact(source)).toContain(compact('`codex-${slotKey}:${window.windowMinutes ?? '));
    expect(compact(source)).toContain(compact("'claude-5h'"));
    expect(compact(source)).toContain(compact('claude-weekly:'));
    // 相同窗口也可能属于不同账号(AWB 节点切换共享订阅 / 本机切换登录账号):Claude 窗口
    // key 同样带上 accountFingerprint,切账号只重置动画基线,不误触撒花(与 Codex 的
    // accountId/source/limitId 同一条不变量)。
    expect(compact(source)).toContain(compact('snapshot.accountFingerprint ?? null'));
    // tick effect 依赖以值签名 memo 的 reset 时点列表, 动画帧不得重建定时器
    expect(compact(source)).toContain(compact('const resetsAtSignature = chipWindows'));
  });

  it('shows a suspense "resetting…" segment while waiting for the post-reset snapshot, and refreshes through the channel matching the visible quota slot', () => {
    // 悬念期: 倒计时归零、新快照未落地 → 段换成「重置中…」(呼吸省略号), 不再
    // 显示已失真的旧百分比; 新快照落地由重置滚动动画揭晓
    expect(compact(source)).toContain(compact('function isResetPending('));
    expect(compact(source)).toContain(compact('resetPending: isResetPending(resetsAtMs, nowMs)'));
    expect(compact(source)).toContain(compact('RESET_PENDING_MAX_MS,'));
    // 超时侧严格小于: 排在超时边界上的 tick 必须当场退出悬念, 含等号会再等一轮慢 tick
    expect(compact(source)).toContain(compact('&& nowMs - resetsAtMs < RESET_PENDING_MAX_MS'));
    expect(compact(source)).toContain(compact("'todaySpend.resetPendingSegment'"));
    // 省略号动画: HTML span + opacity (animate-pulse), 仅悬念期挂载 (动效红线);
    // motion-safe = 尊重 prefers-reduced-motion
    expect(compact(source)).toContain(compact('<span className="motion-safe:animate-pulse">…</span>'));
    expect(compact(source)).not.toContain(compact('"animate-pulse"'));
    // 悬念期催刷通道必须与 chip 显示的配额槽一致: bridge 形态催 WHAM; AWB 节点共享
    // Claude 订阅催节点代查(awbClaudeUsage.refresh);本机订阅催订阅端点; AWB Codex 订阅
    // 催节点代查(产品模式 getAccount 记进 app-server 槽); 本机 Codex CLI 形态显示
    // app-server 槽, 无空闲期催刷通道, 靠 turn 事件 / 悬念超时兜底
    expect(compact(source)).toContain(
      compact(
        'if (isChatgptBridge || (isAwbCodexSession && usesCodexQuotaForm)) {\n' +
          '      requestCodexAccountRefresh();\n' +
          '    } else if (isAwbClaudeSubscriptionForm && !usesCodexQuotaForm) {\n' +
          '      awbClaudeUsage.refresh();\n' +
          '    } else if (isLocalClaudeSubscription && !usesCodexQuotaForm) {\n' +
          '      requestClaudeSubscriptionRefresh();\n' +
          '    }',
      ),
    );
    expect(compact(source)).toContain(
      compact('const hasPendingResetWindow = chipWindows.some((window) => window.resetPending);'),
    );
  });

  it('no longer exposes the per-key (curApp) tooltip metric', () => {
    expect(compact(source)).not.toContain(compact('useTodaySpend'));
    // curApp / currentKeyTodaySpend 指标已于 2026-06-21 移除 (口径冗余 + key 取错桶)。
    // regression guard: 防止它被重新引入。
    expect(compact(source)).not.toContain(compact('currentKeyTodaySpend'));
    expect(compact(source)).not.toContain(compact("t('todaySpend.currentKeyLabel'"));
    expect(compact(source)).not.toContain(compact("t('todaySpend.tooltip.currentKeyUnavailable')"));
    expect(compact(source)).not.toContain(compact("'curApp'"));
  });
});

// Presentation contracts use real provider inputs instead of pinning helper names or JSX branches.
const t = ((key: string, values?: Record<string, unknown>) =>
  `${key}${values ? ':' + JSON.stringify(values) : ''}`) as TFunction;
const now = Date.UTC(2026, 8, 5);
describe('shared usage-card provider projections', () => {
  it.each(['free', 'plus', 'business', 'enterprise', 'custom_plan'])(
    'preserves ChatGPT plan %s without requiring quota windows',
    (planType) => {
      const card = buildCodexUsageCard({ planType }, null, t, now, 'en');
      expect(card.title).toBe('ChatGPT');
      expect(card.planLabel).toBe(
        planType
          .split('_')
          .map((part) => part[0].toUpperCase() + part.slice(1))
          .join(' '),
      );
      expect(card.windows).toEqual([]);
    },
  );

  it.each([
    ['prolite', 'Pro'],
    ['pro', 'Pro (More)'],
    ['promax', 'Pro (Max)'],
  ])('shows the Codex CLI label for %s', (planType, label) => {
    expect(buildCodexUsageCard({ planType }, null, t, now).planLabel).toBe(label);
  });

  it.each([
    [{ subscriptionType: 'pro', planDisplayName: 'Ultra' }, 'Ultra'],
    [{ subscriptionType: 'max', planTier: 'max_5x' }, 'Max 5×'],
    [{ subscriptionType: 'max', planDisplayName: 'Max', planTier: 'max_20x' }, 'Max 20×'],
    [{ subscriptionType: 'max' }, 'Max'],
    [{ subscriptionType: 'pro' }, 'Pro'],
    [{}, null],
  ])('shows the Claude CLI name or confirmed tier for %j', (snapshot, label) => {
    expect(buildClaudeUsageCard(snapshot, t).planLabel).toBe(label);
  });

  it('preserves explicit zero reset credits and localizes their expiry', () => {
    const card = buildCodexUsageCard(
      null,
      {
        rows: [],
        hasResetCreditCount: true,
        availableCount: 0,
        earliestExpiryAt: now / 1000 + 3600,
        canReset: false,
        shouldPrompt: false,
      },
      t,
      now,
      'en',
    );
    expect(card.details).toContain('todaySpend.codex.resetCreditsAvailableLine:{"count":0}');
    expect(
      card.details?.some((line) => line.startsWith('todaySpend.codex.resetCreditEarliestExpiryLine')),
    ).toBe(true);
  });

  it('does not label a thirty-day window as weekly', () => {
    const card = buildCodexUsageCard(
      { primary: { usedPercent: 1, windowMinutes: 43200 } },
      null,
      t,
      now,
    );
    expect(card.windows[0].title).toBe('todaySpend.codex.daysWindow:{"days":30}');
  });

  it('keeps native credits and balance status separate from quota exhaustion', () => {
    const card = buildCodexUsageCard(
      {
        credits: { balance: '1,234.50', hasCredits: false, unlimited: false },
        primary: { usedPercent: 20, windowMinutes: 90 },
        rateLimitReachedType: 'workspace_owner_credits_depleted',
      },
      null,
      t,
      now,
      'en',
    );
    expect(card.details).toContain('todaySpend.codex.creditsLine:{"credits":"1,234.50"}');
    expect(card.details).toContain('todaySpend.codex.balanceDepleted');
    expect(card.notices).toEqual([]);
    expect(card.windows[0].title).toBe('90m');
  });

  it('shows rate-limit reasons only when an observed window is exhausted', () => {
    const snapshot = { primary: { usedPercent: 50 }, rateLimitReachedType: 'rate_limit_reached' };
    expect(buildCodexUsageCard(snapshot, null, t, now).notices).toEqual([]);
    snapshot.primary.usedPercent = 100;
    expect(buildCodexUsageCard(snapshot, null, t, now).notices?.[0].tone).toBe('crit');
  });

  it('handles missing or malformed percentages without inventing zero quota', () => {
    const card = buildCodexUsageCard(
      { primary: { usedPercent: NaN }, secondary: { usedPercent: 12, windowMinutes: 300 } },
      null,
      t,
      now,
    );
    expect(card.windows).toHaveLength(1);
    expect(card.windows[0].window.utilization).toBe(12);
    expect(buildCodexUsageCard(null, null, t, now).emptyText).toBe('quotaCard.waiting');
  });

  it('shows the personal AWB quota window first, ahead of the node-wide subscription windows', () => {
    const card = buildClaudeUsageCard(
      {
        fiveHour: { utilization: 10 },
        subscriptionType: 'max',
      },
      t,
      null,
      { utilization: 40, used: 4000, limit: 10000, resetsAt: null },
    );
    expect(card.windows[0].key).toBe('my-quota');
    expect(card.windows[0].title).toBe('quotaCard.myQuotaLabel:{"remaining":"6.0k","limit":"10.0k"}');
    expect(card.windows[0].announcements).toEqual({
      crit: 'quotaCard.myQuotaRejected',
      warn: 'quotaCard.myQuotaWarning',
    });
    expect(card.windows[1].key).toBe('five-hour');
  });

  it('attaches the AWB shared-node note without local snapshots needing to know about it', () => {
    const card = buildClaudeUsageCard({ fiveHour: { utilization: 10 } }, t, '节点共享订阅');
    expect(card.note).toBe('节点共享订阅');
    expect(buildClaudeUsageCard(null, t).windows).toEqual([]);
  });

  it('reports xAI rate-limit remnants best-effort without a subscription data source', () => {
    const card = buildXaiUsageCard(
      { remainingRequests: 3, limitRequests: 10, remainingTokens: 1000, limitTokens: 5000, updatedAt: 1762000000000 },
      t,
    );
    expect(card.title).toBe('Grok');
    expect(card.windows).toEqual([]);
    expect(card.details).toEqual(
      expect.arrayContaining([
        'todaySpend.xai.requestsLine:{"remaining":"3","limit":"10"}',
        'todaySpend.xai.tokensLine:{"remaining":"1.0k","limit":"5.0k"}',
      ]),
    );
  });

  it('honestly reports no quota detail when xAI gives us nothing to show', () => {
    expect(buildXaiUsageCard(null, t).emptyText).toBe('todaySpend.xai.noQuotaDetail');
  });
});
