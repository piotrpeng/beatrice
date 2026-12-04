// @vitest-environment node

/**
 * 源码级守卫:子代理终态必须从主进程事件流接进 `onAgentTaskUpdateEvent`。
 *
 * 背景:`messagePersistBroadcaster.onAgentTaskUpdateEvent` 有完整实现、有 400 行单测,
 * 但曾经**零生产调用方** —— 上游那批「子任务终态持久化」的改动同步时,commit body 自己
 * 写着「跳过 register.ts(另有 agent 在改)」,函数整段搬了进来,`register.ts` 里唯一
 * 那行调用没补。函数级单测直接调它,所以一直全绿,盖不住缺的这一步接线。
 *
 * 后果:它是 `agentMeta.agentTaskStatus` 的唯一写者,而历史回放时 live 的
 * `agent_task_update` 不存在 —— 没有持久化终态,`deriveAgentTaskStatus` 会拿配对的
 * `tool_result` 当结果文本,把**失败 / 被停止**的子代理卡一律推断成「已完成」。
 *
 * 为什么用源码守卫而不是跑一遍:接线点在 `wireSessionToIpc`(composition root,386 个
 * import、依赖 Electron app/BrowserWindow),仓库里没有任何测试真正调用它 —— 全是对它的
 * mock。缺的这一行没有更轻的运行时入口可测,与本仓既有的「排队 / 插入接线」守卫
 * (mobileClientPromptNote.test.ts)同一手法。
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const registerSource = readFileSync(
  resolve(process.cwd(), 'src/main/maker-ipc/register.ts'),
  'utf8',
);

describe('子代理终态持久化的接线(源码级守卫)', () => {
  it('imports the hook from messagePersistBroadcaster', () => {
    expect(registerSource).toContain('onAgentTaskUpdateEvent');
    // 只 import 不调用正是这次要防的形状,所以 import 与调用分开断言。
    expect(registerSource).toMatch(/\bonAgentTaskUpdateEvent,\s*\n/);
  });

  it('calls it inside the agent_task_update branch, before the Subagent observer', () => {
    const branchAt = registerSource.indexOf("if (event.type === 'agent_task_update') {");
    expect(branchAt).toBeGreaterThan(-1);

    // 分支内紧接着的那段:observer 注释之前的窗口。
    const observerAt = registerSource.indexOf(
      '// Subagent workspace is an observer only',
      branchAt,
    );
    expect(observerAt).toBeGreaterThan(branchAt);

    const branchHead = registerSource.slice(branchAt, observerAt);
    // 传给它的必须是**活的 event.data**:终态判定读 `subagentObservation.kind ===
    // 'terminal'`,传一份被裁剪/复制的载荷会让它永远拿不到终态,白接一行。
    expect(branchHead).toContain('onAgentTaskUpdateEvent(session.id, event.data)');
  });
});
