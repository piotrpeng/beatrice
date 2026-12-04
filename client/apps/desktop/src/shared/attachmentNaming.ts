/**
 * 附件落盘的重名让号。
 *
 * 附件文件名会以 chip 的形式出现在会话里,用户「定位 / 复制 / 另存为」看到的
 * 就是它,远端 agent 读到的也是它——所以默认必须是文件本来的名字。给每个文件
 * 戴一个随机前缀确实能保证不撞名,代价是用户永远看不到原名。这里改成只在真
 * 撞上时才编号:`报告.pdf` 已占用 → `报告 (2).pdf`,与 Windows 下载同款。
 */

/**
 * 返回一个未被占用的名字并登记进 `taken`,让同一批里的多个同名文件也互不覆盖。
 * `taken` 由调用方装入目标目录的现有条目。
 */
export function claimFreeName(name: string, taken: Set<string>): string {
  // 与 path.extname 同口径:前导点不算扩展名(`.gitignore` 整体是主干)。
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot) : '';
  const stem = dot > 0 ? name.slice(0, dot) : name;
  let candidate = name;
  for (let n = 2; taken.has(candidate); n += 1) candidate = `${stem} (${n})${ext}`;
  taken.add(candidate);
  return candidate;
}

/** Paths that already live inside the remote workspace (composer upload path). */
export function isWorkspaceRelativeAttachmentPath(p: string): boolean {
  const s = p.trim().replace(/\\/g, '/');
  if (!s) return false;
  if (s.startsWith('~/')) return false;
  if (s.startsWith('/') || s.startsWith('//')) return false;
  if (/^[a-zA-Z]:\//.test(s)) return false;
  if (s.includes('://')) return false;
  // Reject `..` traversal — these are not safe workspace-relative refs.
  if (s.split('/').some((seg) => seg === '..')) return false;
  return true;
}
