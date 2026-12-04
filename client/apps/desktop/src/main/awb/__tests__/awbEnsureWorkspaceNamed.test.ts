/**
 * awbEnsureWorkspaceNamed must be idempotent: existing workspace create
 * must not fail `@` / file-browser scans.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../ipc.js', () => ({ broadcastAwbWorkspaceChanged: vi.fn() }));

import { AwbHttpError } from '../httpClient.js';
import {
  awbEnsureWorkspaceNamedWithClient,
  isAwbWorkspaceAlreadyExistsError,
} from '../fsBridge.js';

describe('isAwbWorkspaceAlreadyExistsError', () => {
  it('matches server create race body', () => {
    expect(
      isAwbWorkspaceAlreadyExistsError(
        new AwbHttpError('workspace already exists: agentim-recon-3', 'workspace_error', 400),
      ),
    ).toBe(true);
  });

  it('rejects unrelated errors', () => {
    expect(
      isAwbWorkspaceAlreadyExistsError(new AwbHttpError('workspace not found', 'not_found', 404)),
    ).toBe(false);
    expect(isAwbWorkspaceAlreadyExistsError(new Error('network down'))).toBe(false);
  });
});

/** 测试 mock 的具体 rpc 无法满足 `<T>(method, params?) => Promise<T>` 泛型签名。 */
type AwbRpcClient = Parameters<typeof awbEnsureWorkspaceNamedWithClient>[0];
const asClient = (rpc: unknown): AwbRpcClient => ({ rpc } as AwbRpcClient);

describe('awbEnsureWorkspaceNamedWithClient', () => {
  it('returns when workspace already listed', async () => {
    const rpc = vi.fn(async (method: string) => {
      if (method === 'workspace_list') {
        return { workspaces: [{ name: 'agentim-recon-3' }, { name: 'default' }] };
      }
      throw new Error(`unexpected ${method}`);
    });
    await awbEnsureWorkspaceNamedWithClient(asClient(rpc), 'agentim-recon-3');
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith('workspace_list');
  });

  it('creates when missing from list', async () => {
    const rpc = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'workspace_list') return { workspaces: [{ name: 'default' }] };
      if (method === 'workspace_create') return { id: 'ws_1', name: params?.name };
      throw new Error(`unexpected ${method}`);
    });
    await awbEnsureWorkspaceNamedWithClient(asClient(rpc), 'agentim-recon-3');
    expect(rpc).toHaveBeenCalledWith('workspace_create', { name: 'agentim-recon-3' });
  });

  it('treats create already-exists as success (list race / flaky list)', async () => {
    const rpc = vi.fn(async (method: string) => {
      if (method === 'workspace_list') return { workspaces: [] };
      if (method === 'workspace_create') {
        throw new AwbHttpError(
          'workspace already exists: agentim-recon-3',
          'workspace_error',
          400,
        );
      }
      throw new Error(`unexpected ${method}`);
    });
    await expect(
      awbEnsureWorkspaceNamedWithClient(asClient(rpc), 'agentim-recon-3'),
    ).resolves.toBeUndefined();
  });

  it('still creates after workspace_list failure, then swallows already-exists', async () => {
    const rpc = vi.fn(async (method: string) => {
      if (method === 'workspace_list') {
        throw new AwbHttpError('timeout', 'rpc_error', 0);
      }
      if (method === 'workspace_create') {
        throw new AwbHttpError(
          'workspace already exists: epm-platform-ai',
          'workspace_error',
          400,
        );
      }
      throw new Error(`unexpected ${method}`);
    });
    await expect(
      awbEnsureWorkspaceNamedWithClient(asClient(rpc), 'epm-platform-ai'),
    ).resolves.toBeUndefined();
  });

  it('rethrows non-exists create failures', async () => {
    const rpc = vi.fn(async (method: string) => {
      if (method === 'workspace_list') return { workspaces: [] };
      if (method === 'workspace_create') {
        throw new AwbHttpError('invalid workspace name', 'workspace_error', 400);
      }
      throw new Error(`unexpected ${method}`);
    });
    await expect(awbEnsureWorkspaceNamedWithClient(asClient(rpc), 'bad/name')).rejects.toMatchObject({
      message: 'invalid workspace name',
    });
  });

  it('does not create when createIfMissing is false and workspace is absent', async () => {
    const rpc = vi.fn(async (method: string) => {
      if (method === 'workspace_list') return { workspaces: [{ name: 'default' }] };
      throw new Error(`unexpected ${method}`);
    });
    await expect(
      awbEnsureWorkspaceNamedWithClient(asClient(rpc), 'alice-only', { createIfMissing: false }),
    ).rejects.toMatchObject({
      code: 'AWB_WORKSPACE_NOT_FOUND',
      workspace: 'alice-only',
    });
    expect(rpc).not.toHaveBeenCalledWith('workspace_create', expect.anything());
  });
});
