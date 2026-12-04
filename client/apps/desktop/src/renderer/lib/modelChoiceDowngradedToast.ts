/**
 * 本地模型选择被自动降级时的用户提示。
 *
 * 管理员把模型移出分组后,该模型从目录里消失,客户端会把存过它的地方(子agent 覆盖 /
 * 定时任务)就地降级。模型被悄悄换掉用户会莫名其妙,所以在这里给一条提示。
 *
 * 只在 AWB 产品模式下的降级会到这里(main 侧只在拿到服务端目录后才对账),本机场景
 * 不产生这个事件。
 */

import { i18n } from '@/i18n';

import { toast } from './toast';

interface ModelChoiceDowngradedPayload {
  engine: 'claude-code' | 'codex' | 'pi';
  scope: 'subagent' | 'schedule' | 'session';
  from: string;
  to: string | null;
  scheduleId?: string;
  sessionId?: string;
}

function isDowngradePayload(value: unknown): value is ModelChoiceDowngradedPayload {
  if (!value || typeof value !== 'object') return false;
  const payload = value as Partial<ModelChoiceDowngradedPayload>;
  return (
    (payload.engine === 'claude-code' || payload.engine === 'codex' || payload.engine === 'pi') &&
    (payload.scope === 'subagent' ||
      payload.scope === 'schedule' ||
      payload.scope === 'session') &&
    typeof payload.from === 'string'
  );
}

/** exported for unit tests；正常入口由 installModelChoiceDowngradedToastListener 安装。 */
export function handleModelChoiceDowngraded(event: ModelChoiceDowngradedPayload): void {
  const target = event.to ?? i18n.t('settings.modelChoiceDowngraded.inherit');
  toast.warning(
    i18n.t(`settings.modelChoiceDowngraded.${event.scope}`, {
      from: event.from,
      to: target,
    }),
  );
}

/** 订阅主进程的降级推送；返回 unsubscribe。 */
export function installModelChoiceDowngradedToastListener(): () => void {
  return window.electronAPI.maker.onModelChoiceDowngraded((event) => {
    if (isDowngradePayload(event)) handleModelChoiceDowngraded(event);
  });
}
