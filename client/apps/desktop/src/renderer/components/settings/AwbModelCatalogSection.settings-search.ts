import { isAwbProductModeEnabled } from '../../../shared/awbProductMode';
import type { SettingsSearchModule } from './settingsSearchTypes';

/** AWB 产品模式「模型」页的 Server 模型目录；静态元数据，不挂载组件、不走 IPC。 */
export default {
  id: 'awb-model-catalog',
  order: 7,
  entries: [
    { id: 'providers.awbCatalog', isVisible: () => isAwbProductModeEnabled(), fallbackTargetId: 'settings-panel-providers', tab: 'providers', targetId: 'settings-search-awb-model-catalog', titleKey: 'settings.awb.catalog.title', sectionKey: 'settings.tabs.providers', aliases: ['model catalog', 'models', '模型目录', '模型', 'Kwork Server'] },
  ],
} satisfies SettingsSearchModule;
