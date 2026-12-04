// @vitest-environment jsdom

/**
 * 「模型在目录里有、网关供不出来」横幅分支。
 *
 * 关键判据是**分支优先级**：终端原文含 "503"，`isNetworkishErrorMessage` 本来也会命中，
 * 如果 model-unavailable 分支不排在网络分支之前，用户看到的就是「网络不可达」这种错文案。
 * 所以这里既断言命中了专属文案，也断言**没有**落到网络文案上。
 */

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ErrorBanner } from '../ErrorBanner';
import { MODEL_UNAVAILABLE_REASON } from '../../../../shared/modelUnavailableError';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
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

/** New API 系网关「模型没挂在任何渠道上」的真实原文（含 503）。 */
const GATEWAY_503_MESSAGE =
  'API Error: 503 No available channel for model grok-4.6 under group vip (distributor)';

afterEach(cleanup);

describe('ErrorBanner model-unavailable', () => {
  it('takes the dedicated branch instead of the network one for the 503 wording', () => {
    render(
      <ErrorBanner
        error={GATEWAY_503_MESSAGE}
        errorReason={MODEL_UNAVAILABLE_REASON}
        retryText="retry this turn"
        onRetry={vi.fn()}
        modelId="grok-4.6"
      />,
    );

    expect(screen.getByText('chat.errorBanner.modelUnavailable')).toBeTruthy();
    // 含 "503" 会被 isNetworkishError 命中 —— 专属分支必须抢在前面。
    expect(screen.queryByText('chat.errorBanner.networkUnreachable')).toBeNull();
    expect(screen.queryByText('chat.errorBanner.networkUnreachableNoRetry')).toBeNull();
  });

  it('hides Retry — resending the same model is a guaranteed re-failure', () => {
    render(
      <ErrorBanner
        error={GATEWAY_503_MESSAGE}
        errorReason={MODEL_UNAVAILABLE_REASON}
        retryText="retry this turn"
        onRetry={vi.fn()}
        modelId="grok-4.6"
      />,
    );

    expect(screen.queryByText('chat.errorBanner.retry')).toBeNull();
  });

  it('falls back to the model-less copy when the session has no model id', () => {
    render(
      <ErrorBanner
        error={GATEWAY_503_MESSAGE}
        errorReason={MODEL_UNAVAILABLE_REASON}
        retryText="retry this turn"
        onRetry={vi.fn()}
      />,
    );

    expect(screen.getByText('chat.errorBanner.modelUnavailableNoModel')).toBeTruthy();
  });
});
