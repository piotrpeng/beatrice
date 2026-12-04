// Modified by the Kwork project.
import {
  CLAUDE_GATEWAY_OPUS_PLAN_MISMATCH_REASON,
  CLAUDE_SUBSCRIPTION_OPUS_PLAN_MISMATCH_REASON,
} from '../../../shared/claudeGatewayError';
import { MODEL_UNAVAILABLE_REASON } from '../../../shared/modelUnavailableError';
import { UPSTREAM_OVERLOAD_REASON } from '@/utils/overloadError';
import { UPSTREAM_STREAM_INTERRUPTED_REASON } from '@/utils/streamInterruptError';
import { ACCOUNT_ACCESS_DENIED_REASON } from '@cindy/maker-shared/error-redaction';

/**
 * Stable maker-core error reason -> renderer i18n key.
 *
 * Both the live ErrorBanner and persisted ErrorMessageCard consume this
 * side-effect-free map so the same terminal reason cannot drift between the
 * active and historical views.
 */
export const ERROR_REASON_I18N_KEYS: Record<string, string> = {
  [ACCOUNT_ACCESS_DENIED_REASON]: 'chat.errorBanner.accountAccessDenied',
  user_model_access_denied: 'chat.errorBanner.modelAccessDenied',
  'empty-response': 'logic.errors.emptyResponse',
  'turn-failed': 'logic.errors.turnFailed',
  'silent-stop-exhausted': 'logic.errors.silentStopExhausted',
  'yield-continuation-incomplete': 'logic.errors.executionResultUnavailable',
  'output-limit': 'logic.errors.outputLimit',
  'permission-tighten-interrupt-failed': 'logic.errors.permissionTightenInterruptFailed',
  'codex-auto-review-unavailable': 'logic.errors.codexAutoReviewUnavailable',
  'host-shell-command-blocked': 'logic.errors.hostShellCommandBlocked',
  upstream_response_idle_timeout: 'logic.errors.upstreamResponseIdleTimeout',
  codex_reconnect_stalled: 'logic.errors.upstreamResponseIdleTimeout',
  wake_contract_unfulfilled: 'logic.errors.wakeContractUnfulfilled',
  // Persisted error rows and the live reason both lack a reliable retirement
  // cause, so use copy that does not claim a location or authentication cause.
  'app-server-force-retired': 'chat.errorBanner.codexAppServerRetired',
  // 压缩风暴分两条:有切模型证据的才点名切模型。共用一条会让没切过模型(或已切回)
  // 的用户看到「请切回原模型」这种无从执行的指令 —— 这里的文案会覆盖 maker-core
  // 合成的 message,所以 reason 选错等于用户唯一看到的那句话就是错的。
  codex_compaction_not_converging: 'logic.errors.codexCompactionNotConverging',
  codex_compaction_not_converging_model_switch:
    'logic.errors.codexCompactionNotConvergingModelSwitch',
  session_event_loop_crashed: 'logic.errors.turnFailed',
  turn_no_event_timeout: 'logic.errors.turnNoEventTimeout',
  [UPSTREAM_OVERLOAD_REASON]: 'chat.errorBanner.overloadBusyNoRetry',
  [UPSTREAM_STREAM_INTERRUPTED_REASON]: 'chat.errorBanner.streamInterruptedNoRetry',
  [CLAUDE_GATEWAY_OPUS_PLAN_MISMATCH_REASON]: 'chat.errorBanner.claudeGatewayOpusPlanMismatch',
  [CLAUDE_SUBSCRIPTION_OPUS_PLAN_MISMATCH_REASON]:
    'chat.errorBanner.claudeSubscriptionOpusPlanMismatch',
  // 两个消费方（live ErrorBanner / 历史 ErrorMessageCard）都在自己的分支里显式选
  // 带不带 `{{model}}` 的变体（前者有会话 model，后者只能从落库原文里抠），这里的
  // 条目只是「认得出这个 reason」并给一个能独立成句的默认值 —— 别指向带
  // `{{model}}` 的键，否则任何直接 `t(map[reason])` 的消费方会渲染出裸占位符。
  [MODEL_UNAVAILABLE_REASON]: 'chat.errorBanner.modelUnavailableNoModel',
};

const SILENT_STOP_CAUSE_KEYS: Record<string, string> = {
  budget: 'logic.errors.silentStopBudget',
  'rate-limit': 'logic.errors.silentStopRateLimit',
  'session-breaker': 'logic.errors.silentStopBreaker',
  'dispatch-not-accepted': 'logic.errors.silentStopDispatchRejected',
  'dispatch-error': 'logic.errors.silentStopDispatchError',
};

export function errorReasonI18nKeyFor(reason: string | null | undefined, message: string): string | undefined {
  if (reason === 'silent-stop-exhausted') {
    const cause = /\nsilentStopFailureCause=([a-z-]+)$/.exec(message)?.[1];
    if (cause && Object.hasOwn(SILENT_STOP_CAUSE_KEYS, cause)) return SILENT_STOP_CAUSE_KEYS[cause];
  }
  return reason ? ERROR_REASON_I18N_KEYS[reason] : undefined;
}
