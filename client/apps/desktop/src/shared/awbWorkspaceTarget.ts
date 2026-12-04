import { AWB_REMOTE_HOST_ID, parseSshProjectWorkingDir } from './awbProfile';

/**
 * 一个工作区路径对应的会话归属:`remoteHostId`。
 *
 * 两种目标都跑在 Server 上,区别只在 Claude 的 cwd 和归属 host:
 *  - `awb://<name>` → Server 工作区,host = `awb`
 *  - `ssh://<host>/dir` → Server 建的 scratch 工作区,Claude 用 kwork_ssh 操作
 *    那台机器;host = 那台机器的 alias(**不是** `awb`,判 AWB 要用
 *    `isAwbBackedSession`)
 *
 * 抽出来是因为这条规则有三个调用点(新建草稿、任务导入、移动到项目),而漏掉
 * remoteHostId 的后果不是报错而是一条自相矛盾的会话行:host 说 awb,路径说 ssh。
 */
export function resolveAwbWorkspaceTarget(workingDir: string): { remoteHostId: string } {
  const ssh = parseSshProjectWorkingDir(workingDir);
  return { remoteHostId: ssh ? ssh.host : AWB_REMOTE_HOST_ID };
}
