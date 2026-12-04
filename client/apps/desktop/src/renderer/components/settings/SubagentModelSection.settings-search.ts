// Modified by the Kwork project.
import { isAwbProductModeEnabled } from '../../../shared/awbProductMode';
import type { SettingsSearchModule } from './settingsSearchTypes';

/** Search entries owned by SubagentModelSection. */
export default {
  id: 'SubagentModelSection',
  order: 30,
  entries: [
    { id: 'settings.subagentModels.smartRouting.label', isVisible: () => isAwbProductModeEnabled(), fallbackTargetId: 'settings-search-target-personalization-subagents', tab: 'personalization', targetId: 'settings-search-settings-subagentModels-smartRouting-label', titleKey: 'settings.subagentModels.smartRouting.label', sectionKey: 'settings.sections.subagentModels' },

  ],
} satisfies SettingsSearchModule;
