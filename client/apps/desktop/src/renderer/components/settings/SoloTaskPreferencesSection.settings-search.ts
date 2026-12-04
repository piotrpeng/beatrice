import type { SettingsSearchModule } from './settingsSearchTypes';

export default {
  id: 'solo-task-preferences',
  order: 12,
  entries: [
    {
      id: 'soloDefaultProject', tab: 'general', targetId: 'settings-solo-tasks',
      titleKey: 'settings.soloTasks.defaultProject', sectionKey: 'settings.soloTasks.title',
    },
    {
      id: 'soloIdleArchive', tab: 'general', targetId: 'settings-solo-tasks',
      titleKey: 'settings.soloTasks.idleArchive', sectionKey: 'settings.soloTasks.title',
    },
  ],
} satisfies SettingsSearchModule;
