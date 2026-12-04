// @vitest-environment jsdom
// Modified by the Kwork project.

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: '3rdParty', init: () => undefined },
}));

import { ErrorMessageCard } from '@/components/chat/ErrorMessageCard';
import { UPSTREAM_STREAM_INTERRUPTED_REASON } from '@/utils/streamInterruptError';
import { MODEL_UNAVAILABLE_REASON } from '../../../../shared/modelUnavailableError';

const STREAM_RAW =
  'OpenAI API error (500): {"message":"litellm.APIError: Response API in-stream error","type":null,"param":null,"code":"500"}';

afterEach(cleanup);

describe('ErrorMessageCard', () => {
  it('shows a blocked input explanation directly without treating it as a failed reply', () => {
    const message = 'Please remove the credential before sending: api_key=private-test-value';
    render(createElement(ErrorMessageCard, { kind: 'blocked-input', message }));
    expect(screen.getByText('Please remove the credential before sending: api_key=[REDACTED]')).toBeTruthy();
    expect(screen.queryByText(/private-test-value/)).toBeNull();
    expect(screen.queryByText('chat.errorBanner.replyFailed')).toBeNull();
    expect(screen.queryByText('chat.errorBanner.networkShowRaw')).toBeNull();
  });

  it('uses the same model access guidance for persisted failures as the live banner', () => {
    render(createElement(ErrorMessageCard, {
      message: 'Failed to authenticate. API Error: 403 user not allowed to access model',
      reason: 'user_model_access_denied',
    }));
    expect(screen.getByText('chat.errorBanner.modelAccessDenied')).toBeTruthy();
    expect(screen.queryByText(/Failed to authenticate/)).toBeNull();
  });
  it('shows friendly stream-interrupt copy plus a raw-error expander', () => {
    render(
      createElement(ErrorMessageCard, {
        message: STREAM_RAW,
        reason: UPSTREAM_STREAM_INTERRUPTED_REASON,
      }),
    );

    expect(screen.getByText('chat.errorBanner.streamInterruptedNoRetry')).toBeTruthy();
    expect(screen.queryByText(STREAM_RAW)).toBeNull();
    fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
    expect(screen.getByText(STREAM_RAW)).toBeTruthy();
  });

  it('额度拒发直接显示 Server 的提示,不落成「回复失败」也不露内部码', () => {
    const hint = '本档 token 额度已用完（403 / 400），19:39 重置，请等待额度重置或联系管理员调整上限';
    render(createElement(ErrorMessageCard, { message: `[QUOTA_EXCEEDED] ${hint}`, reason: 'quota_exceeded' }));
    expect(screen.getByText(hint)).toBeTruthy();
    expect(screen.queryByText('chat.errorBanner.replyFailed')).toBeNull();
    expect(screen.queryByText('chat.errorBanner.networkShowRaw')).toBeNull();
  });

  it('keeps unknown provider errors in details behind a localized summary', () => {
    const raw = 'OpenAI API error (400): invalid_prompt';
    render(createElement(ErrorMessageCard, { message: raw }));
    expect(screen.getByText('chat.errorBanner.replyFailed')).toBeTruthy();
    expect(screen.queryByText(raw)).toBeNull();
    fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
    expect(screen.getByText(raw)).toBeTruthy();
  });

  it('localizes LiteLLM envelopes and still offers the original', () => {
    const raw =
      'OpenAI API error (400): {"message":"litellm.BadRequestError: XaiException - too long"}';
    render(createElement(ErrorMessageCard, { message: raw }));
    expect(screen.getByText('chat.errorBanner.replyFailed')).toBeTruthy();
    expect(screen.queryByText(raw)).toBeNull();
    fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
    expect(screen.getByText(raw)).toBeTruthy();
  });

  it('localizes a persisted model-unavailable row with the model name from the raw text', () => {
    // 历史行只剩落库那条原文 —— 模型名要从里面抠出来（live 横幅有会话 model，没这个限制）。
    const raw =
      'API Error: 503 No available channel for model grok-4.6 under group vip (distributor)';
    render(createElement(ErrorMessageCard, { message: raw, reason: MODEL_UNAVAILABLE_REASON }));

    expect(screen.getByText('chat.errorBanner.modelUnavailable')).toBeTruthy();
    // 原文含 "503"，不能被网络类文案抢走（ErrorMessageCard 没有网络分支，这里锁的是
    // 「按 reason 走 i18n 而不是原样透出英文」）。
    expect(screen.queryByText(raw)).toBeNull();
  });

  it('shows the inner upstream message instead of the OpenAI JSON envelope', () => {
    const raw = `OpenAI API error (400): ${JSON.stringify({
      message: `litellm.BadRequestError: XaiException - ${JSON.stringify({
        error: {
          message: 'Upstream rejected the request!',
          type: 'invalid_request_error',
        },
      })}`,
      type: null,
      param: null,
      code: '400',
    })}`;
    render(createElement(ErrorMessageCard, { message: raw }));
    expect(screen.getByText('chat.errorBanner.replyFailed')).toBeTruthy();
    expect(screen.queryByText(raw)).toBeNull();
    fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
    expect(screen.getByText(raw)).toBeTruthy();
  });
});
