/**
 * 辅助对话的建会话逻辑。
 *
 * 辅助对话是一条**正常任务**,跟宿主会话待在同一个项目、同一个工作目录里,只是
 * 从右侧栏进出。所以除了标题以外的配置一律照抄宿主:换了模型 / 权限 / 来源的
 * 主任务,岔出来的辅助对话必须还是那一套,否则用户会拿到一个行为不一样的 Claude。
 *
 * 工作目录**直接照抄字符串,不解析**。宿主可能是 `awb://<工作区>`,也可能是
 * `ssh://<host>/<dir>` —— 两者都由 Server 解析成同一个 scratch 工作区,渲染端
 * 一旦动手拆前缀就会漏掉其中一类(见 CLAUDE.md「AWB 会话注意」)。
 */

import * as sessionService from '@/lib/sessionService';
import type { Session } from '@/lib/ccAgent.types';

/** 传给 sessionService.create 的入参形状(只取我们会填的那些字段)。 */
export type SideChatCreateBody = NonNullable<Parameters<typeof sessionService.create>[0]>;

/**
 * 从宿主会话推出建辅助对话要用的入参。纯函数 —— 建会话的真实 IPC 在下面那层,
 * 这样字段继承规则可以单独测。
 */
export function sideChatCreateBodyFrom(
  host: Session,
  opts?: { forkAtMessageClientId?: string | null },
): SideChatCreateBody {
  return {
    // 分叉点(主任务的某条消息)。空 = 从最新处分叉。真正换算成转录里的位置由
    // main 侧在 spawn 那一刻做 —— 渲染端不碰转录。
    ...(opts?.forkAtMessageClientId
      ? { forkedAtMessageId: opts.forkAtMessageClientId }
      : {}),
    // 辅助对话挂在主任务旁边,不是侧栏里一条平级任务:source='side-chat' 把它
    // 挡在侧栏 / 搜索 / 最近任务之外,parentSessionId 留下"它挂在谁旁边"的溯源。
    source: 'side-chat',
    parentSessionId: host.id,
    agentKind: host.agentKind as SideChatCreateBody['agentKind'],
    ...(host.workingDir ? { workingDir: host.workingDir } : {}),
    ...(host.remoteHostId ? { remoteHostId: host.remoteHostId } : {}),
    ...(host.model ? { model: host.model } : {}),
    ...(host.effort ? { effort: host.effort } : {}),
    permissionMode: host.permissionMode,
    fastMode: host.fastMode,
    ...(host.planModeEnabled === undefined ? {} : { planModeEnabled: host.planModeEnabled }),
    ...(host.extraDirs?.length ? { extraDirs: [...host.extraDirs] } : {}),
    ...(host.providerId === undefined ? {} : { providerId: host.providerId }),
  };
}

/**
 * 建一条挂在 `hostSessionId` 旁边的辅助对话。
 *
 * ponytail: 建出来就直接对侧栏可见,不走草稿页那套 warmup 隐藏。开了又立刻关掉
 * 会在侧栏留一条空任务 —— 与「新建任务后不发消息」的现有行为完全一致,不是新
 * 问题。要改成"发过消息才现身"就复用 warmup + promoteWarmup 那条链路。
 */
export async function createSideChatSession(
  hostSessionId: string,
  opts?: { forkAtMessageClientId?: string | null },
): Promise<Session> {
  const host = await sessionService.get(hostSessionId);
  if (!host) throw new Error(`side chat host session not found: ${hostSessionId}`);
  return sessionService.create(sideChatCreateBodyFrom(host, opts));
}
