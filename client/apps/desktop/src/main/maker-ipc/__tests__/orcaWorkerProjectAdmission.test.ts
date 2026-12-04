import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createOrcaWorkerProjectAdmission,
  type OrcaWorkerProjectAdmissionDeps,
  type OrcaWorkerProjectAdmissionLead,
} from '../orcaWorkerProjectAdmission.js';

let temporaryRoot: string;
const localLead: OrcaWorkerProjectAdmissionLead = { id: 'lead-1', workingDir: 'C:\\lead', remoteHostId: null };
const awbLead: OrcaWorkerProjectAdmissionLead = { id: 'lead-1', workingDir: 'awb://lead', remoteHostId: 'awb' };
const sshLead: OrcaWorkerProjectAdmissionLead = { id: 'lead-1', workingDir: 'ssh://web-1/srv/lead', remoteHostId: 'web-1' };

beforeEach(async () => {
  temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-project-admission-'));
});
afterEach(async () => {
  await fs.rm(temporaryRoot, { recursive: true, force: true });
});

function setup(overrides: Partial<OrcaWorkerProjectAdmissionDeps> = {}) {
  const probe = {
    listWorkspaces: vi.fn(async () => [
      { name: 'target', path: '/operators/marcus/workspaces/target' },
      { name: 'target-2', path: '/operators/marcus/workspaces/target-2' },
    ]),
    statRel: vi.fn(async (_workspace: string, _rel: string) => ({ type: 'directory' as 'file' | 'directory' })),
  };
  const deps: OrcaWorkerProjectAdmissionDeps = {
    createAwbWorkspaceProbe: vi.fn(async () => probe),
    sshStat: vi.fn(async () => ({ type: 'directory' as const })),
    isPluginEnabled: vi.fn(() => true),
    isManagedDialogueWorkspace: vi.fn(() => false),
    ...overrides,
  };
  return { deps, probe, validate: createOrcaWorkerProjectAdmission(deps) };
}

describe('Orca Worker target project admission', () => {
  it.each([awbLead, sshLead])('远端 Lead 沿用启动时的协同供给，不受后来关闭的用户默认影响', async (lead) => {
    const h = setup({ isPluginEnabled: () => false, isSessionCollabEnabled: () => true });
    expect(await h.validate('awb://target', lead)).toBe('awb://target');
  });

  it('启动时未供给协同的远端 Lead 不会因用户后来开启而获得权限', async () => {
    const h = setup({ isSessionCollabEnabled: () => false });
    await expect(h.validate('awb://target', awbLead)).rejects.toThrow('collaboration is disabled');
  });
  it('accepts and normalizes an existing absolute non-Git local directory using the target policy', async () => {
    const h = setup();
    const target = path.join(temporaryRoot, 'target');
    await fs.mkdir(target);
    const actual = await fs.realpath(target);
    expect(await h.validate(`  ${path.join(target, '.')}  `, localLead)).toBe(actual);
    const policyDirectory = actual.replace(/\\/g, '/');
    expect(h.deps.isPluginEnabled).toHaveBeenCalledWith('collab', policyDirectory);
    expect(h.deps.createAwbWorkspaceProbe).not.toHaveBeenCalled();
    expect(h.deps.sshStat).not.toHaveBeenCalled();
  });

  it.each(['relative/path', '', '   ', 'file://localhost/project'])(
    'rejects a non-absolute or unsupported local target %j before policy lookup', async (directory) => {
      const h = setup();
      await expect(h.validate(directory, localLead)).rejects.toThrow();
      expect(h.deps.isPluginEnabled).not.toHaveBeenCalled();
    });

  it.each(['missing', 'file'] as const)('rejects a local %s target', async (kind) => {
    const h = setup();
    const target = path.join(temporaryRoot, kind);
    if (kind === 'file') await fs.writeFile(target, 'not a directory');
    await expect(h.validate(target, localLead)).rejects.toThrow(kind === 'file' ? '不是目录' : '不存在');
    expect(h.deps.isPluginEnabled).not.toHaveBeenCalled();
  });

  it('denies a disabled target project even when the lead belongs to another enabled project', async () => {
    const h = setup({ isPluginEnabled: () => false });
    await expect(h.validate(temporaryRoot, localLead)).rejects.toThrow('collaboration is disabled');
  });

  it('uses global Collab policy for a main-verified managed dialogue target', async () => {
    const h = setup({ isManagedDialogueWorkspace: () => true });
    expect(await h.validate(temporaryRoot, localLead)).toBe(await fs.realpath(temporaryRoot));
    expect(h.deps.isPluginEnabled).toHaveBeenCalledWith('collab', undefined);
  });

  it('inherits managed worktree project policy from its base while retaining the actual runtime directory', async () => {
    const h = setup();
    const target = path.join(temporaryRoot, '.kwork-worktrees', 'worker');
    await fs.mkdir(target, { recursive: true });
    expect(await h.validate(target, localLead)).toBe(await fs.realpath(target));
    expect(h.deps.isPluginEnabled).toHaveBeenCalledWith('collab', (await fs.realpath(temporaryRoot)).replace(/\\/g, '/'));
  });

  it('checks explicit AWB targets on the Server even for a local lead and normalizes only after stat', async () => {
    const h = setup();
    expect(await h.validate('  awb://target/sub/./folder//  ', localLead)).toBe('awb://target/sub/folder');
    expect(h.probe.statRel).toHaveBeenCalledWith('target', 'sub/./folder');
    expect(h.deps.isPluginEnabled).toHaveBeenCalledWith('collab');
    expect(h.deps.sshStat).not.toHaveBeenCalled();
  });

  it('accepts an existing AWB workspace root using the authoritative workspace ledger', async () => {
    const h = setup();
    expect(await h.validate('awb://target/', awbLead)).toBe('awb://target');
    expect(h.probe.listWorkspaces).toHaveBeenCalledOnce();
    expect(h.probe.statRel).not.toHaveBeenCalled();
  });

  it('reverse maps an AWB lead Server absolute target with the existing longest-prefix mapper', async () => {
    const h = setup();
    expect(await h.validate('/operators/marcus/workspaces/target-2/sub', awbLead)).toBe('awb://target-2/sub');
    expect(h.probe.statRel).toHaveBeenCalledWith('target-2', 'sub');
  });

  it('rejects Server absolute targets outside the operator workspace ledger', async () => {
    const h = setup();
    await expect(h.validate('/etc', awbLead)).rejects.toThrow('不在任何 Kwork 工作区内');
    expect(h.deps.isPluginEnabled).not.toHaveBeenCalled();
  });

  it.each(['missing-workspace', 'missing-directory', 'file', 'server-unavailable'] as const)(
    'fails closed for an AWB %s', async (failure) => {
      const h = setup();
      let directory = 'awb://target/sub';
      if (failure === 'missing-workspace') directory = 'awb://unknown/sub';
      if (failure === 'missing-directory') h.probe.statRel.mockRejectedValue(new Error('NOT_FOUND'));
      if (failure === 'file') h.probe.statRel.mockResolvedValue({ type: 'file' });
      if (failure === 'server-unavailable') h.probe.listWorkspaces.mockRejectedValue(new Error('unreachable'));
      await expect(h.validate(directory, awbLead)).rejects.toThrow();
      expect(h.deps.isPluginEnabled).not.toHaveBeenCalled();
    });

  it.each(['awb://target/sub/../../outside', 'awb://target/linked/../safe'])(
    'does not normalize away Server path validation for %s', async (directory) => {
      const h = setup();
      h.probe.statRel.mockRejectedValue(Object.assign(new Error('fs_path_escape'), { code: 'fs_path_escape' }));
      await expect(h.validate(directory, awbLead)).rejects.toThrow();
      expect(h.probe.statRel).toHaveBeenCalledWith('target', directory.slice('awb://target/'.length));
      expect(h.deps.isPluginEnabled).not.toHaveBeenCalled();
    });

  it('rejects an escaping AWB relative path even if a permissive probe accidentally reports a directory', async () => {
    const h = setup();
    await expect(h.validate('awb://target/../../outside', awbLead)).rejects.toThrow();
    expect(h.deps.isPluginEnabled).not.toHaveBeenCalled();
  });

  it('rejects an AWB symlink rejected by the Server without retrying through local fs or another workspace', async () => {
    const h = setup();
    h.probe.statRel.mockRejectedValue(Object.assign(new Error('fs_path_escape'), { code: 'fs_path_escape' }));
    await expect(h.validate('awb://target/escape-link', localLead)).rejects.toThrow();
    expect(h.probe.statRel).toHaveBeenCalledOnce();
    expect(h.deps.sshStat).not.toHaveBeenCalled();
  });

  it.each([localLead, awbLead, sshLead])('preserves SSH target identity for lead $workingDir and probes the remote project', async (lead) => {
    const h = setup();
    expect(await h.validate('  ssh://web-2/srv/target///  ', lead)).toBe('ssh://web-2/srv/target');
    expect(h.deps.sshStat).toHaveBeenCalledWith('ssh://web-2/srv/target', '');
    expect(h.deps.createAwbWorkspaceProbe).not.toHaveBeenCalled();
    expect(h.deps.isPluginEnabled).toHaveBeenCalledWith('collab');
  });

  it.each(['file', 'unreachable'] as const)('fails closed for an SSH %s without checking a scratch workspace', async (kind) => {
    const h = setup();
    if (kind === 'file') vi.mocked(h.deps.sshStat!).mockResolvedValue({ type: 'file' });
    else vi.mocked(h.deps.sshStat!).mockRejectedValue(new Error('SSH host unavailable'));
    await expect(h.validate('ssh://web-2/srv/target', sshLead)).rejects.toThrow();
    expect(h.deps.createAwbWorkspaceProbe).not.toHaveBeenCalled();
    expect(h.deps.isPluginEnabled).not.toHaveBeenCalled();
  });

  it.each(['ssh://', 'ssh://awb/srv/project'])(
    'rejects an invalid SSH project identity %s before probing', async (directory) => {
      const h = setup();
      await expect(h.validate(directory, sshLead)).rejects.toThrow();
      expect(h.deps.sshStat).not.toHaveBeenCalled();
    });

  it.each(['awb://target', 'ssh://web-2/srv/target'])(
    'enforces the same global remote Collab switch for %s', async (directory) => {
      const h = setup({ isPluginEnabled: () => false });
      await expect(h.validate(directory, localLead)).rejects.toThrow('collaboration is disabled');
    });
});
