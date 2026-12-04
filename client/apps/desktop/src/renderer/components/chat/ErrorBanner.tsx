// Modified by the Kwork project.
import { isAccountUsageLimitReachedText } from '@cindy/maker-shared/error-redaction';
/**
 * ErrorBanner — 错误横幅 + Retry / Cancel
 * ---------------------------------------------------------------------------
 * 显示当前 session 的错误信息。
 * - Retry：只使用上层传入的 retryText。这里不能从 messages[] 里猜最后一条
 *          user，因为排队发送时 messages[] 里的 user 已经发给 agent 了；
 *          猜错会把已发送内容再次塞回队列。
 *          没有 retryText 时可由上层提供隐藏续跑入口，不猜测或重发旧消息。
 * - Cancel：调用 onCancel()，让上层把 error 状态清掉（仅关掉横幅，不撤回任何东西）。
 * - 远端 codex 401 / Missing bearer:识别为 auth.json 缺失,换上"同步登录态"按钮 +
 *   友好文案。点击同步成功后 Retry 按钮重新出现,用户自行点击重发。
 *   (auth 缺失场景 Retry 立刻重发等于撞同一个 401,所以同步前先把 Retry 隐藏。)
 * - Kwork 账号额度用完(shared/awbQuotaError):正文是 Server 原话(剥掉内部码),排着自动
 *   续跑时下面补一行「几点重置后 / 额度恢复后自动继续」;按钮「立即继续」/「取消自动继续」,
 *   不给普通 Retry,也不出订阅限流的提示和动作。
 */

import { codexRateLimitNotice } from '@/lib/codexRateLimitNotice';
import { useEffect, useRef, useState } from 'react';
import { isCodexResumeNotReadyProjectionError } from '@cindy/maker-shared/agent-input-projection';
import {
  ACCOUNT_ACCESS_DENIED_REASON,
  parseAgentErrorCode,
  parseQuotaRejection,
  requiresAgentErrorConfigurationChange,
} from '@cindy/maker-shared/error-redaction';
import { AlertCircle, Check, Split, Play, RotateCcw, RefreshCw, Timer, TimerOff, Wallet } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ErrorNotice } from '@/components/ui/error-notice';
import { useTranslation } from 'react-i18next';
import { toast } from '@/lib/toast';
import { Spinner } from '@/components/ui/spinner';
import { extractIpcError } from '@/utils/ipcError';
import { buildCodexSyncWarning } from '@/utils/codexAuthSync';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { useCodexRuntimeRoute } from '@/hooks/useCodexRuntimeRoute';
import { isChatGptConnectionConnected, useCodexAuth } from '@/hooks/useCodexAuth';
import {
  isCodexSessionExpiredError,
  useCodexSessionExpiredPrompt,
} from '@/hooks/useCodexSessionExpiredPrompt';
import { cn } from '@/lib/utils';
import { isAppInteractionLocked } from '@/lib/appInteractionLock';
import { isInvalidEncryptedContentError } from '@/utils/encryptedContentError';
import { isNetworkishErrorMessage, parseReconnectAttemptMessage } from '@/utils/networkError';
import { isOverloadErrorMessage, parseOverloadRetryProgress } from '@/utils/overloadError';
import { isStreamInterruptedErrorMessage } from '@/utils/streamInterruptError';
import { isQuotaExhaustedErrorMessage } from '@/utils/quotaError';
import { parseTerminalRateLimitRetryProgress } from '@/utils/rateLimitRetry';
import type { UsageLimitRecoveryHint } from '@/lib/usageLimitRecovery';
import { errorReasonI18nKeyFor } from './errorReasonI18n';
import { renderProviderErrorExplanation } from './ProviderErrorExplanation';
import {
  CLAUDE_GATEWAY_OPUS_PLAN_MISMATCH_REASON,
  CLAUDE_SUBSCRIPTION_OPUS_PLAN_MISMATCH_REASON,
} from '../../../shared/claudeGatewayError';
import { MODEL_UNAVAILABLE_REASON } from '../../../shared/modelUnavailableError';
import { AWB_QUOTA_EXCEEDED_REASON, isAwbQuotaError } from '../../../shared/awbQuotaError';
import { isPiImageInputUnsupportedError } from '../../../shared/inputError';
import type { ErrorDiagnosisSource } from '@/lib/errorDiagnosisPrompt';

interface ErrorBannerProps {
  error: string;
  /** terminal error 的稳定 reason key。'silent-stop-exhausted'(silent-stop 自动
   *  续跑额度耗尽)时隐藏 Retry、改显「继续」按钮(onSilentStopContinue)。 */
  errorReason?: string | null;
  retryText?: string | null;
  queuedSendRecovery?: boolean;
  onRetry: (text: string) => void;
  /** 已停止且有任务上下文，但无原始恢复记录：发送现有隐藏续跑指令。 */
  onContinueAfterError?: () => Promise<void>;
  onReconnectTurn?: () => Promise<void>;
  onCancel?: () => void;
  /** 仅当前可见且拥有键盘操作权的任务启用。 */
  dismissOnEscape?: boolean;
  /** silent-stop 耗尽横幅「继续」:清横幅 + 发隐藏续跑指令(见 makerChatStore)。 */
  onSilentStopContinue?: () => void;
  /** 账号用量限制：打开预填好的一次性 Automation，由用户确认后创建。 */
  onContinueAfterUsageReset?: () => void;
  /** 已识别的账号用量限制及恢复时间；用于替换上游 429 JSON 为可读提示。 */
  usageLimitRecovery?: UsageLimitRecoveryHint | null;
  /**
   * 本会话排着的 Kwork 额度自动续跑(sessions.awb_quota_resume_at):null / undefined =
   * 没排,0 = 没有重置时刻、等额度恢复,> 0 = 重置时刻(unix ms)。
   */
  awbQuotaResumeAt?: number | null;
  /**
   * Kwork 额度横幅「立即继续」(跑到一半被叫停):清掉排着的续跑并发一条「继续」。
   * 发送时被拒的那条消息根本没送到 agent,「立即继续」改为清掉排程后经 onRetry 重发原文,
   * 拿不到 retryText 就不出这个按钮。
   */
  onAwbQuotaContinueNow?: () => void;
  /** Kwork 额度横幅「取消自动继续」:只清掉排着的续跑。 */
  onAwbQuotaCancelAutoResume?: () => void;
  /** 当前 session 的 agent kind。codex 的 401 / Missing bearer 必须 hide Retry,
   *  否则 retry 撞同一个 in-memory auth retry-loop 产生重复失败 turn。 */
  agentKind?: 'cc' | 'codex' | 'pi';
  /** 当前 session 的远端 host id;非空 + agentKind='codex' + 非 AWB 会话时显
   *  「同步登录态」按钮。本地 codex 401 仍 hide Retry, 但只能提示用户去自己
   *  fix login (没有 sync 入口)。 */
  remoteHostId?: string;
  /** device-link 被控端设备 id。非空表示 turn 不在本机执行，本机认证恢复入口必须禁用。 */
  deviceLinkDeviceId?: string | null;
  /** 当前 session 是否跑在 Kwork Server 上(awb:// 或 ssh:// 项目均算,调用方按
   *  isAwbBackedSession 判定后传入)。AWB 的 codex 401 是平台凭证问题,既不能引导
   *  `codex login`(桌面没有可执行的登录动作),也不能给「同步登录态」按钮(那是把
   *  本机 auth.json 推给远端机器,AWB 凭证根本不在桌面)——两条现有 401 分支都不
   *  适用,必须单独判定走只说明状态的第三条分支。 */
  isAwbSession?: boolean;
  /** 当前 session 的 model id。用于判断 OpenAI/ChatGPT 连接来源及桥接模型。 */
  modelId?: string;
  /** 当前会话显式选择的模型来源。OpenAI 重连只能处理 openai / 无显式来源的历史会话；
   * 其它 provider 的 OAuth 错误必须留给对应来源处理。 */
  providerId?: string | null;
  /** XD Gateway 返回了误导性的 Claude Pro/Opus 套餐错误时，切到已连接的
   * Claude.ai 订阅来源并重试本轮。未连接 Anthropic 时不提供此操作。 */
  onSwitchToClaudeSubscription?: () => Promise<void>;
  /**
   * 打开「用量和计费」查看余额并充值。**只有在计费面对当前账号可见时**（cloud +
   * personal，判据 `canAccessBillingSettings`）父组件才传它 —— 判定留在有 Auth
   * 上下文的父组件里，横幅只负责「有出口就给出口」。为空即视为没有可跳的地方：
   * 此时余额不足的错误保持原样文案、不加按钮（加一个点不出结果的按钮比不加更糟）。
   */
  onViewBalance?: () => void;
  onOpenAutoReviewModelSettings?: () => void;
  /**
   * **产生这条错误的** provider(错误发生时刻的快照)。余额分类只认它,不认上面的
   * `providerId` —— providerId 是会话当前值,任务中途可切换并持久化:历史错误恢复
   * 或报错后切换 provider 时,用当前值会把别家的 insufficient_quota 误判成 Kwork AI
   * 余额不足(或反向丢失充值入口)。null/undefined = 来源不明,不启用余额分类。
   * live 路径由父组件在错误出现时刻快照;持久化路径读 error 行自带的 errorProviderId。
   */
  errorSourceProviderId?: string | null;
  silentEncryptedRetryEnabled?: boolean;
  onForkStripEncrypted?: () => void | Promise<void>;
  forkStripEncryptedRunning?: boolean;
  /** 展开详情后的「诊断」：上层带着错误与出错任务去新任务里排查。 */
  onDiagnose?: (error: ErrorDiagnosisSource) => void;
  /** 当前 error 是非终止的 recoverableError(turn 还在跑,agent/daemon 在自动
   *  重试,如 codex 网络 retry-loop 透出)。网络类分支据此区分文案:「正在自动
   *  重试…」vs「服务暂时不可达,可点击重试」。历史尾部行恒为 false。 */
  isRecoverable?: boolean;
  style?: React.CSSProperties;
  className?: string;
}

export function ErrorBanner({
  error,
  errorReason,
  retryText,
  queuedSendRecovery,
  onRetry,
  onContinueAfterError,
  onReconnectTurn,
  onCancel,
  dismissOnEscape = false,
  onSilentStopContinue,
  onContinueAfterUsageReset,
  usageLimitRecovery,
  awbQuotaResumeAt,
  onAwbQuotaContinueNow,
  onAwbQuotaCancelAutoResume,
  agentKind,
  remoteHostId,
  deviceLinkDeviceId,
  isAwbSession = false,
  modelId,
  providerId,
  onSwitchToClaudeSubscription,
  onViewBalance,
  onOpenAutoReviewModelSettings,
  errorSourceProviderId,
  silentEncryptedRetryEnabled = false,
  onForkStripEncrypted,
  forkStripEncryptedRunning = false,
  onDiagnose,
  isRecoverable = false,
  style,
  className,
}: ErrorBannerProps) {
  const { t, i18n } = useTranslation();
  const bannerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!dismissOnEscape || !onCancel) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        event.repeat ||
        event.isComposing ||
        event.keyCode === 229 ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        isAppInteractionLocked() ||
        document.body.dataset.appShortcutRecording === '1'
      ) {
        return;
      }
      // 右栏最大化等布局会用 CSS 隐藏仍挂载的聊天区；隐藏的报错不认领 Esc。
      if (!bannerRef.current?.checkVisibility({ checkVisibilityCSS: true })) return;
      // 弹层优先；MorphPopover 关闭时不 preventDefault，但会保留到收合动画结束。
      if (
        document.querySelector(
          '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], ' +
            '[data-radix-popper-content-wrapper], [data-morph-side]',
        )
      ) {
        return;
      }
      event.preventDefault();
      onCancel();
    };
    // 冒泡阶段让输入框的候选列表等先消费按键。
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [dismissOnEscape, onCancel]);
  const { confirm } = useConfirmDialog();
  const promptCodexSessionExpired = useCodexSessionExpiredPrompt({
    // 横幅已说明影响范围；用户点击“重新连接 ChatGPT”后直接进入浏览器连接流程，
    // 不再叠一层重复确认弹窗。
    confirmBeforeLogin: false,
  });
  // SSH 与 device-link 是两种互斥的远端来源，但都不能读取或修复控制端本机认证。
  // 保留具体 id 而不是只传 boolean，SSH Codex 仍可使用既有的定向凭证同步入口。
  const isAnyRemoteSession = Boolean(remoteHostId) || Boolean(deviceLinkDeviceId);
  // 本会话 codex app-server 的 spawn 鉴权注入(oauth-bearer = 走订阅 / env-key = 走网关 / provider-oauth = proxy 注入供应商 OAuth)。
  // 默认 'env-key'(保守):真值未回来前不会误命中 OAuth 引导分支而短暂 hide Retry。
  const { authInjection: codexAuthInjection } = useCodexRuntimeRoute({
    enabled: agentKind === 'codex' && !isAnyRemoteSession,
  });
  const [syncing, setSyncing] = useState(false);
  // 已同步标志:点击同步成功后置 true, 让 displayError 切换成"已同步,请重试"提示,
  // 同时把 Retry 按钮显出来。
  const [syncedSinceError, setSyncedSinceError] = useState(false);
  // 防御性 reset: 当前流程下 Retry 会清 error → ErrorBanner unmount → 自然丢 state。
  // 但若未来父组件改造保留 mount 仅切 error / 切远端来源, 这条 useEffect
  // 让 syncedSinceError 跟当前错误关联, 避免 stale 标志让新错误显示成"已同步"。
  useEffect(() => {
    setSyncedSinceError(false);
  }, [error, isAnyRemoteSession, remoteHostId]);

  // 凭证切换忙:本会话要求的模型来源与共享 codex 进程当前钥匙形态不同,重启进程前
  // 必须等其它本地 Codex 任务全部结束。main 侧用 CREDENTIAL_SWITCH_BUSY: 前缀编码
  // (makerSendTransaction),这里换成可操作文案;Retry 保留 —— 其它任务结束后重试即成功。
  const isCredentialSwitchBusy = error.startsWith('CREDENTIAL_SWITCH_BUSY:');
  // Codex 单例 app-server 切换鉴权模式(或服务重启)后,旧会话的 thread 随旧进程销毁,
  // 续聊会撞 codex 'thread not found'。把这个看不懂的协议错换成可操作的友好提示:
  // 新建会话即可在新模式下生效(重开本会话走 thread/resume 也可)。'thread not found'
  // 是 codex 专属措辞,不会误伤 Claude 的错误。
  const isCodexThreadStale = /thread not found/i.test(error);
  // 鉴权状态、配置变化或 host 无响应都可能主动退役旧的 Codex app-server。正在执行的
  // 请求会收到同一个终态错误；reason 本身不携带足够的原因信息，因此展示中性提示。
  const isCodexAppServerForceRetired =
    errorReason === 'app-server-force-retired' ||
    (agentKind === 'codex' && /app-server force-retired:/i.test(error));
  // 仅本地 Codex 会话:远端会话 rollout 在远端机器, 本地 fork 剥离做不到, 不给入口。
  const showInvalidEncryptedContentRecovery =
    agentKind === 'codex' &&
    !isAnyRemoteSession &&
    !silentEncryptedRetryEnabled &&
    isInvalidEncryptedContentError(error);
  // Codex 401 auth-missing detection 分四层:
  //  - isCodexAuthMissing: codex session + 401/Missing bearer pattern。
  //  - isCodexAwbAuthMissing: AWB 会话(isAwbSession, awb:// 与 ssh:// 项目都算)命中
  //    → 只说明"平台侧凭证问题", 不给 codex login 引导也不给「同步登录态」按钮
  //    (AWB 凭证在 Server, 桌面既不能读也不能写, 两个动作都没有对象可操作)。
  //  - isCodexRemoteAuthMissing: **非 AWB** 的远端 codex(真实 SSH remote host)+
  //    上面命中 → 显「同步登录态」按钮(把本机 auth.json 推给那台远端机器)。
  //  - isCodexLocalOAuthAuthMissing: 本地 codex + oauth-bearer spawn(走订阅) + 401 → hide
  //    Retry + 引导 user codex login。**env-key spawn(走网关)不命中**: 网关 401 通常是 gateway
  //    key 过期 / rate-limit / proxy 故障, makerChatStore 已经在 401 时自动 refresh
  //    gateway key, retry 即可恢复; 强行 hide Retry + 显 "codex login" 反而误导。
  // 父组件 (CCAgentSessionView) 必须只对 codex session 传 agentKind='codex' +
  // remoteHostId; Claude session 的 401 走默认 retry 流程不应被吞。
  // xAI / 自定义来源的真实凭证由 provider-oauth proxy 注入；显式 providerId 是权威来源，
  // 不能因为错误文案碰巧含 token_revoked 就引导用户去修 ChatGPT 登录态。历史无来源
  // 会话仍允许从非 provider-oauth runtime + 非 XD/xAI 前缀推断 OpenAI，守住旧数据兼容。
  const normalizedProviderId = providerId?.trim() || null;
  // Kwork AI 网关的余额耗尽:钱花完那一刻是用户最需要计费页的时刻,给一条能就地
  // 跳过去的出口。判定绑定**错误来源** provider(errorSourceProviderId,错误发生
  // 时刻的快照),不用会话当前的 providerId —— 报错后切换 provider / 恢复历史错误
  // 时两者会分叉,用当前值会误判来源。来源不明确(null)或非 xd 的错误一个字都不改
  // (保持原始上游文案与既有交互):没有可跳的余额页时,给按钮点不出结果比不给更糟。
  // Kwork 账号额度用完(Server 叫停 / 发送被拒)。和 Claude / ChatGPT 订阅限流是两回事:
  // 这里优先于下面所有订阅限流的提示与动作,原样重发会撞同一个闸,所以也不给 Retry。
  const isAwbQuotaStop = isAwbQuotaError(error, errorReason);
  // 跑到一半被叫停(结构化 reason)→「继续」;否则是发送被拒 / 历史行 → 重发原文。
  const isAwbQuotaMidRunStop = errorReason === AWB_QUOTA_EXCEEDED_REASON;
  // 余额耗尽：非 xd 来源也走供应商通用文案（不再只对网关生效）。
  const isQuotaExhausted = isQuotaExhaustedErrorMessage(error);
  const isGatewayQuotaExhausted =
    !isAwbQuotaStop &&
    (errorSourceProviderId?.trim() || null) === 'xd' &&
    Boolean(onViewBalance) &&
    isQuotaExhausted;
  const hasExplicitOpenAiProvider = normalizedProviderId === 'openai';
  const hasImplicitOpenAiProvider =
    normalizedProviderId === null &&
    codexAuthInjection !== 'provider-oauth' &&
    !modelId?.startsWith('codex/') &&
    !modelId?.startsWith('xai/');
  const isCodexOpenAiSource =
    agentKind === 'codex' && (hasExplicitOpenAiProvider || hasImplicitOpenAiProvider);
  // Pattern: 跟 translator.ts:180 一致, 收紧到 \b401\b | Missing bearer 避开
  // "Unauthorized file system access" 等非 HTTP-auth 误伤。
  const isCodexAuthMissing =
    agentKind === 'codex' && isCodexOpenAiSource && /\b401\b|Missing bearer/i.test(error);
  const isCodexAwbAuthMissing = isCodexAuthMissing && isAwbSession;
  const isCodexRemoteAuthMissing = isCodexAuthMissing && !!remoteHostId && !isAwbSession;
  const isCodexLocalOAuthAuthMissing =
    isCodexAuthMissing && !isAnyRemoteSession && codexAuthInjection === 'oauth-bearer';
  // 明确的 OpenAI token/session invalidation 不可直接 Retry。Codex 路径不再要求当前
  // runtime route 仍是 oauth-bearer：invalidate 会先收割旧 host 并把 route 广播成
  // env-key，再把错误渲染到会话；继续依赖 route 会把真实失效原因漏成原始英文报错。
  // Claude 的 chatgpt/* 模型复用同一份连接，bridge 鉴权不可用时也走同一恢复入口。
  const isClaudeChatgptBridgeModel =
    agentKind === 'cc' &&
    (hasExplicitOpenAiProvider || normalizedProviderId === null) &&
    !!modelId &&
    modelId.startsWith('chatgpt/');
  const isOpenAiConnectionExpired =
    !isAnyRemoteSession &&
    ((isCodexOpenAiSource && isCodexSessionExpiredError(error)) ||
      (isClaudeChatgptBridgeModel && isCodexSessionExpiredError(error)));
  // 以共享的 Codex OAuth 状态机为唯一真相源：设置页、横幅或其它入口完成重连时，
  // AUTH_STATE_CHANGED 都会让现存横幅同步恢复 Retry；后续失效 / 登出广播也会撤销恢复态。
  // 非连接错误期间暂停订阅时 hook 会同时清掉旧快照；下次失效先保持“需重连”，直到
  // 新 getState() 或广播确认已恢复，避免跨 error 复用过期的 authenticated 状态。
  const {
    state: openAiAuthState,
    reconnectCredentialScope,
    recoveryCheck: openAiRecoveryCheck,
    refresh: refreshOpenAiAuth,
  } = useCodexAuth({
    enabled: isOpenAiConnectionExpired,
    recoveryHint: isOpenAiConnectionExpired ? { reason: error } : undefined,
  });
  const openAiConnectionRecoveredSinceError =
    isOpenAiConnectionExpired && isChatGptConnectionConnected(openAiAuthState, false);
  const openAiReconnectRequired = isOpenAiConnectionExpired && !openAiConnectionRecoveredSinceError;
  const openAiAuthLoading = openAiAuthState.kind === 'loading';
  const openAiLoginPending = openAiAuthState.kind === 'login-pending';
  const openAiRecoveryBusy =
    openAiAuthLoading || openAiRecoveryCheck === 'checking' || openAiLoginPending;
  const openAiCredentialScope =
    openAiAuthState.kind === 'reconnect-required'
      ? (openAiAuthState.credentialScope ?? 'unknown')
      : (reconnectCredentialScope ?? 'unknown');
  // 网络类错误(502/连接失败/fetch failed 等):友好文案 + 原始错误折叠可查。
  // Codex `Reconnecting... N/M` 额外解析次数，让 recoverable 状态持续更新而非裸英文。
  const reconnectAttempt = parseReconnectAttemptMessage(error);
  const isNetworkishError = reconnectAttempt !== null || isNetworkishErrorMessage(error);
  // 服务过载(模型容量不足 / 上游 529):与网络类分开判定——把容量问题说成"网络
  // 异常"会让用户白折腾自己的网络。带 `(auto-retry N/M)` 后缀 = 仍在自动重试。
  //
  // 判定优先吃 errorReason 的稳定 key(maker-core 的 UPSTREAM_OVERLOAD_REASON):
  // Codex 的容量文案是它二进制里硬编码的提示语, 改一次措辞就会让这里退回英文原文,
  // 而这条判定驱动的正是本地化文案、重试进度与 hideRetry。文案匹配保留作兜底
  // (老 daemon / Anthropic 侧 / 历史持久化错误行 —— 后者只有文案可用)。
  const isOverloadError = isOverloadErrorMessage(error, undefined, errorReason);
  const isStreamInterrupted = isStreamInterruptedErrorMessage(error, errorReason);
  const overloadRetryProgress = parseOverloadRetryProgress(error);
  const errorReasonI18nKey = errorReasonI18nKeyFor(errorReason, error);
  // 主进程/远端把已知失败场景包成 `[CODE] 原文` 的方括号信封(见 parseAgentErrorCode);
  // 认得这个 code 才翻成本地化指引,认不出的 code 落回原文,不臆造指引。
  const remoteErrorCode = parseAgentErrorCode(error)?.code;
  const remoteErrorKey = remoteErrorCode ? `chat.remoteError.${remoteErrorCode}` : undefined;
  const remoteGuidance = remoteErrorKey && i18n.exists(remoteErrorKey) ? t(remoteErrorKey) : undefined;
  // AWB Server 额度闸拒发:Server 给的就是给用户看的提示(含几点重置),原样显示。
  const quotaRejectionHint = parseQuotaRejection(error);
  const terminalRateLimitRetryProgress = parseTerminalRateLimitRetryProgress(error, errorReason);
  const isCodexUsageLimitError =
    agentKind === 'codex' && usageLimitRecovery?.isAccountUsageLimit === true;
  const usageLimitResetDate =
    usageLimitRecovery?.resetAtMs && Number.isFinite(usageLimitRecovery.resetAtMs)
      ? new Date(usageLimitRecovery.resetAtMs)
      : null;
  const usageLimitResetAt =
    usageLimitResetDate && Number.isFinite(usageLimitResetDate.getTime())
      ? new Intl.DateTimeFormat(i18n?.resolvedLanguage ?? i18n?.language, {
          dateStyle: 'medium',
          timeStyle: 'short',
        }).format(usageLimitResetDate)
      : null;
  const isOrganizationCodexPlan = ['business', 'enterprise', 'team'].includes(
    usageLimitRecovery?.planType?.toLowerCase() ?? '',
  );
  const canContinueAfterUsageReset =
    !isAwbQuotaStop &&
    Boolean(onContinueAfterUsageReset) &&
    (agentKind !== 'codex' || isCodexUsageLimitError);
  // Retry 的显示条件与网络错误文案必须共用同一个判定。外部发起的 turn（例如
  // scheduler / goal）失败时没有安全的 recovery target，errorRetryText 会是 null；
  // 此时不能一边隐藏按钮，一边仍提示用户“点击重试”。原始恢复记录优先；自动任务
  // 收口后可手动续跑，按钮与指引共用同一判定。

  const isSilentStopExhausted = errorReason === 'silent-stop-exhausted';
  const isClaudeGatewayOpusPlanMismatch = errorReason === CLAUDE_GATEWAY_OPUS_PLAN_MISMATCH_REASON;
  const isClaudeSubscriptionOpusPlanMismatch =
    errorReason === CLAUDE_SUBSCRIPTION_OPUS_PLAN_MISMATCH_REASON;
  // 模型在目录里有、网关供不出来（注入的稳定 reason，见 shared/modelUnavailableError.ts）。
  // 原文含 "503"，会命中下面的 isNetworkishError；判据必须排在那之前，否则用户看到的是
  // 「网络不可达」这种错文案。确定性失败：重试同一个模型必然再失败，不给 Retry。
  const isModelUnavailable = errorReason === MODEL_UNAVAILABLE_REASON;
  const isAccountAccessDenied = errorReason === ACCOUNT_ACCESS_DENIED_REASON;
  // 订阅套餐错误保留 Retry：用户重新连接 Anthropic 后可从当前错误卡片重试；
  // Gateway 错误则隐藏 Retry，改走切换到 Claude.ai 的明确恢复动作。
  const hideRetry =
    (isRecoverable && errorReason === 'codex_rate_limit_retry') ||
    isAwbQuotaStop ||
    isSilentStopExhausted ||
    isClaudeGatewayOpusPlanMismatch ||
    isModelUnavailable ||
    isAccountAccessDenied ||
    isCodexThreadStale ||
    showInvalidEncryptedContentRecovery ||
    (isCodexRemoteAuthMissing && !syncedSinceError) ||
    isCodexAwbAuthMissing ||
    openAiReconnectRequired ||
    isCodexLocalOAuthAuthMissing;
  const reconnectingTurn = errorReason === 'codex-turn-reconnecting';
  const reconnectRequired = errorReason === 'codex-turn-reconnect-required';
  const safeRetryText = !reconnectingTurn && !reconnectRequired && !hideRetry && retryText ? retryText : null;
  const retryAction = reconnectRequired ? onReconnectTurn : safeRetryText
    ? () => onRetry(safeRetryText)
    : !reconnectingTurn && !hideRetry && !isRecoverable && !requiresAgentErrorConfigurationChange(error)
      ? onContinueAfterError : undefined;
  const retryInFlight = useRef(false);
  const [retrying, setRetrying] = useState(false);
  const handleRetry = async () => {
    if (!retryAction || retryInFlight.current) return;
    if (safeRetryText) {
      onRetry(safeRetryText);
      return;
    }
    retryInFlight.current = true;
    setRetrying(true);
    try {
      await retryAction();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      retryInFlight.current = false;
      setRetrying(false);
    }
  };
  const [switchingClaudeSubscription, setSwitchingClaudeSubscription] = useState(false);
  useEffect(() => {
    setSwitchingClaudeSubscription(false);
  }, [error]);

  // hasSpecialGuidance: 是否命中下面任一「有专属可操作指引」的特殊分支。用一个在
  // else 兜底里翻转的标志, 而不是另写一遍条件取反，保证原始错误只在通用回退时展开。
  let displayError: string;
  let hasSpecialGuidance = true;
  const rateLimitNotice = isRecoverable && codexRateLimitNotice(errorReason, error, t);
  if (rateLimitNotice) {
    displayError = rateLimitNotice;
  } else if (reconnectingTurn) {
    displayError = t('chat.errorBanner.codexTurnReconnecting');
  } else if (reconnectRequired) {
    displayError = t('chat.errorBanner.codexTurnReconnectRequired');
  } else if (isAwbQuotaStop) {
    // Server 给的就是给用户看的原话(用量 / 几点重置 / 找谁调上限),只剥掉外层内部码。
    displayError = quotaRejectionHint ?? error;
  } else if (quotaRejectionHint) {
    displayError = quotaRejectionHint;
  } else if (isAccountAccessDenied) {
    displayError = t('chat.errorBanner.accountAccessDenied');
    hasSpecialGuidance = false;
  } else if (!isCodexUsageLimitError && isAccountUsageLimitReachedText(error)) {
    displayError = usageLimitResetAt
      ? t('chat.errorBanner.accountUsageReachedWithReset', { resetAt: usageLimitResetAt })
      : t('chat.errorBanner.accountUsageReached');
  } else if (remoteGuidance) {
    // 方括号错误码比下面各个具体条件更贴近实际失败原因(如传输失败可能带 HTTP 502
    // 这类会被误判成网络错误的措辞),优先级放在最前。
    displayError = remoteGuidance;
    hasSpecialGuidance = false;
  } else if (isCodexResumeNotReadyProjectionError(error)) {
    displayError = t('chat.errorBanner.codexResumeNotReady');
  } else if (isPiImageInputUnsupportedError(error)) {
    displayError = t('ipcError.PI_IMAGE_INPUT_UNSUPPORTED');
  } else if (isCredentialSwitchBusy) {
    displayError = t('chat.errorBanner.credentialSwitchBusy');
  } else if (isCodexAppServerForceRetired) {
    displayError = t('chat.errorBanner.codexAppServerRetired');
  } else if (isCodexThreadStale) {
    displayError = t('chat.errorBanner.codexThreadStale');
  } else if (showInvalidEncryptedContentRecovery) {
    displayError = t('chat.errorBanner.invalidEncryptedContent');
  } else if (isCodexRemoteAuthMissing) {
    displayError = syncedSinceError
      ? t('chat.errorBanner.codexAuthSynced')
      : t('chat.errorBanner.codexAuthMissing');
  } else if (isCodexAwbAuthMissing) {
    // 平台侧凭证问题:不给 codex login 引导、不给「同步登录态」按钮 —— 两者在
    // AWB 会话下都没有可操作的对象(§1.4/§10.4)。纯状态说明,等平台侧恢复。
    displayError = t('chat.errorBanner.codexAuthMissingAwb');
  } else if (isOpenAiConnectionExpired) {
    displayError = openAiConnectionRecoveredSinceError
      ? t('chatgptAuthRecovery.recovered')
      : t(
          openAiCredentialScope === 'system-shared'
            ? 'chatgptAuthRecovery.systemSharedInvalidated'
            : openAiCredentialScope === 'instance-isolated'
              ? 'chatgptAuthRecovery.instanceIsolatedInvalidated'
              : 'chatgptAuthRecovery.unknownInvalidated',
        );
  } else if (isCodexLocalOAuthAuthMissing) {
    displayError = t('chat.errorBanner.codexAuthMissingLocal');
  } else if (isClaudeGatewayOpusPlanMismatch) {
    displayError = t('chat.errorBanner.claudeGatewayOpusPlanMismatch');
  } else if (isClaudeSubscriptionOpusPlanMismatch) {
    displayError = t('chat.errorBanner.claudeSubscriptionOpusPlanMismatch');
  } else if (isModelUnavailable) {
    // 说清三件事：哪个模型、大概率已下架或未授权、下一步该怎么办。不给 Retry，
    // 因为同一个模型重试必然再失败（理由见上面 isModelUnavailable 的注释）。
    displayError = modelId
      ? t('chat.errorBanner.modelUnavailable', { model: modelId })
      : t('chat.errorBanner.modelUnavailableNoModel');
  } else if (isGatewayQuotaExhausted) {
    // 「配额或余额不足，请检查供应商账户」对网关用户是半句话:账户就在 Cindy 里,
    // 该说的是「去充值」而不是「去检查」。右端的内联出口负责「去哪充」。
    displayError = t('chat.errorBanner.gatewayQuotaExhausted');
  } else if (isCodexUsageLimitError) {
    // Codex 会把整段 429 JSON 放进 message。用户需要的是「哪个账号受限」和
    // 「什么时候恢复」；原始响应仍保留在下方的可展开区域供排障。
    if (usageLimitResetAt) {
      displayError = t(
        isOrganizationCodexPlan
          ? 'chat.errorBanner.codexOrganizationUsageLimitWithReset'
          : 'chat.errorBanner.codexUsageLimitWithReset',
        { resetAt: usageLimitResetAt },
      );
    } else {
      displayError = t(
        isOrganizationCodexPlan
          ? 'chat.errorBanner.codexOrganizationUsageLimit'
          : 'chat.errorBanner.codexUsageLimit',
      );
    }
  } else if (isQuotaExhausted) {
    displayError = t('providerError.QUOTA_EXCEEDED');
  } else if (terminalRateLimitRetryProgress) {
    // daemon 已耗尽内部 retry budget 的终态 429，由 maker-core 做受限外层重投。
    // 它不是模型容量过载，也不是用户网络异常；独立文案避免误导用户切模型或查网络。
    displayError = t('chat.errorBanner.rateLimitRetrying', {
      attempt: terminalRateLimitRetryProgress.attempt,
      maxAttempts: terminalRateLimitRetryProgress.maxAttempts,
    });
  } else if (isOverloadError) {
    // 服务过载:上游模型没有可用容量。原始英文("Selected model is at capacity")
    // 对用户没有行动价值,换成友好文案 + 明确的下一步;原始错误折叠可查。
    // 放在网络类之前:两者都可能重试自愈,但只有这里该建议"换模型"。
    // 终态文案刻意**不**声称"多次重试仍未成功": 走到终态的原因不止"预算耗尽",
    // 还包括"本 turn 已有产出所以不重投"以及接管条件不满足(如 daemon 自己已经
    // retry 很久后升级成终态)。那些情况下一次自动重试都没发生过, 说"重试多次"
    // 是假信息(review #844 codex P1)。真的重试过时用户也已经在退避窗口里逐帧看过
    // 「正在自动重试（N/M）」, 信息不丢。两个分支只按"有没有重试按钮"给不同下一步。
    displayError = overloadRetryProgress
      ? t('chat.errorBanner.overloadRetrying', {
          attempt: overloadRetryProgress.attempt,
          maxAttempts: overloadRetryProgress.maxAttempts,
        })
      : t(retryAction ? 'chat.errorBanner.overloadBusy' : 'chat.errorBanner.overloadBusyNoRetry');
  } else if (isStreamInterrupted) {
    // LiteLLM / Responses 流中途空壳 500。协议客户端会写成 OpenAI API error,
    // 对非 OpenAI 模型是误导。只改展示,不自动续跑。
    displayError = t(
      retryAction
        ? 'chat.errorBanner.streamInterrupted'
        : 'chat.errorBanner.streamInterruptedNoRetry',
    );
  } else if (isNetworkishError) {
    // 网络类错误:原始英文报错(502/ECONNREFUSED/fetch failed 等)对用户没有
    // 行动价值,换成友好文案;原始错误折叠可查(下方「查看原始错误」)。
    // 非终止(isRecoverable,daemon 自动重试中)与终止(可点重试)文案区分。
    // 放在所有专属指引分支之后:401 等更具体的分支优先。
    displayError = isRecoverable
      ? reconnectAttempt
        ? t('chat.errorBanner.networkReconnecting', {
            attempt: reconnectAttempt.attempt,
            maxAttempts: reconnectAttempt.maxAttempts,
          })
        : t('chat.errorBanner.networkAutoRetrying')
      : t(
          retryAction
            ? 'chat.errorBanner.networkUnreachable'
            : 'chat.errorBanner.networkUnreachableNoRetry',
        );
  } else {
    // Keep the raw message available to every specialized gate above. Only
    // the final fallback uses the stable reason map, so auth/network/overload
    // recovery behavior keeps its existing priority while generic maker-core
    // English fallbacks are localized in both the live and tail banner.
    // 兜底文案本身不带诊断信息(不再回退显示可能是英文的上游原话),
    // 真正原因交给下面的"查看详情"展开原文。
    displayError = errorReasonI18nKey ? t(errorReasonI18nKey) : t('chat.errorBanner.replyFailed');
    hasSpecialGuidance = false;
  }
  const showUnwrappedRaw = !hasSpecialGuidance;
  // 网络类与过载类的原始错误折叠可查:友好文案替换了原文,但排障(端口/URL/
  // errno/上游原话)仍需要原文,由 ErrorNotice 的「错误详情」展开。
  // 排着自动续跑时补一行状态;取消后不显示。
  const awbQuotaAutoResumeLine =
    !isAwbQuotaStop || awbQuotaResumeAt == null
      ? null
      : awbQuotaResumeAt > 0
        ? t('chat.errorBanner.awbQuotaAutoResumeAt', {
            resetAt: new Intl.DateTimeFormat(i18n?.resolvedLanguage ?? i18n?.language, {
              hour: '2-digit',
              minute: '2-digit',
              hourCycle: 'h23',
            }).format(new Date(awbQuotaResumeAt)),
          })
        : t('chat.errorBanner.awbQuotaAutoResumeOnRecovery');
  const awbQuotaRetryText = isAwbQuotaStop && !isAwbQuotaMidRunStop ? (retryText ?? null) : null;
  const handleAwbQuotaContinueNow = isAwbQuotaMidRunStop
    ? onAwbQuotaContinueNow
    : awbQuotaRetryText
      ? () => {
          onAwbQuotaCancelAutoResume?.();
          onRetry(awbQuotaRetryText);
        }
      : undefined;
  const canShowErrorDetails =
    isNetworkishError ||
    isOverloadError ||
    isStreamInterrupted ||
    showUnwrappedRaw ||
    isCodexUsageLimitError ||
    Boolean(terminalRateLimitRetryProgress) ||
    isClaudeGatewayOpusPlanMismatch ||
    isClaudeSubscriptionOpusPlanMismatch ||
    isQuotaExhausted;

  const handleSwitchToClaudeSubscription = async (): Promise<void> => {
    if (!onSwitchToClaudeSubscription || switchingClaudeSubscription) return;
    setSwitchingClaudeSubscription(true);
    try {
      await onSwitchToClaudeSubscription();
    } catch (e) {
      const ipcErr = extractIpcError(e);
      const msg = ipcErr?.message ?? (e instanceof Error ? e.message : String(e));
      toast.error(t('chat.errorBanner.claudeSubscriptionSwitchFailed', { msg }));
    } finally {
      setSwitchingClaudeSubscription(false);
    }
  };

  const handleOpenAiRecovery = async (): Promise<void> => {
    if (openAiRecoveryBusy) return;
    if (openAiRecoveryCheck === 'failed') {
      await refreshOpenAiAuth();
      return;
    }
    promptCodexSessionExpired(error);
  };

  // 走跟 Settings/RemoteHostDetail 同款的 check → confirm → sync 三步:
  // 1. checkCodexAuth: 探远端是否已有 auth.json (有则要 confirm 覆盖)
  // 2. 弹 confirm dialog: 显安全警告 + "共享 SSH 账号 = 凭证可能被偷"
  // 3. 用户确认 → 调 syncCodexAuth
  // 4. 看 daemonRestart.ok: false 时显软提示 (auth 推送了但 daemon 没重启,
  //    需要 reconnect 才能用新 auth) 而不是误导的 "已同步, 请重试"。
  const handleSyncAuth = async (): Promise<void> => {
    if (!remoteHostId) return;
    setSyncing(true);
    try {
      const status = await window.electronAPI.remoteSsh.checkCodexAuth(remoteHostId);
      if (!status.localExists) {
        toast.error(t('settings.remote.toast.codexSyncNoLocal'));
        return;
      }
      const description = buildCodexSyncWarning(
        remoteHostId,
        status.remoteExists,
        status.remoteMtime,
        t,
      );
      const ok = await confirm({
        title: t('settings.remote.codexSync.confirmTitle'),
        description,
        confirmText: status.remoteExists
          ? t('settings.remote.codexSync.confirmOverwrite')
          : t('settings.remote.codexSync.confirmPush'),
        cancelText: t('settings.remote.add.cancel'),
        autoFocusConfirm: false,
      });
      if (!ok) return;

      const syncResult = await window.electronAPI.remoteSsh.syncCodexAuth(remoteHostId);
      if (!syncResult.daemonRestart.ok) {
        // pkill 失败 (eg. 远端没装 pkill / 权限不足) → daemon 还在跑旧 auth, 不能
        // 让 banner 切成 "已同步, Retry" 否则 Retry 还会撞 401。提示用户去
        // reconnect (拉新 daemon)。
        toast.error(t('chat.errorBanner.syncAuthDaemonRestartFailed'));
        return;
      }
      setSyncedSinceError(true);
      toast.success(t('chat.errorBanner.syncAuthSuccess'));
    } catch (e) {
      const ipcErr = extractIpcError(e);
      const msg = ipcErr?.message ?? (e instanceof Error ? e.message : String(e));
      toast.error(t('chat.errorBanner.syncAuthFailed', { msg }));
    } finally {
      setSyncing(false);
    }
  };

  // Retry hide 条件: stale thread / 远端 auth 缺失未同步 / 本地 OAuth auth 缺失
  // (本地没 sync 入口, 用户去 codex login 再来; retry 立刻撞同样 401 没意义)。
  // **API mode 不在 hide 列表里** — gateway key 自动 refresh, retry 大概率成功。
  return (
    <ErrorNotice
      ref={bannerRef}
      className={cn('mx-auto', className)}
      style={style}
      message={displayError}
      description={
        awbQuotaAutoResumeLine ??
        (queuedSendRecovery && safeRetryText && !isRecoverable
          ? t('chat.errorBanner.queuedSendRecovery')
          : undefined) ??
        (showInvalidEncryptedContentRecovery && onForkStripEncrypted
          ? t('chat.errorBanner.readableHistoryRecoveryDescription')
          : undefined) ??
        renderProviderErrorExplanation(error, displayError, t)
      }
      details={canShowErrorDetails ? error : undefined}
      onDiagnose={
        onDiagnose
          ? () => onDiagnose({ message: displayError, details: error, reason: errorReason })
          : undefined
      }
      onDismiss={onCancel}
      icon={
        openAiConnectionRecoveredSinceError ? (
          <Check size={16} className="text-[var(--text-secondary)]" />
        ) : (
          <AlertCircle
            size={16}
            className={cn(
              isOpenAiConnectionExpired
                ? 'text-[var(--settings-integration-warning)]'
                : 'text-[var(--error-fg)]',
            )}
          />
        )
      }
      actions={
        <>
          {openAiReconnectRequired && (
            // 所有凭证来源都由 Kwork 启动可产生新 Codex 凭据的登录流程；登录候选出现后
            // 先走账号级服务端探测，探测成功前继续隐藏请求 Retry。
            <Button
              size="sm"
              compact
              type="button"
              onClick={() => void handleOpenAiRecovery()}
              disabled={openAiRecoveryBusy}
              title={t(
                openAiRecoveryCheck === 'failed'
                  ? 'chatgptAuthRecovery.recheck'
                  : openAiRecoveryBusy
                    ? 'chatgptAuthRecovery.checking'
                    : 'chatgptAuthRecovery.relogin',
              )}
            >
              <Spinner icon={RefreshCw} size={12} spinning={openAiRecoveryBusy} />
              {t(
                openAiRecoveryBusy
                  ? 'chatgptAuthRecovery.checking'
                  : openAiRecoveryCheck === 'failed'
                    ? 'chatgptAuthRecovery.recheck'
                    : 'chatgptAuthRecovery.relogin',
              )}
            </Button>
          )}
          {isClaudeGatewayOpusPlanMismatch && onSwitchToClaudeSubscription && (
            <Button
              size="sm"
              compact
              type="button"
              onClick={() => void handleSwitchToClaudeSubscription()}
              disabled={switchingClaudeSubscription}
              title={t('chat.errorBanner.switchClaudeSubscriptionTitle')}
            >
              <Spinner icon={RefreshCw} size={12} spinning={switchingClaudeSubscription} />
              {switchingClaudeSubscription
                ? t('chat.errorBanner.switchingClaudeSubscription')
                : t('chat.errorBanner.switchClaudeSubscription')}
            </Button>
          )}
          {isGatewayQuotaExhausted && onViewBalance && (
            // 与「切换到 Claude.ai 并重试」同一档低打扰内联恢复动作:不弹窗、不抢焦点。
            <Button
              size="sm"
              compact
              type="button"
              data-split-pane-route-action=""
              onClick={onViewBalance}
              title={t('chat.errorBanner.viewBalanceTitle')}
            >
              <Wallet size={12} />
              {t('chat.errorBanner.viewBalance')}
            </Button>
          )}
          {isCodexRemoteAuthMissing && !syncedSinceError && (
            <Button
              size="sm"
              compact
              type="button"
              onClick={handleSyncAuth}
              disabled={syncing}
              title={t('chat.errorBanner.syncAuthTitle')}
            >
              <Spinner icon={RefreshCw} size={12} spinning={syncing} />
              {syncing ? t('chat.errorBanner.syncAuthSyncing') : t('chat.errorBanner.syncAuth')}
            </Button>
          )}
          {remoteErrorCode === 'AUTO_REVIEW_NO_AVAILABLE_MODEL' && onOpenAutoReviewModelSettings && (
            <Button size="sm" compact type="button" data-split-pane-route-action=""
              onClick={onOpenAutoReviewModelSettings}>
              {t(isAwbSession ? 'chat.errorBanner.chooseAvailableModel' : 'settings.tabs.providers')}
            </Button>
          )}
          {isSilentStopExhausted && onSilentStopContinue && (
            <Button
              size="sm"
              compact
              type="button"
              onClick={onSilentStopContinue}
              title={t('chat.errorBanner.silentStopContinueTitle')}
            >
              <Play size={12} />
              {t('chat.errorBanner.silentStopContinue')}
            </Button>
          )}
          {isAwbQuotaStop && handleAwbQuotaContinueNow && (
            <Button
              size="sm"
              compact
              type="button"
              onClick={handleAwbQuotaContinueNow}
              title={t('chat.errorBanner.awbQuotaContinueNowTitle')}
            >
              <Play size={12} />
              {t('chat.errorBanner.awbQuotaContinueNow')}
            </Button>
          )}
          {isAwbQuotaStop && awbQuotaResumeAt != null && onAwbQuotaCancelAutoResume && (
            <Button
              size="sm"
              compact
              variant="secondary"
              type="button"
              onClick={onAwbQuotaCancelAutoResume}
              title={t('chat.errorBanner.awbQuotaCancelAutoResumeTitle')}
            >
              <TimerOff size={12} />
              {t('chat.errorBanner.awbQuotaCancelAutoResume')}
            </Button>
          )}
          {canContinueAfterUsageReset && onContinueAfterUsageReset && (
            <Button
              size="sm"
              compact
              type="button"
              data-split-pane-route-action=""
              onClick={onContinueAfterUsageReset}
              title={t('chat.errorBanner.continueAfterResetTitle')}
            >
              <Timer size={12} />
              {t('chat.errorBanner.continueAfterReset')}
            </Button>
          )}
          {retryAction && (
            <Button
              size="sm"
              compact
              type="button"
              disabled={forkStripEncryptedRunning}
              loading={retrying}
              onClick={() => void handleRetry()}
              title={t(reconnectRequired ? 'chat.errorBanner.reconnectTurn' : 'chat.errorBanner.retryTitle')}
            >
              <RotateCcw size={12} />
              {t(reconnectRequired ? 'chat.errorBanner.reconnectTurn' : 'chat.errorBanner.retry')}
            </Button>
          )}
          {showInvalidEncryptedContentRecovery && onForkStripEncrypted && (
            <Button
              size="sm"
              compact
              variant="secondary"
              type="button"
              data-split-pane-route-action=""
              onClick={() => void onForkStripEncrypted()}
              loading={forkStripEncryptedRunning}
              title={t('chat.errorBanner.forkStripEncryptedTitle')}
            >
              <Split size={14} strokeWidth={2} />
              {t('chat.errorBanner.forkStripEncrypted')}
            </Button>
          )}
        </>
      }
    />
  );
}
