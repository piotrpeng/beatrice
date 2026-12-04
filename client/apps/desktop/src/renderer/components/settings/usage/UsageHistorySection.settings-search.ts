// Modified by the Kwork project.
import { isAwbProductModeEnabled } from '../../../../shared/awbProductMode';
import type { SettingsSearchModule } from '../settingsSearchTypes';

/** Static search metadata owned by this settings module; no component mounting or IPC. */
export default {
  id: 'usage',
  order: 4,
  entries: [
    { id: 'usage', isVisible: () => isAwbProductModeEnabled(), tab: 'usage', targetId: 'settings-panel-usage', titleKey: 'settings.tabs.usage', sectionKey: 'settings.tabs.usage', aliases: ['usage', 'tokens', '用量', '使用统计'] },
  ],
} satisfies SettingsSearchModule;
