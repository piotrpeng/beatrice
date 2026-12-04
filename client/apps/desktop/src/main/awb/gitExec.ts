/**
 * AWB git_exec RPC adapter for the review panel.
 *
 * The Server runs the command as the operator inside the workspace; argv is a
 * positional array (never a shell line) and stdout comes back base64 so binary
 * blobs survive JSON.
 */

import { getAwbClientOrThrow } from './fsBridge.js';

export interface AwbGitExecRequest {
  /** Workspace name (from the session's `awb://<ws>/…` workdir). */
  workspace: string;
  /** Workspace-root-relative cwd; '' = workspace root. */
  cwd: string;
  argv: readonly string[];
  stdin?: string;
  timeoutMs?: number;
  maxStdoutBytes?: number;
}

export interface AwbGitExecResult {
  exitCode: number;
  stdout: Buffer;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
  /** Absolute Server path of the workspace root — used to map cwd ↔ rel path. */
  workspaceRoot: string;
}

interface AwbGitExecWire {
  exitCode?: number;
  stdoutBase64?: string;
  stderr?: string;
  truncated?: boolean;
  timedOut?: boolean;
  workspaceRoot?: string;
}

interface AwbGitExecBatchWire {
  results?: AwbGitExecWire[];
  workspaceRoot?: string;
}

const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
export const AWB_GIT_EXEC_BATCH_LIMIT = 32;

function decodeWire(res: AwbGitExecWire | null | undefined, fallbackRoot = ''): AwbGitExecResult {
  const encoded = (res?.stdoutBase64 ?? '').trim();
  if (encoded && !BASE64_RE.test(encoded)) {
    throw new Error('Kwork Server returned an invalid git response');
  }
  return {
    exitCode: typeof res?.exitCode === 'number' ? res.exitCode : 128,
    stdout: Buffer.from(encoded, 'base64'),
    stderr: typeof res?.stderr === 'string' ? res.stderr : '',
    truncated: Boolean(res?.truncated),
    timedOut: Boolean(res?.timedOut),
    workspaceRoot:
      typeof res?.workspaceRoot === 'string' && res.workspaceRoot
        ? res.workspaceRoot
        : fallbackRoot,
  };
}

function rpcParams(request: AwbGitExecRequest): Record<string, unknown> {
  return {
    cwd: request.cwd || undefined,
    argv: [...request.argv],
    ...(request.stdin === undefined ? {} : { stdin: request.stdin }),
    ...(request.timeoutMs === undefined
      ? {}
      : { timeout_sec: Math.max(1, Math.ceil(request.timeoutMs / 1000)) }),
    ...(request.maxStdoutBytes === undefined ? {} : { max_stdout_bytes: request.maxStdoutBytes }),
  };
}

export async function awbGitExec(request: AwbGitExecRequest): Promise<AwbGitExecResult> {
  const client = getAwbClientOrThrow();
  const res = await client.rpc<AwbGitExecWire>('git_exec', {
    workspace: request.workspace,
    ...rpcParams(request),
  });
  return decodeWire(res);
}

export async function awbGitExecBatch(
  workspace: string,
  requests: readonly AwbGitExecRequest[],
): Promise<AwbGitExecResult[]> {
  if (requests.length === 0) return [];
  if (requests.length === 1) return [await awbGitExec(requests[0])];
  const client = getAwbClientOrThrow();
  const res = await client.rpc<AwbGitExecBatchWire>('git_exec', {
    workspace,
    commands: requests.map((request) => rpcParams(request)),
  });
  const rows = Array.isArray(res?.results) ? res.results : [];
  if (rows.length !== requests.length) {
    throw new Error('Kwork Server returned a mismatched git batch');
  }
  const root = typeof res?.workspaceRoot === 'string' ? res.workspaceRoot : '';
  return rows.map((row) => decodeWire(row, root));
}
