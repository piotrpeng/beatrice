/**
 * 执行节点上的文档落盘（kwork_docs 的 writeDocsOutput）。
 *
 * 桌面端的版本靠 Electron utility process 按已验证的目录身份落盘；节点上没有
 * Electron，这里用同一套不变量的纯 Node 版本：
 *  - 只写会话工作目录（root）之内；工作目录外的路径一律拒绝。节点没有宿主授权通道，
 *    所以 `authorizedOutsideWorkdir` 为真时也直接拒绝。
 *  - 父目录逐段 lstat：任何一段是符号链接或不是目录都拒绝，缺失的段在 root 之内创建。
 *  - 先写同目录的临时文件（`wx`，不跟随已存在的链接），再原子发布：
 *    不覆盖时用 link（目标存在即 EEXIST → FILE_EXISTS），覆盖时用 rename
 *    （替换目标链接本身，不写穿到链接指向的文件）。
 *
 * 残留窗口：逐段检查与最终发布之间，同一 operator 的另一个进程仍可能把父目录换成
 * 符号链接。节点侧没有 utility process 的 cwd 绑定，只能缩窄，不能完全消除。
 * 这是已知残留，PR 说明里单列；要彻底关掉需要 openat 类的目录 fd 发布，Node 目前没有。
 */

import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

import { DocsPathError, type WriteDocsOutputFn } from '@cindy/mcps/docs-server';

/** link 在这些错误下说明文件系统不支持硬链接，不覆盖时无法防覆盖发布。 */
const HARD_LINK_UNSUPPORTED = new Set(['EACCES', 'EMLINK', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EXDEV']);

const hasCode = (error: unknown, code: string): boolean =>
  Boolean(error && typeof error === 'object' && (error as NodeJS.ErrnoException).code === code);

function isInside(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/** 从 root 起逐段确认父目录是普通目录（不是符号链接），缺失则在 root 之内创建。 */
async function ensureRealParent(realRoot: string, parentAbs: string): Promise<string> {
  const relative = path.relative(realRoot, parentAbs);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new DocsPathError(
      'PATH_NOT_ALLOWED',
      `输出目录不在任务工作目录内: ${parentAbs}`,
      '请改用任务工作目录内的输出路径。',
    );
  }
  let current = realRoot;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    let stat;
    try {
      stat = await fs.lstat(current);
    } catch (error) {
      if (!hasCode(error, 'ENOENT')) throw error;
      await fs.mkdir(current);
      stat = await fs.lstat(current);
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new DocsPathError(
        'PATH_NOT_ALLOWED',
        `输出目录不是可用的普通目录: ${current}`,
        '请改用任务工作目录内的普通目录。',
      );
    }
  }
  return current;
}

export const writeDocsOutputOnNode: WriteDocsOutputFn = async (input) => {
  if (input.isCurrent?.() === false) {
    throw new DocsPathError(
      'PATH_NOT_ALLOWED',
      '任务权限已变化，这次越界路径授权已失效。',
      '请用当前任务权限重试。',
    );
  }
  if (input.authorizedOutsideWorkdir) {
    throw new DocsPathError(
      'PATH_NOT_ALLOWED',
      `节点上的数字员工不能写工作目录之外的路径: ${input.path}`,
      '请改用工作目录内的相对路径（例如 documents/report.docx）。',
    );
  }

  const realRoot = await fs.realpath(input.root);
  const rootStat = await fs.lstat(realRoot);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new DocsPathError(
      'PATH_NOT_ALLOWED',
      `工作目录不是可用的真实目录: ${realRoot}`,
      '请改用工作目录内的输出路径。',
    );
  }

  const lexicalTarget = path.resolve(input.path);
  if (!isInside(path.resolve(input.root), path.dirname(lexicalTarget))) {
    throw new DocsPathError(
      'PATH_NOT_ALLOWED',
      `输出目录不在任务工作目录内: ${path.dirname(lexicalTarget)}`,
      '请改用任务工作目录内的输出路径。',
    );
  }
  const parent = await ensureRealParent(realRoot, path.dirname(lexicalTarget));
  const target = path.join(parent, path.basename(lexicalTarget));
  const temp = path.join(parent, `.${path.basename(target)}.${randomUUID()}.tmp`);

  // wx：临时文件必须是新建的，绝不跟随已存在的同名链接
  await fs.writeFile(temp, input.data, { flag: 'wx', mode: 0o644 });
  try {
    if (input.overwrite) {
      await fs.rename(temp, target);
    } else {
      await fs.link(temp, target);
    }
  } catch (error) {
    if (!input.overwrite && hasCode(error, 'EEXIST')) {
      throw new DocsPathError(
        'FILE_EXISTS',
        `目标文件已存在: ${target}`,
        '同名文件已存在。确认要覆盖就再调一次并传 overwrite: true，否则换一个文件名（建议加日期或版本后缀）。',
      );
    }
    if (!input.overwrite && HARD_LINK_UNSUPPORTED.has((error as NodeJS.ErrnoException)?.code ?? '')) {
      throw new DocsPathError(
        'ATOMIC_PUBLISH_UNSUPPORTED',
        `当前输出位置不支持防覆盖发布: ${target}`,
        '请换到支持硬链接的工作目录；如确认允许覆盖同名文件，可显式传 overwrite:true 后重试。',
      );
    }
    throw error;
  } finally {
    await fs.rm(temp, { force: true });
  }
};
