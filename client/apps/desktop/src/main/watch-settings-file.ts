import fs from 'node:fs';
import path from 'node:path';

/** Watch the containing directory so replacing, deleting or first creating the file is observable. */
export function watchSettingsFile(
  file: string,
  onChange: () => void,
  onError: (error: unknown) => void,
): () => void {
  let watcher: fs.FSWatcher | undefined;
  let watchedDirectory: string | undefined;
  let closed = false;

  const bind = () => {
    if (closed) return;
    let directory = path.dirname(file);
    while (!fs.existsSync(directory)) directory = path.dirname(directory);
    if (directory === watchedDirectory) return;
    watcher?.close();
    watchedDirectory = undefined;
    const watchedName = path.relative(directory, file).split(path.sep)[0];
    try {
      const opened = fs.watch(directory, { persistent: false }, (_event, filename) => {
        if (closed || watcher !== opened || (filename !== null && filename !== watchedName)) return;
        bind();
        onChange();
      });
      watcher = opened;
      watchedDirectory = directory;
      opened.on('error', (error) => {
        if (closed || watcher !== opened) return;
        opened.close();
        watcher = undefined;
        watchedDirectory = undefined;
        onError(error);
      });
    } catch (error) {
      onError(error);
    }
  };

  bind();
  return () => {
    closed = true;
    watcher?.close();
  };
}
