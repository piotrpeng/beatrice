// Modified by the Kwork project.
import type { SettingsSearchModule } from './settingsSearchTypes';

/** Static search metadata owned by this settings module; no component mounting or IPC. */
export default {
  id: 'shortcuts',
  order: 7,
  entries: [
    { id: 'shortcuts', tab: 'shortcuts', targetId: 'settings-panel-shortcuts', titleKey: 'settings.tabs.shortcuts', sectionKey: 'settings.sections.shortcuts' },
  ],
} satisfies SettingsSearchModule;
