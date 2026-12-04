// Modified by the Kwork project.
import { describe, expect, it } from 'vitest';

import { canUseLocalAttachmentPicker } from '../components/new-chat/localAttachmentPicker';

describe('canUseLocalAttachmentPicker', () => {
  it('allows a local new-chat draft before a session exists', () => {
    expect(canUseLocalAttachmentPicker({})).toBe(true);
  });

  it('waits for an existing session identity before exposing controller-local files', () => {
    expect(
      canUseLocalAttachmentPicker({
        sessionId: 'session-loading',
        runtimeAgentKind: null,
      }),
    ).toBe(false);
  });

  it('allows an existing session after its local runtime identity resolves', () => {
    expect(
      canUseLocalAttachmentPicker({
        sessionId: 'session-local',
        runtimeAgentKind: 'claude-code',
      }),
    ).toBe(true);
  });

  it('rejects a real remote host and device-link execution contexts', () => {
    expect(
      canUseLocalAttachmentPicker({
        sessionId: 'session-remote',
        runtimeAgentKind: 'claude-code',
        workingDir: null,
        remoteHostId: 'ssh-host',
      }),
    ).toBe(false);
    expect(
      canUseLocalAttachmentPicker({
        runtimeAgentKind: 'codex',
        deviceLinkDeviceId: 'remote-device',
      }),
    ).toBe(false);
  });

  // 上传链路(ChatInput → awbAttachmentWorkdir → fileBrowser.uploadLocal)对两种
  // Server 工作目录都通,入口不该只对 awb:// 开。
  it.each([
    ['awb://ws', 'awb'],
    ['ssh://web-1/srv/app', 'web-1'],
  ])(
    'allows Server-backed sessions so composer can pick local files for upload (%s)',
    (workingDir, remoteHostId) => {
      expect(
        canUseLocalAttachmentPicker({
          sessionId: 'session-server',
          runtimeAgentKind: 'claude-code',
          workingDir,
          remoteHostId,
        }),
      ).toBe(true);
    },
  );
});
