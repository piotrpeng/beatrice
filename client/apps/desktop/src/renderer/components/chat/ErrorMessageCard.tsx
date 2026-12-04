/**
 * ErrorMessageCard — 消息流里的静态错误记录卡
 * ---------------------------------------------------------------------------
 * 渲染历史里持久化的 role='error' 行(turn 失败终态,main 的 onTurnErrorEvent
 * 落库)。定位是**事后可追溯的时间线记录**,与输入框上方的 ErrorBanner 分工:
 *  - ErrorBanner:live 报错,带 Retry / Cancel / auth 同步等交互;
 *  - 本卡:历史加载时还原"这一轮在这里失败了"。Retry 语义不成立(turn 早已收场),
 *    唯一交互是友好文案/协议拆封后的「查看原始错误」,与 live ErrorBanner 对齐。
 *
 * 文案:errorReason 是 maker-core 的稳定 key,优先走 i18n(规则 18;与 live
 * ErrorBanner 的 reason → i18n 映射同款);可识别的 bracket code 走对应本地化指引,
 * 其余未知错误使用本地化摘要,脱敏后的技术原文仅在用户展开详情后显示。
 * 未发送的被拦输入由调用方显式标记(kind='blocked-input'),直接展示其面向用户的原因。
 *
 * 视觉与实时错误共用 ErrorNotice，中性底色与正文，红色仅标识状态图标。
 */
// Modified by the Kwork project.

import { ErrorNotice } from '@/components/ui/error-notice';
import { useTranslation } from 'react-i18next';
import { isAccountUsageLimitReachedText, parseQuotaRejection, redactSensitiveText } from '@cindy/maker-shared/error-redaction';
import { isStreamInterruptedErrorMessage } from '@/utils/streamInterruptError';
import {
  MODEL_UNAVAILABLE_REASON,
  extractModelUnavailableModelId,
} from '../../../shared/modelUnavailableError';
import { decodeRemoteErrorMessage, remoteErrorI18nKey } from '../../lib/makerChatStore';
import { errorReasonI18nKeyFor } from './errorReasonI18n';
import { renderProviderErrorExplanation } from './ProviderErrorExplanation';

export function ErrorMessageCard({
  message,
  reason,
  kind = 'reply-error',
}: {
  message: string;
  reason?: string;
  /** Blocked input has not reached the agent; its explanation is already user-facing. */
  kind?: 'reply-error' | 'blocked-input';
}) {
  const { t, i18n } = useTranslation();
  const decoded = decodeRemoteErrorMessage(message);
  // AWB Server 额度闸拒发:Server 给的提示(含几点重置)原样显示,不再落成「回复失败」。
  const quotaHint = parseQuotaRejection(message);
  const remoteKey = remoteErrorI18nKey(message);
  const remoteGuidance = remoteKey && i18n.exists(remoteKey) ? t(remoteKey) : undefined;
  const i18nKey = errorReasonI18nKeyFor(reason, message);
  const isStreamInterrupted = isStreamInterruptedErrorMessage(message, reason);
  // 这条 reason 的文案要带模型名，但历史行只剩落库时那条原文 —— 从里面抠出
  // `… for model <id> under group …` 的 id；抠不到就走不带模型名的变体（live
  // ErrorBanner 有会话 model，不受此限）。
  const unavailableModel =
    reason === MODEL_UNAVAILABLE_REASON ? extractModelUnavailableModelId(decoded) : null;
  const text =
    kind === 'blocked-input'
      ? redactSensitiveText(decoded)
      : quotaHint
        ? quotaHint
        : isStreamInterrupted
        ? t('chat.errorBanner.streamInterruptedNoRetry')
        : reason === MODEL_UNAVAILABLE_REASON
          ? t(
              unavailableModel
                ? 'chat.errorBanner.modelUnavailable'
                : 'chat.errorBanner.modelUnavailableNoModel',
              unavailableModel ? { model: unavailableModel } : undefined,
            )
          : i18nKey
            ? t(i18nKey)
            : (remoteGuidance ?? t(isAccountUsageLimitReachedText(decoded) ? 'chat.errorBanner.accountUsageReached' : 'chat.errorBanner.replyFailed'));
  const showRawToggle = kind === 'reply-error' && Boolean(decoded) && !quotaHint;

  if (!text) return null;
  return (
    <ErrorNotice
      key={`${reason ?? ''}:${kind}`}
      className="p-2"
      message={text}
      description={kind === 'reply-error' && !quotaHint ? renderProviderErrorExplanation(message, text, t) : null}
      details={showRawToggle ? message : undefined}
      data-testid="error-message-card"
    />
  );
}
