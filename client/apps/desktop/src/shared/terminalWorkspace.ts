/**
 * terminalWorkspace——终端归属的「工作区」身份。
 * ---------------------------------------------------------------------------
 * 终端属于**工作区**（一台机器 / 一个项目），不属于开它的那个对话。
 * 同一工作区的任何对话看到同一组终端；换工作区互不可见，也互不淘汰。
 *
 * 上游 Cindy 的终端跑在用户本机、随会话走，所以键自然是 sessionId。Kwork 的
 * 终端跑在 Server 上、和文件树 / agent 命令抢同一份容器资源，成本落在工作区这一
 * 层 —— 键必须跟着成本走，否则会出现「同一台机器的两条 shell 被拆进两个对话、
 * 互相看不见」，以及「在 A 项目开终端把 B 项目的终端挤掉」。
 *
 * 三种工作目录形态，各自取工作区：
 *   - `awb://<name>` / `awb://<name>/.kwork-worktrees/<x>` → `awb://<name>`
 *     worktree 只是同一工作区里的一棵子树，不该把终端拆成两组。
 *   - `ssh://<host>/<dir>` → 整个项目串（host + dir）即工作区。同一台机器上的
 *     两个项目各有一组终端，与 AWB 的「一个工作区一组」对齐。
 *   - 其它（本机路径 / 空串）→ null = 不构成工作区，调用方自行降级。
 *
 * 判据与 ptyManager.spawnAwbSession / spawnSession 同源（那边用
 * parseAwbWorkspaceName 与 reconstructSshProjectWorkingDir 决定走哪条后端），
 * 别在这里另立一套口径 —— 两处不一致会让「终端算哪个工作区」和「终端连哪台
 * 机器」对不上。
 *
 * 纯字符串函数，renderer / main / 测试共用，不触文件系统。
 */

import {
  parseSshProjectWorkingDir,
  buildSshProjectWorkingDir,
} from './awbProfile.js';
import { parseAwbWorkspaceName } from './workdirPath.js';

/** 终端工作区身份。`key` 是持久化与分组的稳定串。 */
export interface TerminalWorkspace {
  /** 持久化与分组的稳定标识（AWB 用 `awb://<name>`，SSH 用完整项目串）。 */
  key: string;
  kind: 'awb' | 'ssh';
  /** AWB：工作区名；SSH：主机别名。 */
  name: string;
  /** SSH 项目目录；AWB 为空串。 */
  dir: string;
}

/**
 * 工作目录 → 终端工作区。无法归属时返回 null（调用方不渲染工作区级终端）。
 *
 * 同步、无副作用。同一工作目录永远得到同一个 key —— 这是「跨对话共享一组终端」
 * 成立的前提。
 */
export function resolveTerminalWorkspace(
  workdir: string | null | undefined,
): TerminalWorkspace | null {
  const raw = (workdir ?? '').trim();
  if (!raw) return null;

  // SSH 项目：host + dir 都要，整串当 key。dir 已归一（去尾斜杠），
  // `ssh://h/a` 与 `ssh://h/a/` 不会分成两组。
  const ssh = parseSshProjectWorkingDir(raw);
  if (ssh) {
    const key = buildSshProjectWorkingDir(ssh.host, ssh.dir);
    return { key, kind: 'ssh', name: ssh.host, dir: ssh.dir };
  }

  // AWB 工作区。worktree 子树（`awb://<name>/.kwork-worktrees/<x>`）取到的是第一段
  // 工作区名，自然归回同一个工作区。本机绝对路径在这里返回 null（parseAwbWorkspaceName
  // 只认 scheme 前缀或无分隔符的裸名）。
  const name = parseAwbWorkspaceName(raw);
  if (name) return { key: `awb://${name}`, kind: 'awb', name, dir: '' };

  return null;
}

/** 两个工作目录是否属于同一工作区（同一机器同一项目）。 */
export function isSameTerminalWorkspace(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  const wa = resolveTerminalWorkspace(a);
  const wb = resolveTerminalWorkspace(b);
  return wa !== null && wb !== null && wa.key === wb.key;
}
