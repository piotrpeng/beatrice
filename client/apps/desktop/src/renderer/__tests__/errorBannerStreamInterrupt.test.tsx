// @vitest-environment jsdom
// Modified by the Kwork project.

/**
 * ErrorBanner — LiteLLM / Responses 流中断展示不变量：
 *   1. 命中 in-stream 空壳 → 人话文案，不显示 OpenAI 协议外壳。
 *   2. 有 retryText 时 Retry 仍在（不自动续跑，但用户可点重试）。
 *   3. 「查看原始错误」展开的是未改写的 `error` 原文。
 */

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';

const { useCodexRuntimeRouteMock } = vi.hoisted(() => ({
  useCodexRuntimeRouteMock: vi.fn(),
}));

vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key, i18n: { exists: () => false } }),
}));

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: async () => true }),
}));

vi.mock('@/hooks/useCodexRuntimeRoute', () => ({
  useCodexRuntimeRoute: useCodexRuntimeRouteMock,
}));

vi.mock('@/hooks/useCodexSessionExpiredPrompt', () => ({
  isCodexSessionExpiredError: () => false,
  useCodexSessionExpiredPrompt: () => vi.fn(),
}));

import { ErrorBanner } from '@/components/chat/ErrorBanner';
import { ErrorMessageCard } from '@/components/chat/ErrorMessageCard';
import { UPSTREAM_STREAM_INTERRUPTED_REASON } from '@/utils/streamInterruptError';

const STREAM_RAW =
  'OpenAI API error (500): {"message":"litellm.APIError: Response API in-stream error","type":null,"param":null,"code":"500"}';

beforeEach(() => {
  useCodexRuntimeRouteMock.mockReturnValue({ authInjection: 'env-key' });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('ErrorBanner — LiteLLM 流中断', () => {
  it('有 retryText 时用人话、保留 Retry、展开仍是未改写原文', () => {
    const onRetry = vi.fn();

    render(
      createElement(ErrorBanner, {
        error: STREAM_RAW,
        errorReason: UPSTREAM_STREAM_INTERRUPTED_REASON,
        retryText: 'retry-token',
        onRetry,
        agentKind: 'pi',
      }),
    );

    expect(screen.getByText('chat.errorBanner.streamInterrupted')).toBeTruthy();
    expect(screen.queryByText(STREAM_RAW)).toBeNull();

    fireEvent.click(screen.getByTitle('chat.errorBanner.retryTitle'));
    expect(onRetry).toHaveBeenCalledWith('retry-token');

    fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
    expect(screen.getByText(STREAM_RAW)).toBeTruthy();
  });

  it('没有 retryText 时用人话且不显示 Retry', () => {
    render(
      createElement(ErrorBanner, {
        error: STREAM_RAW,
        onRetry: vi.fn(),
        agentKind: 'pi',
      }),
    );

    expect(screen.getByText('chat.errorBanner.streamInterruptedNoRetry')).toBeTruthy();
    expect(screen.queryByTitle('chat.errorBanner.retryTitle')).toBeNull();
  });
});

const XAI_REJECTED_RAW = `OpenAI API error (400): ${JSON.stringify({
  message: `litellm.BadRequestError: XaiException - ${JSON.stringify({
    error: { message: 'Upstream rejected the request!', type: 'invalid_request_error' },
  })}`,
  type: null,
  param: null,
  code: '400',
})}`;


describe('ErrorBanner — LiteLLM 外壳拆封', () => {
  it('展示上游内层原文，协议外壳可展开', () => {
    render(
      createElement(ErrorBanner, {
        error: XAI_REJECTED_RAW,
        retryText: 'retry-token',
        onRetry: vi.fn(),
        agentKind: 'pi',
      }),
    );

    expect(screen.getByText('chat.errorBanner.replyFailed')).toBeTruthy();
    expect(screen.queryByText(XAI_REJECTED_RAW)).toBeNull();
    fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
    expect(screen.getByText(XAI_REJECTED_RAW)).toBeTruthy();
  });
});

describe('structured provider guidance', () => {
  const guideUrl = 'https://example.com/help/account';
  const nested = JSON.stringify({
    error: {
      code: 'ACCOUNT_SHARING_ACCESS_DENIED',
      user_message: `Request access at ${guideUrl}. Authorization: Bearer credential-value`,
      diagnostic: 'PRIVATE_GATEWAY_DETAIL',
    },
  });
  const raw = `unexpected status 407 Proxy Authentication Required: ${JSON.stringify({
    error: { code: '407', message: `VendorException - ${nested}` },
  })}, url: http://127.0.0.1/v1/responses`;

  it.each(['live', 'history'])('displays bounded guidance and a safe link in %s', (surface) => {
    render(surface === 'live'
      ? createElement(ErrorBanner, {
        error: raw, errorReason: 'account_access_denied', retryText: 'retry', onRetry: vi.fn(), agentKind: 'codex',
      })
      : createElement(ErrorMessageCard, { message: raw, reason: 'account_access_denied' }));

    expect(screen.getByText('chat.errorBanner.accountAccessDenied')).toBeTruthy();
    expect(screen.getByRole('link').getAttribute('href')).toBe(guideUrl);
    expect(screen.queryByText(/credential-value|PRIVATE_GATEWAY_DETAIL/)).toBeNull();
    expect(screen.queryByTitle('chat.errorBanner.retryTitle')).toBeNull();
    expect(screen.getByText('chat.errorBanner.networkShowRaw')).toBeTruthy();
  });

  it.each(['live', 'history'])('keeps diagnostic-only fields folded in %s', (surface) => {
    const error = '502: {"input":{"message":"request body"},"url":"https://debug.example.com"}';
    render(surface === 'live'
      ? createElement(ErrorBanner, { error, onRetry: vi.fn(), agentKind: 'cc' })
      : createElement(ErrorMessageCard, { message: error }));

    expect(screen.queryByText(/request body/)).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByText('chat.errorBanner.networkShowRaw')).toBeTruthy();
  });
});
