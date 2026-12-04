import type { ScheduleWebhookConfig } from './types.js';

export const MAX_WEBHOOK_EVENTS = 20;
export const WEBHOOK_EVENT_PATTERN = /^[a-z0-9][a-z0-9_.:-]{0,128}$/i;

export function normalizeWebhookTrigger(value: unknown): ScheduleWebhookConfig | undefined {
  if (value == null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => key !== 'source' && key !== 'events')) {
    throw new Error('invalid webhookTrigger');
  }
  const { source, events } = value as Record<string, unknown>;
  if ((source !== 'github' && source !== 'generic') || !Array.isArray(events)
    || events.length > MAX_WEBHOOK_EVENTS
    || events.some(event => typeof event !== 'string' || !WEBHOOK_EVENT_PATTERN.test(event.trim()))) {
    throw new Error('invalid webhookTrigger source or events');
  }
  return { source, events: [...new Set(events.map((event: string) => event.trim().toLowerCase()))].sort() };
}
