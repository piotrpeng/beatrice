import { isAwbProductModeEnabled } from '../../../shared/awbProductMode';
import type { SettingsSearchModule } from './settingsSearchTypes';

/** Search entries owned by TeamProfileFields（「通用」资料卡下面的「关于你」「时区」，features/team/pages/settings/TeamProfileFields）。 */
export default {
  id: 'TeamProfileFields',
  order: 0.5,
  entries: [
    { id: 'general.about', isVisible: () => isAwbProductModeEnabled(), fallbackTargetId: 'settings-panel-general', tab: 'general', targetId: 'settings-search-target-general-profile', titleKey: 'settings.teamProfile.about', sectionKey: 'settings.teamProfile.section', descriptionKey: 'settings.teamProfile.aboutHint' },
    { id: 'general.timezone', isVisible: () => isAwbProductModeEnabled(), fallbackTargetId: 'settings-panel-general', tab: 'general', targetId: 'settings-search-target-general-profile', titleKey: 'settings.teamProfile.timezone', sectionKey: 'settings.teamProfile.section' },
  ],
} satisfies SettingsSearchModule;
