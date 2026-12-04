// Modified by the Kwork project.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ leadId: 'lead' as string | null }));
vi.mock('@/features/cc-agent/lib/orcaLeadWorkerAttention', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/features/cc-agent/lib/orcaLeadWorkerAttention')>()),
  findOrcaLeadSessionIdForWorker: () => mocks.leadId,
}));
vi.mock('@/lib/makerChatStore', () => ({ makerChatStore: {} }));
vi.mock('@/lib/makerTransport', () => ({ isRemoteSessionSticky: () => false }));
vi.mock('@/lib/sessionAttentionStore', () => ({}));
vi.mock('@/features/cc-agent/hooks/workerProjectionStore', () => ({}));

import { projectIdentityKeyForSession, type ProjectNode } from '@/features/cc-agent/lib/projectGrouping';
import {
  findSessionNotificationSession,
  resolveSessionEventNotification,
  sessionNotificationProject,
} from '@/lib/sessionEventNotification';

beforeEach(() => { mocks.leadId = 'lead'; });

describe('Orca session event notifications', () => {
  it.each(['claude-code', 'codex'])('notifies %s AWB / SSH Worker errors and awaiting independently and suppresses done', (agent) => {
    for (const workingDir of ['awb://project', 'ssh://host/project']) {
      const worker = { id: 'worker', title: 'Worker · reviewer', orcaRole: 'worker' as const, remoteHostId: 'awb', workingDir, agent };
      const sources = [[worker, { id: 'lead', title: 'Fix login' }]];
      for (const kind of ['error', 'needs-reply'] as const) {
        expect(resolveSessionEventNotification(worker, kind, sources, 'Unnamed')).toEqual({ title: 'Fix login · Worker · reviewer' });
      }
      expect(resolveSessionEventNotification(worker, 'done', sources, 'Unnamed')).toBeNull();
      expect(resolveSessionEventNotification(sources[0][1], 'done', sources, 'Unnamed')).toEqual({ title: 'Fix login' });
    }
  });

  it('excludes device-link Workers and uses a safe Worker title when the Lead is unavailable', () => {
    const worker = { id: 'worker', title: 'New Maker', orcaRole: 'worker' as const };
    expect(resolveSessionEventNotification({ ...worker, deviceLinkDeviceId: 'peer' }, 'error', [], 'Unnamed')).toBeNull();
    mocks.leadId = null;
    expect(resolveSessionEventNotification(worker, 'needs-reply', [], 'Unnamed')).toEqual({ title: 'Unnamed' });
  });

  it('keeps review tasks silent and finds the Lead title outside the visible sidebar bucket', () => {
    expect(resolveSessionEventNotification({ id: 'review', source: 'review' }, 'error', [], 'Unnamed')).toBeNull();
    const worker = { id: 'worker', title: 'Worker', orcaRole: 'worker' as const };
    expect(resolveSessionEventNotification(worker, 'error', [[{ id: 'lead', title: 'New Maker' }], [{ id: 'lead', title: 'Named lead' }]], 'Unnamed')).toEqual({ title: 'Named lead · Worker' });
  });
});

describe('findSessionNotificationSession', () => {
  it('looks up a notification session across multiple snapshots', () => {
    const localVisible = [{ id: 'visible', title: 'Visible' }];
    const allLocal = [{ id: 'archived', title: 'Renamed archived task' }];

    expect(findSessionNotificationSession('archived', [localVisible, allLocal])).toEqual(
      allLocal[0],
    );
    expect(findSessionNotificationSession('missing', [localVisible, allLocal])).toBeNull();
  });

  it('prefers a named snapshot when the visible snapshot still has the draft title', () => {
    const visible = [{ id: 'same-session', title: 'New Maker' }];
    const complete = [{ id: 'same-session', title: 'Renamed task' }];

    expect(findSessionNotificationSession('same-session', [visible, complete])).toEqual(
      complete[0],
    );
  });
});

describe('sessionNotificationProject', () => {
  const local = { workingDir: '/work/epm-platform', remoteHostId: undefined, deviceLinkDeviceId: undefined };
  const project = {
    projectKey: projectIdentityKeyForSession(local)!,
    scope: 'local',
    workingDir: '/work/epm-platform',
    remoteHostId: null,
    deviceLinkDeviceId: null,
    deviceLinkDeviceName: null,
    deviceLinkConnectionStatus: null,
    remoteMachineIdentity: null,
    displayName: 'epm-platform',
    segments: 1,
    sessions: [],
    latestActivityAt: '',
  } satisfies ProjectNode;

  it('uses the display name of a local project', () => {
    expect(sessionNotificationProject(local, [project])).toBe('epm-platform');
  });

  it.each([
    { workingDir: 'awb://kwork', remoteHostId: 'awb' },
    { workingDir: 'ssh://dev/work/kwork', remoteHostId: 'dev' },
  ])('keeps the project name without the machine suffix for $workingDir', (remote) => {
    const session = { ...local, ...remote };
    const remoteProject: ProjectNode = {
      ...project,
      projectKey: projectIdentityKeyForSession(session)!,
      scope: 'remote',
      workingDir: remote.workingDir,
      remoteHostId: remote.remoteHostId,
      remoteMachineIdentity: {
        kind: 'ssh',
        label: remote.remoteHostId,
        detail: null,
        displayLabel: remote.remoteHostId,
      },
      displayName: 'work/Kwork',
      segments: 2,
    };
    expect(sessionNotificationProject(session, [project, remoteProject])).toBe('work/Kwork');
  });

  it('is null for sessions outside any project, or when the session is unknown', () => {
    expect(sessionNotificationProject({ ...local, workingDir: '/work/elsewhere' }, [project])).toBeNull();
    expect(sessionNotificationProject({ ...local, workingDir: null as unknown as string }, [project])).toBeNull();
    expect(sessionNotificationProject(null, [project])).toBeNull();
  });
});
