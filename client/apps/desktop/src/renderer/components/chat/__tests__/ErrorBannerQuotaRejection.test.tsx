// @vitest-environment jsdom

/**
 * AWB Server 额度闸拒发的横幅：Server 给的提示（含几点重置）原样显示。
 * 以前落到兜底分支，只显示「回复失败」、原文收在「查看详情」里，用户看着像没反应。
 */

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ErrorBanner } from '../ErrorBanner';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { exists: () => false } }),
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

const HINT = '本档 token 额度已用完（403 / 400），19:39 重置，请等待额度重置或联系管理员调整上限';

afterEach(cleanup);

describe('ErrorBanner quota rejection', () => {
  it.each(['cc', 'codex'] as const)('%s: 直接显示 Server 的额度提示', (agentKind) => {
    render(<ErrorBanner error={`[QUOTA_EXCEEDED] ${HINT}`} agentKind={agentKind} retryText="retry" onRetry={vi.fn()} />);

    expect(screen.getByText(HINT)).toBeTruthy();
    expect(screen.queryByText('chat.errorBanner.replyFailed')).toBeNull();
    expect(screen.queryByText('chat.errorBanner.networkShowRaw')).toBeNull();
  });
});
