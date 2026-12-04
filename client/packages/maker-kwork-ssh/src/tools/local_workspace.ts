import fs from 'node:fs';
import path from 'node:path';

const DIRECTORY = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;

export function openWorkspaceParent(workspace: string | undefined, local: string, create: boolean) {
  if (!workspace) return { directory: path.dirname(local), file: local, close() {} };
  const relative = path.relative(workspace, local);
  const components = relative.split(path.sep);
  if (!relative || path.isAbsolute(relative) || components[0] === '..') {
    throw new Error('本地路径必须在本次任务工作目录内。');
  }
  const filename = components.pop()!;
  let fd = fs.openSync(workspace, DIRECTORY);
  try {
    for (const component of components) {
      const next = `/proc/self/fd/${fd}/${component}`;
      if (create) {
        try {
          fs.mkdirSync(next);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
      }
      const child = fs.openSync(next, DIRECTORY);
      fs.closeSync(fd);
      fd = child;
    }
    const directory = `/proc/self/fd/${fd}`;
    return { directory, file: path.join(directory, filename), close: () => fs.closeSync(fd) };
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}
