import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  put: vi.fn(),
  ensure: vi.fn(async () => 'sess_server'),
}));

vi.mock('../controlPlane.js', () => ({
  createAwbNodeClient: () => ({
    whoami: async () => ({ personal_root: '/data/operators/alice' }),
    rpc: mocks.rpc,
    fsOperatorPut: mocks.put,
  }),
}));

vi.mock('../chatTransport.js', () => ({
  ensureAwbServerSession: mocks.ensure,
}));

import { AwbHttpError } from '../httpClient.js';
import { placeImportedSessionOnServer, serverTranscriptPath } from '../importedSessionResume.js';

const THREAD = '01a123b1-4dfb-7130-bcea-0f5efa76f8ee';

describe('serverTranscriptPath', () => {
  it('puts a Codex rollout under the Server CODEX_HOME date dirs, keeping its file name', () => {
    expect(serverTranscriptPath({
      engine: 'codex',
      personalRoot: '/data/operators/alice',
      workspacePath: '/data/operators/alice/workspaces/demo',
      nativeId: THREAD,
      localPath: `C:\\Users\\a\\.codex\\sessions\\2026\\09\\10\\rollout-2026-09-10T10-00-00-${THREAD}.jsonl`,
    })).toBe(
      `/data/operators/alice/home/.xdt-server/v1/codex-home/sessions/2026/09/10/rollout-2026-09-10T10-00-00-${THREAD}.jsonl`,
    );
  });

  it('puts a Claude transcript under the project dir Claude derives from the Server workspace path', () => {
    expect(serverTranscriptPath({
      engine: 'claude',
      personalRoot: '/data/operators/alice',
      workspacePath: '/data/operators/alice/workspaces/my_proj.v2',
      nativeId: 'abc',
      localPath: '/home/a/.claude/projects/-home-a-proj/abc.jsonl',
    })).toBe(
      '/data/operators/alice/home/.xdt-server/v1/claude-home/projects/-data-operators-alice-workspaces-my-proj-v2/abc.jsonl',
    );
  });

  it('refuses a rollout whose name does not carry the thread id (Codex would not find it)', () => {
    expect(() => serverTranscriptPath({
      engine: 'codex',
      personalRoot: '/data/operators/alice',
      workspacePath: '/w',
      nativeId: THREAD,
      localPath: '/x/rollout-2026-09-10T10-00-00-other.jsonl',
    })).toThrow(/unexpected Codex rollout file name/);
  });
});

describe('placeImportedSessionOnServer', () => {
  let dir = '';
  let localPath = '';
  beforeEach(() => {
    vi.clearAllMocks();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-transcript-'));
    localPath = path.join(dir, `rollout-2026-09-10T10-00-00-${THREAD}.jsonl`);
    fs.writeFileSync(localPath, '{"type":"session_meta"}\n');
    mocks.rpc.mockImplementation(async (method: string) =>
      method === 'workspace_get' ? { path: '/data/operators/alice/workspaces/demo' } : {});
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const place = (): Promise<void> => placeImportedSessionOnServer({
    desktopSessionId: `codex-${THREAD}`,
    engine: 'codex',
    nativeId: THREAD,
    localPath,
    workingDir: 'awb://demo',
  });

  it('uploads without overwriting, then points the Server session resume id at the native thread', async () => {
    mocks.put.mockResolvedValue({ path: 'x', size: 24, written: true });
    await place();
    expect(mocks.put).toHaveBeenCalledWith(
      null,
      expect.stringMatching(/codex-home\/sessions\/2026\/09\/10\/rollout-.*\.jsonl$/),
      expect.objectContaining({ size: 24 }),
      false,
    );
    expect(mocks.ensure).toHaveBeenCalledWith(`codex-${THREAD}`, 'awb://demo', 'codex');
    expect(mocks.rpc).toHaveBeenCalledWith('session_set_resume', { session_id: 'sess_server', resume_id: THREAD });
  });

  it('keeps an existing Server copy (it may already have newer turns) and still binds', async () => {
    mocks.put.mockRejectedValue(new AwbHttpError('file exists', 'fs_exists', 409));
    await place();
    expect(mocks.rpc).toHaveBeenCalledWith('session_set_resume', { session_id: 'sess_server', resume_id: THREAD });
  });

  it('fails without binding when the upload fails', async () => {
    mocks.put.mockRejectedValue(new AwbHttpError('denied', 'fs_write_failed', 403));
    await expect(place()).rejects.toThrow('denied');
    expect(mocks.ensure).not.toHaveBeenCalled();
  });
});
