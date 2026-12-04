import { isAwbProductModeEnabled } from '../../../shared/awbProductMode';
import type { SettingsSearchModule } from './settingsSearchTypes';

/** Search entries owned by SoloTeamToolRow. */
export default {
  id: 'SoloTeamToolRow',
  order: 9,
  entries: [
    { id: 'settings.soloTeamTools.name', isVisible: () => isAwbProductModeEnabled(), fallbackTargetId: 'settings-panel-builtin-tools', tab: 'builtin-tools', targetId: 'settings-search-target-builtin-tools-solo-team', titleKey: 'settings.soloTeamTools.name', sectionKey: 'settings.builtinTools.title', descriptionKey: 'settings.soloTeamTools.hint' },
  ],
} satisfies SettingsSearchModule;
