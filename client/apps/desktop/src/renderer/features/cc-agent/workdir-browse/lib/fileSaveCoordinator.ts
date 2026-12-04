import { normalizeBaseline } from './markdownAutosave';

export interface FileSaveOptions { silent?: boolean; guardExternalChange?: boolean }
export interface FileWriteResult { size: number; mtimeMs: number; targetId?: string }
interface FileSaveDependencies {
  read(): { value: string | null; baseline: string; external: string };
  write(content: string): Promise<({ ok: true } & FileWriteResult) | { ok: false; message: string }>;
  committed(content: string, dirty: boolean, result: FileWriteResult, options: FileSaveOptions): void;
  failed(message: string): void;
  externalChangeMessage(): string;
  saving(value: boolean): void;
}

/** One editor/file lifetime owns one queue. Never let an unload flush overtake a write.
 * Read the editor at execution time, not enqueue time: a second save/flush must include
 * trailing input, including a revert to the baseline that the first write will replace.
 */
export function createFileSaveCoordinator(deps: FileSaveDependencies) {
  let tail: Promise<unknown> = Promise.resolve();
  let pending = 0;
  return {
    save(options: FileSaveOptions = {}): Promise<boolean> {
      pending++;
      if (pending === 1) deps.saving(true);
      const result = tail.then(async () => {
        const { value, baseline, external } = deps.read();
        if (value === null || normalizeBaseline(value) === normalizeBaseline(baseline)) return true;
        if (options.guardExternalChange && normalizeBaseline(external) !== normalizeBaseline(baseline)) {
          deps.failed(deps.externalChangeMessage());
          return false;
        }
        const content = baseline.includes('\r\n') ? value.replace(/\r?\n/g, '\r\n') : value;
        try {
          const response = await deps.write(content);
          if (!response.ok) { deps.failed(response.message); return false; }
          const current = deps.read().value;
          const dirty = current !== null && normalizeBaseline(current) !== normalizeBaseline(content);
          deps.committed(content, dirty, response, options);
          // A caller about to leave must not discard input typed during this request.
          return !dirty;
        } catch (error) {
          deps.failed(String(error));
          return false;
        }
      });
      tail = result.catch(() => undefined);
      return result.finally(() => {
        pending--;
        if (pending === 0) deps.saving(false);
      });
    },
  };
}
