// Modified by the Kwork project.
import type { SettingsSearchModule } from './settingsSearchTypes';

/** Search entries owned by NotificationSection. */
export default {
  id: 'NotificationSection',
  order: 30,
  entries: [
    { id: 'settings.notifications.chibiLabel', fallbackTargetId: 'settings-notifications', tab: 'general', targetId: 'settings-search-settings-notifications-chibiLabel', titleKey: 'settings.notifications.chibiLabel', sectionKey: 'settings.sections.notifications' },
  ],
} satisfies SettingsSearchModule;
