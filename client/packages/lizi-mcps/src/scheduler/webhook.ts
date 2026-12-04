// Modified by the Kwork project.
import { z } from 'zod';
import { MAX_WEBHOOK_EVENTS, WEBHOOK_EVENT_PATTERN } from '@cindy/maker-scheduler/webhook-trigger';

export const webhookTriggerSchema = z.strictObject({
  source: z.enum(['github', 'generic']).describe('GitHub 手动配置或通用签名 Webhook'),
  events: z.array(z.string().trim().regex(WEBHOOK_EVENT_PATTERN)).max(MAX_WEBHOOK_EVENTS)
    .describe('匹配的事件或 event.action，空数组接收全部'),
});
