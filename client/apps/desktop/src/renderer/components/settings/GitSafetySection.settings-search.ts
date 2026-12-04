// Modified by the Kwork project.
import { isAwbProductModeEnabled } from '../../../shared/awbProductMode';
import type { SettingsSearchModule } from './settingsSearchTypes';

/** Search entries owned by GitSafetySection. */
export default {
  id: 'GitSafetySection',
  order: 30,
  entries: [
    { id: 'settings.gitSafety.autoSnapshotTitle', isVisible: () => !isAwbProductModeEnabled(), tab: 'general', targetId: 'settings-search-target-general-git-safety', titleKey: 'settings.gitSafety.autoSnapshotTitle', sectionKey: 'settings.sections.gitSafety' },

  ],
} satisfies SettingsSearchModule;
