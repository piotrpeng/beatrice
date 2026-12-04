/**
 * Phase 3: workdir-resolver
 *
 * useWorktree=true 时为 schedule 创建 ephemeral worktree，自动走 WorktreePool
 * 池化复用（命中时 ~1-2s，未命中时走完整 createWorktree pipeline）。
 *
 * 命名规则 sched-<sessionId 前 8>；sourceBranch 经 resolveFreshSourceBranch 取
 * fetch 后的远端默认分支(fail-open:解析失败回退 baseRepo 当前 HEAD)。
 *
 * **不要**手动注册清理：maker-host SessionLifecycleHooks.onClose 已经会
 * 在 session 关闭时尝试池化回收或销毁 worktree。
 *
 * `awb://` 工作区不走这里 —— runner 直接跳过 worktree 解析（表单也不给这类项目
 * 显示开关）。回收按本机登记表找 meta，而 Server 侧的副本进不了那张表，建了就没人
 * 删。要支持得先让它走统一 worktree 层（`../worktree/index.ts` 已按 awb:// 分派）。
 */
// Modified by the Kwork project.

import type { Schedule } from '@cindy/maker-scheduler';
import { resolveFreshSourceBranch, WorktreeManager, WorktreePool } from '../worktree';
import { parseSshProjectWorkingDir } from '../../shared/awbProfile.js';

export interface WorkdirResolveResult {
  ok: boolean;
  path?: string;
  /**
   * Worktree 上新建的分支名（如 `kwork/sched-abc12345`）。
   * 仅 useWorktree=true 时填；非 worktree 模式下保持 undefined。
   * Runner 应优先使用此字段，避免再用 `git rev-parse --abbrev-ref HEAD` 兜底。
   */
  branch?: string;
  /** session key used to release an acquired ephemeral worktree on cancellation */
  worktreeSessionId?: string;
  error?: string;
}

export async function resolveWorkingDir(
  schedule: Schedule,
  sessionId: string,
): Promise<WorkdirResolveResult> {
  if (!schedule.useWorktree) {
    return { ok: true, path: schedule.workingDir };
  }
  if (!schedule.workingDir) {
    return { ok: false, error: 'useWorktree=true requires workingDir as base repo' };
  }

  // ssh:// 项目:仓库在那台远程机器上,Server 侧的 scratch 工作区是空的 —— 在哪边
  // 建 worktree 都不成立。之前会掉进下面的本地 git 分支,对 `ssh://…` 报「不是 git
  // 仓库」,任务起不来还看不出原因。这里给一句能看懂的。
  if (parseSshProjectWorkingDir(schedule.workingDir)) {
    return { ok: false, error: 'worktree is not supported for SSH projects yet' };
  }

  const cwd = await WorktreeManager.detectCwd(schedule.workingDir);
  if (!cwd.gitInstalled) return { ok: false, error: 'git not installed' };
  if (!cwd.isGitRepo) return { ok: false, error: 'workingDir not a git repo' };
  // schedule 的 ephemeral worktree 是「新任务」:以 fetch 后的远端默认分支为源,
  // 不再跟随 baseRepo 当前 HEAD——主仓 checkout 停在旧分支时,旧行为切出的工作区
  // 可落后上游上千 commit(2026-08-02 实踩);解析失败时回退当前分支(fail-open)。
  const fresh = await resolveFreshSourceBranch(schedule.workingDir, cwd.currentBranch ?? 'main');
  const sourceBranch = fresh.sourceBranch;

  const name = `sched-${sessionId.slice(0, 8)}`;
  const res = await WorktreePool.acquireWorktree(
    {
      sessionId,
      name,
      baseRepo: schedule.workingDir,
      sourceBranch,
      ephemeral: true,
    },
    // freshBase 已为本次创建完成网络刷新尝试(成功或耗尽预算)——无论结果如何,
    // 池复用路径都不得再开一份新预算做二次 fetch(离线时会把总等待翻倍到 ~30s)。
    { sourceFetchAlreadyAttempted: true },
  );
  if (!res.ok) return { ok: false, error: res.error.message };
  return {
    ok: true,
    path: res.meta.path,
    branch: res.meta.branch,
    worktreeSessionId: sessionId,
  };
}
