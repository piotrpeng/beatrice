// Modified by the Kwork project.
import type { SettingsSearchModule } from './settingsSearchTypes';

/** 关于页「存储空间」卡片（媒体与缓存清理）；静态元数据，不挂载组件、不走 IPC。 */
export default {
  id: 'about-storage',
  order: 17,
  entries: [
    { id: 'settings.about.storage.cleanupLabel', fallbackTargetId: 'settings-panel-about', tab: 'about', targetId: 'settings-search-settings-about-storage-cleanupLabel', titleKey: 'settings.about.storage.cleanupLabel', sectionKey: 'settings.about.storage.title' },
    { id: 'settings.about.storage.reconcileLabel', fallbackTargetId: 'settings-panel-about', tab: 'about', targetId: 'settings-search-settings-about-storage-reconcileLabel', titleKey: 'settings.about.storage.reconcileLabel', sectionKey: 'settings.about.storage.title' },
  ],
} satisfies SettingsSearchModule;
