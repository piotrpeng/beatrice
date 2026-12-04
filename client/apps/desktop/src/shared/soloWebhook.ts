import type { ScheduleWebhookTrigger } from '@cindy/maker-scheduler';

export type SoloWebhookDeliveryState =
  | 'queued' | 'ignored' | 'expired' | 'running'
  | 'success' | 'failed' | 'skipped' | 'aborted' | 'interrupted';

export interface SoloWebhookStatus {
  url: string;
  enabled: boolean;
  source: ScheduleWebhookTrigger['source'];
  deliveries: Array<{
    id: string;
    event: string;
    received_at: number;
    state: SoloWebhookDeliveryState;
    run_id: string | null;
  }>;
}

export interface SoloWebhookConnection extends SoloWebhookStatus {
  secret: string;
}
