/**
 * 运行失败卡片：任务页标题下、对话里失败的一轮、「私聊」分栏共用（和 Solo 输入框上方的错误卡片同一个 ErrorNotice）。
 * 原因人话 + 处理建议；「错误详情」里先一句中文原因（如「模型网关余额不足（403）」），原始报错收在下面。
 * 额度不足、模型不可用、凭证被拒这类重试也没用的错误，主按钮按权限给：能改这个员工的人「换模型分组」（打开员工设置），
 * 不能改的「复制给管理员」（员工名、原因码、运行 id、request id）；「重试」降成次要文字按钮。其余错误照常是「重试」。
 */
import { Spinner } from '@/components/ui/spinner';
import { Copy, RotateCcw, SlidersHorizontal } from 'lucide-react';
import { useEffect, useState, type ComponentPropsWithoutRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { Button } from '@/components/ui/button';
import { ErrorNotice } from '@/components/ui/error-notice';
import { toast } from '@/lib/toast';

import { formatResetsAt, parseQuotaPayer, parseQuotaResetsAt, WINDOW_EXHAUSTED } from '../../employees/quotaError';
import { employeeApi } from '../../employees/types';
import { teamPath, useTeamSpaceId } from '../../nav';
import { useTeamMe } from '../../useTeamMe';

/**
 * 失败原因的人话 + 处理建议 + 原因码（agent_error.xxx 只露出 xxx）；任务页和对话的失败卡片同一套文案。
 * Kwork 5 小时额度用完（`quota.window_exhausted`）从报错原文 `raw` 里取几点恢复，不给换模型 / 充值建议。
 * 用完的是叫它干活的人的额度（尾巴带 `payer`）时写清是谁的：是自己就说「你的」，别人就说「发起人的」。
 */
export function useFailure() {
  const { t, i18n } = useTranslation('teamRuns');
  const me = useTeamMe();
  return (reason: string | null, raw?: string | null) => {
    const code = reason ?? 'agent_error.unknown';
    if (code === WINDOW_EXHAUSTED) {
      const time = formatResetsAt(parseQuotaResetsAt(raw), i18n?.language);
      const payer = parseQuotaPayer(raw);
      const key = !payer ? 'window_exhausted' : payer === me?.id ? 'payer_self_exhausted' : 'payer_exhausted';
      return {
        code,
        label: time ? t(`failure.quota.${key}`, { time }) : t(`failure.quota.${key}_soon`),
        hint: t('failureHint.quota.window_exhausted'),
      };
    }
    return {
      code: code.replace(/^agent_error\./, ''),
      label: t(`failure.${code}`, { defaultValue: code }),
      hint: t(`failureHint.${code}`, { defaultValue: '' }),
    };
  };
}

/** 重试也没用、要改员工模型设置或找管理员的原因码 */
const NEEDS_SETTINGS = new Set(['provider_quota_limit', 'model_not_found_or_unavailable', 'provider_auth_or_access']);

/** 报错原文里的 HTTP 状态码（「API Error: 403 …」）和 request id */
export function parseRawError(raw: string | null | undefined): { status: string | null; requestId: string | null } {
  const text = raw ?? '';
  return {
    status: /\b([45]\d{2})\b/.exec(text)?.[1] ?? null,
    requestId: /request[\s_-]*id["'\s:=]*([\w-]{6,})/i.exec(text)?.[1] ?? null,
  };
}

type Props = Omit<ComponentPropsWithoutRef<'div'>, 'children'> & {
  reason: string | null;
  raw?: string | null;
  runId?: string | null;
  employee: { id: string; name: string };
  /** 能不能改这个员工；不知道时（任务页）需要时再去取 */
  canManage?: boolean;
  /** 标题行，默认是原因人话 */
  message?: ReactNode;
  /** 建议行，默认是处理建议 */
  description?: ReactNode;
  /** 主按钮之后、重试之前的按钮（任务页的「查看记录」） */
  extraActions?: ReactNode;
  /** 重试已发出、还没结果：按钮禁用并转圈 */
  retrying?: boolean;
  /** 重试：`fresh` 为假接着原会话，为真开全新会话（Multica rerun-task --fresh） */
  onRetry?: (fresh: boolean) => void;
};

export function RunFailureNotice({ reason, raw, runId, employee, canManage, message, description, extraActions, retrying, onRetry, ...rest }: Props) {
  const { t } = useTranslation('teamRuns');
  const f = useFailure()(reason, raw);
  const key = reason ?? 'agent_error.unknown';
  const needsSettings = NEEDS_SETTINGS.has(f.code);
  const [manage, setManage] = useState(canManage);

  useEffect(() => {
    setManage(canManage);
    if (canManage !== undefined || !needsSettings) return;
    let live = true;
    employeeApi
      .get(employee.id)
      .then((e) => live && setManage(Boolean(e.can_manage)))
      .catch(() => live && setManage(false));
    return () => {
      live = false;
    };
  }, [canManage, needsSettings, employee.id]);

  const { status, requestId } = parseRawError(raw);
  const causeText = t(`failureCause.${key}`, { defaultValue: '' });
  const cause = causeText && status ? `${causeText}（${status}）` : causeText;
  const details = raw ? (cause ? `${cause}\n\n${t('rawError')}\n${raw}` : raw) : undefined;

  const copyForAdmin = () => {
    const lines = [
      t('fix.reportEmployee', { name: employee.name }),
      t('fix.reportError', { label: f.label, code: f.code }),
      cause && t('fix.reportCause', { cause }),
      runId && t('fix.reportRun', { id: runId }),
      requestId && t('fix.reportRequest', { id: requestId }),
    ].filter(Boolean);
    void navigator.clipboard
      ?.writeText(lines.join('\n'))
      .then(() => toast.success(t('fix.copied')))
      .catch(() => toast.error(t('fix.copyFailed')));
  };

  const primary =
    !needsSettings || manage === undefined ? null : manage ? (
      <OpenSettingsButton employeeId={employee.id} />
    ) : (
      <Button size="sm" compact variant="cta" onClick={copyForAdmin}>
        <Copy size={12} />
        {t('fix.copyForAdmin')}
      </Button>
    );

  return (
    <ErrorNotice
      role="alert"
      data-failure-fix={needsSettings ? (manage === undefined ? 'pending' : manage ? 'settings' : 'copy') : 'retry'}
      {...rest}
      message={message ?? <span title={f.code}>{f.label}</span>}
      description={description ?? (f.hint || undefined)}
      details={details}
      actions={
        <>
          {primary}
          {extraActions}
          {onRetry &&
            (needsSettings ? (
              // 重试多半还是同样失败：降成次要文字按钮
              <>
                <button type="button" className={RETRY_LINK} disabled={retrying} onClick={() => onRetry(false)}>
                  {t('retry')}
                </button>
                <button type="button" className={RETRY_LINK} disabled={retrying} onClick={() => onRetry(true)}>
                  {t('retryFresh')}
                </button>
              </>
            ) : (
              <>
                <Button size="sm" compact tone="quiet" disabled={retrying} onClick={() => onRetry(false)}>
                  {retrying ? <Spinner size={12} /> : <RotateCcw size={12} />}
                  {t('retry')}
                </Button>
                <Button size="sm" compact tone="quiet" disabled={retrying} onClick={() => onRetry(true)}>
                  {t('retryFresh')}
                </Button>
              </>
            ))}
        </>
      }
    />
  );
}

/** 次要文字按钮（重试多半还是同样失败时用） */
const RETRY_LINK = 'px-1 text-12 text-[var(--text-tertiary)] hover:text-[var(--text-secondary)] hover:underline disabled:no-underline disabled:opacity-60';

/** 「换模型分组」：打开这个员工的设置页签（引擎 / 模型在那里改） */
function OpenSettingsButton({ employeeId }: { employeeId: string }) {
  const { t } = useTranslation('teamRuns');
  const spaceId = useTeamSpaceId();
  const navigate = useNavigate();
  return (
    <Button size="sm" compact variant="cta" onClick={() => navigate(`${teamPath(spaceId, `employees/${employeeId}`)}?tab=settings`)}>
      <SlidersHorizontal size={12} />
      {t('fix.openSettings')}
    </Button>
  );
}
