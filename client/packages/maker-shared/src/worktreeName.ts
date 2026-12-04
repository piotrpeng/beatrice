/**
 * worktree 名规则:桌面主进程与渲染层共用的唯一事实源。
 *
 * 主进程按这里校验请求里的名字,渲染层用同一份在输入时禁用创建。
 */

/** worktree 名长度上限(分支 + 路径段在 Windows 上不能太长)。 */
export const MAX_RAW_NAME_LENGTH = 20;

/**
 * worktree name 合法字符集白名单。
 *
 * 要求(求 git ref + Windows 路径 + POSIX 路径的交集再加保险):
 *   - 仅 [a-z0-9-]
 *   - 必须以 [a-z0-9] 开头(防止以 `-` 开头被 cli 误认为 flag, 防止以 `.` 开头被 git ref 拒绝)
 *   - 长度 1..MAX_RAW_NAME_LENGTH
 *   - 不能两个连续 `-`(防御 git ref 类似 `..` 限制的精神, 顺手保留)
 *   - 不能以 `-` 结尾
 */
const VALID_NAME_RE = /^[a-z0-9](?!.*--)[a-z0-9-]*[a-z0-9]$|^[a-z0-9]$/;

/** 校验 worktree 名是否合法。返回 null 表示合法, 否则返回简短理由(给用户看)。 */
export function validateWorktreeName(name: string): string | null {
  if (typeof name !== 'string') return '必须是字符串';
  if (name.length === 0) return '不能为空';
  if (name.length > MAX_RAW_NAME_LENGTH) return `长度不能超过 ${MAX_RAW_NAME_LENGTH} 个字符`;
  if (!VALID_NAME_RE.test(name)) {
    return '仅允许小写字母、数字、单个中划线; 必须以字母或数字开头/结尾';
  }
  return null;
}
