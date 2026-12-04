/**
 * Team 模式的控制面接口（渲染进程侧）。所有请求经 main 的 `team:request`，路径以 `/team/v1/` 开头。
 *
 *   const issues = await teamApi.get<TeamIssue[]>(`/team/v1/spaces/${spaceId}/issues`);
 *   await teamApi.post(`/team/v1/issues/${id}/comments`, { content });
 */

export class TeamApiError extends Error {
  readonly code: string;
  readonly status: number;
  readonly data: unknown;

  constructor(message: string, code: string, status: number, data?: unknown) {
    super(message);
    this.name = 'TeamApiError';
    this.code = code;
    this.status = status;
    this.data = data;
  }
}

/** main 把服务端错误编码成 JSON 塞进 message（Electron 只透传 message）。 */
export function decodeTeamError(error: unknown): TeamApiError {
  if (error instanceof TeamApiError) return error;
  const raw = error instanceof Error ? error.message : String(error);
  const start = raw.indexOf('{"team":true');
  if (start >= 0) {
    try {
      const parsed = JSON.parse(raw.slice(start)) as { message: string; code: string; status: number; data?: unknown };
      return new TeamApiError(parsed.message, parsed.code, parsed.status, parsed.data);
    } catch {
      // fallthrough
    }
  }
  return new TeamApiError(raw, 'unknown', 0);
}

const canceledRead = () => new DOMException('Request canceled', 'AbortError');

async function cancellable<T>(read: (readId?: string) => Promise<unknown>, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) throw canceledRead();
  const readId = signal ? crypto.randomUUID() : null;
  const cancel = () => {
    if (readId) void window.electronAPI.team.cancelRequest(readId).catch(() => undefined);
  };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    const result = await read(readId ?? undefined);
    if (signal?.aborted) throw canceledRead();
    return result as T;
  } catch (error) {
    const decoded = decodeTeamError(error);
    if (signal?.aborted || decoded.code === 'request_canceled') throw canceledRead();
    throw decoded;
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
}

function call<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  return cancellable<T>((readId) =>
    readId ? window.electronAPI.team.request(method, path, body, readId) : window.electronAPI.team.request(method, path, body),
  signal);
}

type ProjectDownloadProgress = Parameters<Parameters<typeof window.electronAPI.fileBrowser.onDownloadProgress>[0]>[0];
type ProjectDownloadOptions = { signal: AbortSignal; onProgress: (progress: ProjectDownloadProgress) => void };

export const teamApi = {
  get: <T>(path: string, signal?: AbortSignal) => call<T>('GET', path, undefined, signal),
  post: <T>(path: string, body?: unknown) => call<T>('POST', path, body ?? {}),
  put: <T>(path: string, body?: unknown) => call<T>('PUT', path, body ?? {}),
  patch: <T>(path: string, body?: unknown) => call<T>('PATCH', path, body ?? {}),
  del: <T>(path: string, body?: unknown) => call<T>('DELETE', path, body),
  upload: async <T>(
    spaceId: string,
    file:
      | { filePath: string; filename?: string; contentType?: string; guestCommentId?: string }
      | { filename: string; contentType?: string; base64: string; guestCommentId?: string },
  ): Promise<T> => {
    try {
      return (await window.electronAPI.team.upload(spaceId, file)) as T;
    } catch (error) {
      throw decodeTeamError(error);
    }
  },
  openBlob: async (blobId: string, filename: string): Promise<void> => {
    try {
      await window.electronAPI.team.openBlob(blobId, filename);
    } catch (error) {
      throw decodeTeamError(error);
    }
  },
  /** 附件「下载」：弹另存为；用户取消返回 false */
  saveBlob: async (blobId: string, filename: string): Promise<boolean> => {
    try {
      return !(await window.electronAPI.team.saveBlob(blobId, filename)).canceled;
    } catch (error) {
      throw decodeTeamError(error);
    }
  },
  /** 应用内预览：文件字节（超过 30 MB 报 413 team_preview_too_large） */
  readBlob: (blobId: string, signal?: AbortSignal): Promise<Uint8Array> => cancellable((id) =>
    id ? window.electronAPI.team.readBlob(blobId, id) : window.electronAPI.team.readBlob(blobId), signal),
  readBlobThumbnail: (blobId: string, signal: AbortSignal): Promise<Uint8Array> => cancellable((id) =>
    window.electronAPI.team.readBlobThumbnail(blobId, id), signal),
  /** 项目文件（共享文件夹 / Git 只读浏览）：用系统程序打开、另存为、读字节预览、从本机上传 */
  openProjectFile: async (url: string, filename: string): Promise<void> => {
    try {
      await window.electronAPI.team.openProjectFile(url, filename);
    } catch (error) {
      throw decodeTeamError(error);
    }
  },
  saveProjectFile: async (url: string, filename: string, options?: ProjectDownloadOptions): Promise<boolean> => {
    if (!options) {
      try {
        return !(await window.electronAPI.team.saveProjectFile(url, filename)).canceled;
      } catch (error) {
        throw decodeTeamError(error);
      }
    }
    if (options.signal.aborted) return false;
    const id = crypto.randomUUID();
    const unsubscribe = window.electronAPI.fileBrowser.onDownloadProgress((progress) => {
      if (progress.downloadId === id) options.onProgress(progress);
    });
    const cancel = () => { void window.electronAPI.team.cancelRequest(id).catch(() => undefined); };
    options.signal.addEventListener('abort', cancel, { once: true });
    try {
      return !(await window.electronAPI.team.saveProjectFile(url, filename, id)).canceled;
    } catch (error) {
      if (options.signal.aborted) return false;
      throw decodeTeamError(error);
    } finally {
      unsubscribe();
      options.signal.removeEventListener('abort', cancel);
    }
  },
  readProjectFile: (url: string, signal?: AbortSignal): Promise<Uint8Array> => cancellable((id) =>
    id ? window.electronAPI.team.readProjectFile(url, id) : window.electronAPI.team.readProjectFile(url), signal),
  uploadToSharedFolder: async (resourceId: string, destDir: string, paths: string[]) => {
    try {
      return await window.electronAPI.team.uploadToSharedFolder(resourceId, destDir, paths);
    } catch (error) {
      throw decodeTeamError(error);
    }
  },
  /** HTML 交给隔离页托管（见 main/team/ipc.ts），返回 iframe 地址；用完 unmountHtml */
  mountHtml: (html: string): Promise<string> => window.electronAPI.team.mountHtmlPreview(html),
  unmountHtml: (url: string): Promise<boolean> => window.electronAPI.team.unmountHtmlPreview(url),
};

/** 拼查询串，跳过空值。 */
export function qs(params: Record<string, string | number | boolean | null | undefined>): string {
  const parts = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  return parts.length ? `?${parts.join('&')}` : '';
}
