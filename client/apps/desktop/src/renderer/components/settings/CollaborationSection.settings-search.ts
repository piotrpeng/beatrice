// Modified by the Kwork project.
import type { SettingsSearchModule } from './settingsSearchTypes';

/** Search entries owned by CollaborationSection. */
export default {
  id: 'CollaborationSection',
  order: 30,
  entries: [
    { id: 'settings.collaboration.workerSoftLimit', tab: 'general', targetId: 'settings-collaboration', titleKey: 'settings.collaboration.workerSoftLimit', sectionKey: 'settings.sections.collaboration', descriptionKey: 'settings.collaboration.workerSoftLimitHint' },
    { id: 'settings.collaboration.workerHardLimit', tab: 'general', targetId: 'settings-collaboration', titleKey: 'settings.collaboration.workerHardLimit', sectionKey: 'settings.sections.collaboration', descriptionKey: 'settings.collaboration.workerHardLimitHint' },
    { id: 'settings.collaboration.idleRelease', tab: 'general', targetId: 'settings-collaboration', titleKey: 'settings.collaboration.idleRelease', sectionKey: 'settings.sections.collaboration', descriptionKey: 'settings.collaboration.idleReleaseHint' },

  ],
} satisfies SettingsSearchModule;
