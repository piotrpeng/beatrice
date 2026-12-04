/**
 * `@` 资源面板该扫哪里 —— 纯判定，IPC 只按结果分派。
 *
 * 三条路：
 *   - `ssh://host/dir` 项目的文件在远端主机上（agent 只是跑在 Server 的 scratch
 *     工作区里、用 kwork_ssh 操作它），必须让节点去远端扫；
 *   - 其它 Server 目录（`awb://<ws>[/rel]`、SSH 项目的 scratch）→ Server 工作区 BFS；
 *   - 本机工作区 → null，调用方走本机 scanner。
 *
 * **`ssh://` 必须先判**：`awbServerWorkdir('ssh://…')` 会把它换算成 scratch 的
 * `awb://ssh-<slug>`，先走 AWB 分支就再也到不了远端扫描（2026-08-28 补的远端
 * 扫描因此成了死代码）。
 */
import { awbServerWorkdir } from '../../shared/awbProfile.js';

export type AtResourceScanTarget =
  | { kind: 'ssh'; workdir: string }
  | { kind: 'awb'; workdir: string }
  | null;

export function resolveAtResourceScanTarget(raw: unknown): AtResourceScanTarget {
  if (typeof raw !== 'string') return null;
  const workdir = raw.trim();
  if (!workdir) return null;
  if (workdir.startsWith('ssh://')) return { kind: 'ssh', workdir };
  const serverWorkdir = awbServerWorkdir(workdir);
  return serverWorkdir ? { kind: 'awb', workdir: serverWorkdir } : null;
}
