// Modified by the Kwork project.
import { createLogger } from '../logger.js';
import { watchSettingsFile } from '../watch-settings-file.js';

export interface ChatEmbeddingSettingsWatcher {
  rebind(file: string): void;
  dispose(): void;
}

const log = createLogger('chat-embedding-settings-watcher');

/** Another process sharing the profile may write, replace or reset the active owner's file. */
export function createChatEmbeddingSettingsWatcher(
  onChange: () => void,
  subscribe: typeof watchSettingsFile = watchSettingsFile,
): ChatEmbeddingSettingsWatcher {
  let watchedFile: string | null = null;
  let stop: (() => void) | undefined;
  return {
    rebind(file: string) {
      if (watchedFile === file) return;
      stop?.();
      watchedFile = file;
      stop = subscribe(file, onChange, (error) => {
        log.warn('chat embedding settings watch failed', { error: String(error) });
      });
    },
    dispose() {
      stop?.();
      stop = undefined;
      watchedFile = null;
    },
  };
}
