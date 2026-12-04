// @vitest-environment jsdom

/**
 * Kwork 账号额度横幅:Server 叫停 / 发送被拒都显示同一种额度提示,不给 Retry、
 * 不出订阅限流的「到点重试」;订阅限流照旧,不出 Kwork 额度横幅。
 */

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ErrorBanner } from '../ErrorBanner';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts?.resetAt ? `${key}@${String(opts.resetAt)}` : key,
    i18n: { exists: () => false, resolvedLanguage: 'zh-CN' },
  }),
}));

vi.mock('@/hooks/useCodexRuntimeRoute', () => ({
  useCodexRuntimeRoute: () => ({ authInjection: 'env-key' as const }),
}));

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn() }),
}));

vi.mock('@/lib/toast', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const SERVER_TEXT =
  '本档 token 额度已用完（12,000 / 10,000），14:00 重置，请等待额度重置或联系管理员调整上限';

afterEach(cleanup);

function renderBanner(props: Partial<Parameters<typeof ErrorBanner>[0]> = {}) {
  const handlers = {
    onRetry: vi.fn(),
    onContinueAfterUsageReset: vi.fn(),
    onAwbQuotaContinueNow: vi.fn(),
    onAwbQuotaCancelAutoResume: vi.fn(),
  };
  render(
    <ErrorBanner
      error={SERVER_TEXT}
      errorReason="awb_quota_exceeded"
      retryText="原样重发"
      isAwbSession
      {...handlers}
      {...props}
    />,
  );
  return handlers;
}

describe('ErrorBanner Kwork 额度', () => {
  it.each(['cc', 'codex'] as const)(
    '%s: 跑到一半被叫停 → 正文是 Server 原话,下面一行「HH:mm 重置后自动继续」',
    (agentKind) => {
      const resumeAt = new Date(2026, 9, 26, 14, 0).getTime();
      renderBanner({ agentKind, awbQuotaResumeAt: resumeAt });
      expect(screen.getByText(SERVER_TEXT)).toBeTruthy();
      expect(screen.getByText('chat.errorBanner.awbQuotaAutoResumeAt@14:00')).toBeTruthy();
      expect(screen.getByText('chat.errorBanner.awbQuotaContinueNow')).toBeTruthy();
      expect(screen.getByText('chat.errorBanner.awbQuotaCancelAutoResume')).toBeTruthy();
      expect(screen.queryByText('chat.errorBanner.retry')).toBeNull();
    },
  );

  it('shows automatic Codex rate limit retry without asking to send again', () => {
    renderBanner({ error: '219', errorReason: 'codex_rate_limit_retry', isRecoverable: true, retryText: null });
    expect(screen.getByText('chat.errorBanner.codexRateLimitWait')).toBeTruthy();
    expect(screen.queryByText('chat.errorBanner.retry')).toBeNull();
  });

  it('没有重置时刻(哨兵 0) → 额度恢复后自动继续', () => {
    renderBanner({ awbQuotaResumeAt: 0 });
    expect(screen.getByText('chat.errorBanner.awbQuotaAutoResumeOnRecovery')).toBeTruthy();
    expect(screen.getByText('chat.errorBanner.awbQuotaCancelAutoResume')).toBeTruthy();
  });

  it('取消自动继续后 → 不再显示状态行,保留「立即继续」(发「继续」不重发原文)', () => {
    const handlers = renderBanner({ awbQuotaResumeAt: null });
    expect(screen.getByText(SERVER_TEXT)).toBeTruthy();
    expect(screen.queryByText('chat.errorBanner.awbQuotaAutoResumeOnRecovery')).toBeNull();
    expect(screen.queryByText('chat.errorBanner.awbQuotaCancelAutoResume')).toBeNull();
    fireEvent.click(screen.getByText('chat.errorBanner.awbQuotaContinueNow'));
    expect(handlers.onAwbQuotaContinueNow).toHaveBeenCalledTimes(1);
    expect(handlers.onRetry).not.toHaveBeenCalled();
  });

  it('「取消自动继续」按钮调回调', () => {
    const handlers = renderBanner({ awbQuotaResumeAt: 0 });
    fireEvent.click(screen.getByText('chat.errorBanner.awbQuotaCancelAutoResume'));
    expect(handlers.onAwbQuotaCancelAutoResume).toHaveBeenCalledTimes(1);
  });

  it('不出订阅限流的「到点继续」动作', () => {
    renderBanner({
      agentKind: 'cc',
      awbQuotaResumeAt: 0,
      usageLimitRecovery: { resetAtMs: Date.now() + 60_000 },
    });
    expect(screen.queryByText('chat.errorBanner.continueAfterReset')).toBeNull();
  });

  it('发送被拒:正文剥掉内部码;「立即继续」清排程后重发原文', () => {
    const handlers = renderBanner({
      error: `LAZY_CREATE_FAILED: [QUOTA_EXCEEDED] ${SERVER_TEXT}`,
      errorReason: null,
      awbQuotaResumeAt: 0,
    });
    const body = screen.getByText(SERVER_TEXT);
    expect(body.textContent).not.toMatch(/QUOTA_EXCEEDED|turn\/start failed|REMOTE_DAEMON_CLOSED/);
    expect(screen.queryByText(/QUOTA_EXCEEDED/)).toBeNull();
    expect(screen.queryByText('chat.errorBanner.retry')).toBeNull();
    fireEvent.click(screen.getByText('chat.errorBanner.awbQuotaContinueNow'));
    expect(handlers.onAwbQuotaCancelAutoResume).toHaveBeenCalledTimes(1);
    expect(handlers.onRetry).toHaveBeenCalledWith('原样重发');
    expect(handlers.onAwbQuotaContinueNow).not.toHaveBeenCalled();
  });

  it('发送被拒但拿不到可重发的原文 → 只显示原话,不出「立即继续」', () => {
    renderBanner({
      error: `turn/start failed: Error: [QUOTA_EXCEEDED] ${SERVER_TEXT}`,
      errorReason: null,
      retryText: null,
      awbQuotaResumeAt: null,
    });
    expect(screen.getByText(SERVER_TEXT)).toBeTruthy();
    expect(screen.queryByText('chat.errorBanner.awbQuotaContinueNow')).toBeNull();
  });

  it('历史落库行只有 Server 原文 → 同一种额度横幅', () => {
    renderBanner({ error: SERVER_TEXT, errorReason: null, awbQuotaResumeAt: null });
    expect(screen.getByText(SERVER_TEXT)).toBeTruthy();
    expect(screen.getByText('chat.errorBanner.awbQuotaContinueNow')).toBeTruthy();
    expect(screen.queryByText('chat.errorBanner.retry')).toBeNull();
  });

  it('订阅限流照旧:不出 Kwork 额度横幅,保留到点继续与 Retry', () => {
    renderBanner({
      agentKind: 'cc',
      error: "You've hit your session limit · resets 2pm",
      errorReason: null,
      awbQuotaResumeAt: null,
      usageLimitRecovery: { resetAtMs: Date.now() + 60_000 },
    });
    expect(screen.queryByText('chat.errorBanner.awbQuotaContinueNow')).toBeNull();
    expect(screen.getByText('chat.errorBanner.continueAfterReset')).toBeTruthy();
    expect(screen.getByText('chat.errorBanner.retry')).toBeTruthy();
  });
});
