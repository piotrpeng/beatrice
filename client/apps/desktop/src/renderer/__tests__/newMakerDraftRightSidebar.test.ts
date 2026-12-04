// Modified by the Kwork project.
import { describe, expect, it } from 'vitest';

import {
  composerDraftKeyForRightSidebarSession,
  resolveNewMakerDraftRightSidebar,
} from '@/features/cc-agent/newMakerDraftRightSidebar';
import { NEW_MAKER_DRAFT_KEY } from '@/features/cc-agent/newMakerDraftKeys';
import { AWB_REMOTE_HOST_ID } from '../../shared/awbProfile';
import {
  makeProjectDraftRightSidebarSessionId,
  parseProjectDraftRightSidebarSessionId,
} from '../../shared/rightSidebarDraftSession';

describe('New Maker draft right sidebar', () => {
  it('enables the right sidebar for local project-backed drafts', () => {
    const state = resolveNewMakerDraftRightSidebar({
      workingDir: '  C:\\Work\\XDMaker  ',
      remoteHostId: null,
      deviceLinkDeviceId: null,
    });

    expect(state).toEqual({
      available: true,
      sessionId: makeProjectDraftRightSidebarSessionId('C:\\Work\\XDMaker'),
      workdir: 'C:\\Work\\XDMaker',
      remoteHostId: null,
      deviceLinkDeviceId: null,
    });
  });

  it('enables the right sidebar for AWB project drafts without creating a real session first', () => {
    const state = resolveNewMakerDraftRightSidebar({
      workingDir: '  awb://agentim-recon-3  ',
      remoteHostId: AWB_REMOTE_HOST_ID,
      deviceLinkDeviceId: null,
    });

    expect(state).toEqual({
      available: true,
      sessionId: makeProjectDraftRightSidebarSessionId('awb://agentim-recon-3', AWB_REMOTE_HOST_ID),
      workdir: 'awb://agentim-recon-3',
      remoteHostId: AWB_REMOTE_HOST_ID,
      deviceLinkDeviceId: null,
    });
  });

  it('uses a per-project memory bucket instead of reusing one draft session id', () => {
    expect(makeProjectDraftRightSidebarSessionId('/repo/a')).not.toBe(
      makeProjectDraftRightSidebarSessionId('/repo/b'),
    );
  });

  it('enables the right sidebar for Server-hosted SSH project drafts', () => {
    const state = resolveNewMakerDraftRightSidebar({
      workingDir: '  ssh://web-1/srv/app  ',
      remoteHostId: 'web-1',
      deviceLinkDeviceId: null,
    });

    expect(state).toEqual({
      available: true,
      sessionId: makeProjectDraftRightSidebarSessionId('ssh://web-1/srv/app', 'web-1'),
      workdir: 'ssh://web-1/srv/app',
      remoteHostId: 'web-1',
      deviceLinkDeviceId: null,
    });
  });

  it('does not expose the full sidebar for dialogue or device-link drafts', () => {
    expect(
      resolveNewMakerDraftRightSidebar({
        workingDir: null,
        remoteHostId: null,
        deviceLinkDeviceId: null,
      }),
    ).toMatchObject({ available: false, sessionId: null, workdir: null });

    expect(
      resolveNewMakerDraftRightSidebar({
        workingDir: '   ',
        remoteHostId: null,
        deviceLinkDeviceId: null,
      }),
    ).toMatchObject({ available: false, sessionId: null, workdir: null });

    expect(
      resolveNewMakerDraftRightSidebar({
        workingDir: '/remote/app',
        remoteHostId: null,
        deviceLinkDeviceId: 'device-id',
      }),
    ).toMatchObject({ available: false, sessionId: null, workdir: null });
  });

  // browser-comment-chip:草稿页 bucket 的评论必须路由到可见 composer 的草稿键,
  // 真实会话原样返回(写错键 = toast 成功但胶囊不出现)。
  it('maps the project-draft bucket to NEW_MAKER_DRAFT_KEY and passes real sessions through', () => {
    expect(
      composerDraftKeyForRightSidebarSession(
        makeProjectDraftRightSidebarSessionId('/srv/app'),
      ),
    ).toBe(NEW_MAKER_DRAFT_KEY);
    expect(composerDraftKeyForRightSidebarSession('session-uuid-1')).toBe('session-uuid-1');
  });

  it('round-trips the draft workdir and host so main can read the draft workspace', () => {
    for (const [workdir, host] of [
      ['C:\\Work\\XDMaker', null],
      ['awb://agentim-recon-3/sub', AWB_REMOTE_HOST_ID],
      ['ssh://web-1/srv/app', 'web:1'],
    ] as const) {
      expect(
        parseProjectDraftRightSidebarSessionId(makeProjectDraftRightSidebarSessionId(workdir, host)),
      ).toEqual({ workdir, remoteHostId: host });
    }
    expect(parseProjectDraftRightSidebarSessionId('session-uuid-1')).toBeNull();
  });
});
