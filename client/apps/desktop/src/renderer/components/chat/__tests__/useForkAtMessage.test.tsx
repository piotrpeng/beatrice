// @vitest-environment jsdom
// Modified by the Kwork project.

import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  confirm: vi.fn(),
  forkAtMessage: vi.fn(),
  navigate: vi.fn(),
  emitRefresh: vi.fn(),
  reportSessionNavigation: vi.fn(),
  getSession: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('react-router-dom', () => ({
  useNavigate: () => mocks.navigate,
}));

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: mocks.confirm }),
}));

vi.mock('@/lib/sessionService', () => ({
  forkAtMessage: mocks.forkAtMessage,
  get: mocks.getSession,
}));

vi.mock('@/lib/composerDraftStore', () => ({
  saveDraft: vi.fn(),
}));

vi.mock('@/lib/sessionsBus', () => ({
  emitRefresh: mocks.emitRefresh,
}));

vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  getSessionDeviceId: () => undefined,
}));

vi.mock('@/features/device-link/refreshRemoteSessions', () => ({
  refreshRemoteDeviceSessions: vi.fn(),
}));

vi.mock('@/features/cc-agent/embeddedSessionNavigation', () => ({
  useSessionNavigationMode: () => 'route-owner',
  useSessionNavigationIntent: () => mocks.reportSessionNavigation,
}));

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn() }),
}));

import { useForkAtMessage } from '../useForkAtMessage';

describe('useForkAtMessage introduction dialog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.forkAtMessage.mockResolvedValue({ id: 'new-session' });
    // 缺省是本机会话：走原来的「确认框 + 跳转新任务」那条路。
    mocks.getSession.mockResolvedValue({ workingDir: '/local/project', remoteHostId: null });
  });

  it('introduces the feature and only creates a conversation after confirmation', async () => {
    mocks.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const { result } = renderHook(() =>
      useForkAtMessage({
        sessionId: 'source-session',
        messageClientId: 'message-1',
      }),
    );

    const onConfirmed = vi.fn();
    await act(async () => result.current({ onConfirmed }));
    expect(mocks.confirm).toHaveBeenLastCalledWith({
      title: 'chat.messageActionBar.forkConfirmTitle',
      description: 'chat.messageActionBar.forkConfirmDescription',
      confirmText: 'chat.messageActionBar.forkConfirm',
      cancelText: 'chat.messageActionBar.forkCancel',
      autoFocusConfirm: true,
    });
    expect(mocks.forkAtMessage).not.toHaveBeenCalled();
    expect(onConfirmed).not.toHaveBeenCalled();

    await act(async () => result.current({ onConfirmed }));
    expect(onConfirmed).toHaveBeenCalledTimes(1);
    expect(mocks.forkAtMessage).toHaveBeenCalledWith('source-session', 'message-1');
    expect(mocks.emitRefresh).toHaveBeenCalledTimes(1);
    expect(mocks.reportSessionNavigation).toHaveBeenCalledWith('new-session', 'new-session');
    expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/new-session');
  });

  it.each([
    ['AWB 项目', { workingDir: 'awb://demo', remoteHostId: 'awb' }],
    ['SSH 项目', { workingDir: 'ssh://build-box/srv/app', remoteHostId: 'build-box' }],
  ])('%s：与本机会话同一条路——确认框后走 forkAtMessage 跳转新任务', async (_label, session) => {
    // 分流在 main 侧 forkSessionAtMessage 做(AWB/SSH 跳过本机 SDK fork、保留
    // 校验与历史复制);renderer 对所有会话都是同一个入口,不再有 AWB 特殊分支。
    mocks.getSession.mockResolvedValue(session);
    mocks.confirm.mockResolvedValue(true);
    const { result } = renderHook(() =>
      useForkAtMessage({ sessionId: 'source-session', messageClientId: 'message-1' }),
    );

    await act(async () => result.current());
    expect(mocks.confirm).toHaveBeenCalled();
    expect(mocks.forkAtMessage).toHaveBeenCalledWith('source-session', 'message-1');
    expect(mocks.emitRefresh).toHaveBeenCalledTimes(1);
    expect(mocks.reportSessionNavigation).toHaveBeenCalledWith('new-session', 'new-session');
    expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/new-session');
  });
});
