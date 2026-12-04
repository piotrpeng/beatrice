/**
 * host-transfer —— host_upload / host_download 的 Server 那一头。
 *
 * Server 一侧不限工作区:执行节点以 operator 身份在它的沙箱里读写,operator 自己
 * 够得着的都行(见 server awb_node/workspace/operator_fs.py)。相对路径挂在会话
 * 工作区下。本机一侧(覆盖保护、原子落盘)在 host-exec.ts,本模块只管和 Server
 * 说话 —— 单独成文件是为了不让 host-exec 直接依赖 AWB 登录态那条链。
 */

import { AwbHttpClient } from '../awb/httpClient.js';
import {
  assertBoundAwbFsContextCurrent,
  awbRpcPath,
  awbUploadSourceFromBufferFile,
  awbWorkdirScope,
  captureBoundAwbFsContext,
  getAwbUploadMaxBytes,
} from '../awb/fsBridge.js';

export interface HostServerFiles {
  maxUploadBytes(): Promise<number>;
  /** 把本机文件 `localPath`(`size` 字节)写到 Server 的 `serverPath`。 */
  put(
    localPath: string,
    size: number,
    serverPath: string,
    overwrite: boolean,
  ): Promise<{ path: string; size: number }>;
  /** 逐块读 Server 上的 `serverPath`。 */
  get(serverPath: string, onChunk: (chunk: Uint8Array) => Promise<void>): Promise<void>;
}

/** Server 路径 → 请求参数。绝对路径原样;相对路径挂在会话工作区(含 worktree 子路径)下。 */
export function serverTarget(
  serverPath: string,
  workdir: string | null,
): { workspace: string | null; path: string } {
  const raw = serverPath.trim().replace(/\\/g, '/');
  if (raw.startsWith('/')) return { workspace: null, path: raw };
  if (!workdir) throw new Error(`Server 路径要写绝对路径: ${serverPath}`);
  const scope = awbWorkdirScope(workdir);
  return { workspace: scope.workspace, path: awbRpcPath(scope, raw) };
}

/**
 * 单次传输的总时限,与 ssh_upload / ssh_download 相同:低于 Claude / Codex 单次
 * 工具调用的 10 分钟,传不完就中断,本机临时文件由调用方清掉,Server 丢弃半截上传。
 */
export const TRANSFER_TIMEOUT_MS = 540_000;

/** 到时限就 abort;`done()` 清定时器。超时抛出的错误说清原因,而不是裸的 aborted。 */
function transferDeadline(timeoutMs: number): { signal: AbortSignal; done(): void; explain(err: unknown): unknown } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  return {
    signal: controller.signal,
    done: () => clearTimeout(timer),
    explain: (err) =>
      controller.signal.aborted
        ? new Error(`传输超过 ${Math.round(timeoutMs / 1000)} 秒被中断,目标文件保持原样`)
        : err,
  };
}

function explain(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

/**
 * `workdir` 是会话在 Server 上的工作目录(awbAttachmentWorkdir 的口径);返回
 * null 表示会话不在 Kwork Server 上,两个工具直接报错。
 */
export function createAwbServerFiles(
  workdir: () => string | null,
  timeoutMs: number = TRANSFER_TIMEOUT_MS,
): HostServerFiles {
  const requireWorkdir = (): string | null => {
    const current = workdir();
    if (current === null) {
      throw new Error('当前会话不在 Kwork Server 上，没有可传输的 Server 文件');
    }
    return current;
  };
  return {
    maxUploadBytes: getAwbUploadMaxBytes,
    async put(localPath, size, serverPath, overwrite) {
      const { workspace, path } = serverTarget(serverPath, requireWorkdir());
      const context = captureBoundAwbFsContext();
      const deadline = transferDeadline(timeoutMs);
      try {
        const res = await context.client.fsOperatorPut(
          workspace,
          path,
          awbUploadSourceFromBufferFile(localPath, size),
          overwrite,
          deadline.signal,
        );
        return { path: res.path, size: Number(res.size) || size };
      } catch (err) {
        throw explain(deadline.explain(err));
      } finally {
        deadline.done();
      }
    },
    async get(serverPath, onChunk) {
      const { workspace, path } = serverTarget(serverPath, requireWorkdir());
      const context = captureBoundAwbFsContext();
      const deadline = transferDeadline(timeoutMs);
      try {
        let response: Response;
        try {
          response = await context.client.fsOperatorGet(workspace, path, deadline.signal);
        } catch (err) {
          throw explain(err);
        }
        await readHostTransfer(response, deadline.signal, async (chunk) => {
          assertBoundAwbFsContextCurrent(context);
          await onChunk(chunk);
        });
      } catch (err) {
        throw deadline.explain(err);
      } finally {
        deadline.done();
      }
    },
  };
}

async function readHostTransfer(
  response: Response,
  signal: AbortSignal,
  onChunk: (chunk: Uint8Array) => Promise<void>,
): Promise<void> {
  const reader = response.body!.getReader();
  const stop = (): void => void reader.cancel().catch(() => undefined);
  signal.addEventListener('abort', stop, { once: true });
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      if (value?.byteLength) await onChunk(value);
    }
  } finally {
    signal.removeEventListener('abort', stop);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export function createEmployeeHostFiles(
  authorizedFile: () => { url: string; token: string; signal: AbortSignal },
): HostServerFiles {
  return {
    maxUploadBytes: getAwbUploadMaxBytes,
    async put(localPath, size) {
      const { url, token, signal } = authorizedFile();
      return new AwbHttpClient(url, token).fsDesktopHostPut(awbUploadSourceFromBufferFile(localPath, size), signal);
    },
    async get(_serverPath, onChunk) {
      const { url, token, signal } = authorizedFile();
      const response = await new AwbHttpClient(url, token).fsDesktopHostGet(signal);
      await readHostTransfer(response, signal, onChunk);
    },
  };
}
