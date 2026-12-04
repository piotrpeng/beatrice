/**
 * NotificationSection — Settings 页通知区块。
 *
 * 角落角色三档：始终弹出 / 仅失焦 / 关闭。飞书与企微在「IM 机器人」页。
 */
// Modified by the Kwork project.

import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import {
  useNotificationSettings,
  type ChibiNotifyMode,
} from '@/hooks/useNotificationSettings';

const CHIBI_MODES: readonly ChibiNotifyMode[] = ['always', 'unfocused', 'off'];

export function NotificationSection() {
  const { mode, setMode } = useNotificationSettings();
  const { t } = useTranslation();

  return (
    <div className="flex flex-col gap-[14px]">
      <h2 className="text-16 font-medium leading-[1.2] text-[var(--settings-section-title)]">
        {t('settings.notifications.title')}
      </h2>

      <div
        className={cn(
          'flex items-center justify-between gap-3 rounded-xl p-5',
          'bg-[var(--settings-theme-card-bg)]',
          'border border-[var(--settings-theme-card-border)]',
        )}
      >
        <div className="flex min-w-0 flex-col gap-1">
          <p id="settings-search-settings-notifications-chibiLabel"
            className="text-13 font-medium text-[var(--settings-section-sublabel)]"
            style={{ letterSpacing: '0.12px' }}
          >
            {t('settings.notifications.chibiLabel')}
          </p>
          <div className="grid">
            {CHIBI_MODES.map((id) => {
              const shown = mode === id;
              return (
                <p
                  key={id}
                  aria-hidden={!shown || undefined}
                  className={cn(
                    'col-start-1 row-start-1 text-12 leading-[1.4] text-[var(--text-secondary)]',
                    !shown && 'invisible',
                  )}
                >
                  {t(`settings.notifications.chibiHints.${id}`)}
                </p>
              );
            })}
          </div>
        </div>

        <div
          role="radiogroup"
          aria-label={t('settings.notifications.chibiAria')}
          className="flex w-fit shrink-0 items-center gap-0.5 rounded-full border border-[var(--settings-theme-card-border)] p-0.5"
        >
          {CHIBI_MODES.map((id) => {
            const active = mode === id;
            return (
              <button
                key={id}
                type="button"
                role="radio"
                aria-checked={active}
                onClick={() => setMode(id)}
                className={cn(
                  'rounded-full px-2.5 py-1 text-xs transition-colors',
                  active
                    ? 'bg-[var(--chat-input-chip-bg)] font-medium text-[var(--msg-assistant-text)]'
                    : 'text-[var(--settings-section-sublabel)] hover:bg-sidebar-item-hover',
                )}
              >
                {t(`settings.notifications.chibiModes.${id}`)}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
