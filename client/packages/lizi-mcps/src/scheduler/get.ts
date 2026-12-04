/**
 * scheduler/get.ts — schedule_get tool
 */
// Modified by the Kwork project.

import { z } from 'zod';

import { withScheduler } from './_shared.js';
import type { SchedulerMcpDeps } from '../types.js';
import type { SchedulerToolRegistry } from '../cindy_schedulerToolRegistry.js';

export function registerScheduleGetTool(
  registry: SchedulerToolRegistry,
  deps: SchedulerMcpDeps,
): void {
  registry.register({
    name: 'schedule_get',
    category: 'scheduler',
    description:
      '按 id 取单条 schedule 的完整字段（与 GUI 详情同源）。订阅恢复任务的 subscriptionResumeClientId 指向触发限流的用户消息。Webhook 任务还返回接收地址与投递状态。schedule 不存在时 data=null（不算错误）。',
    inputShape: {
      id: z.string().min(1).describe('Schedule id（来自 schedule_list / schedule_create 返回）'),
    },
    handler: async ({ id }) =>
      withScheduler(deps, async (scheduler) => {
        const schedule = await scheduler.get(id);
        if (!schedule?.webhookTrigger || !deps.readWebhookStatus) return schedule;
        const webhookStatus = await deps.readWebhookStatus(schedule).catch(() => ({ unavailable: true }));
        return { ...schedule, webhookStatus };
      }),
  });
}
