import { isAwbProductModeEnabled } from '../../../shared/awbProductMode';
import type { SettingsSearchModule } from './settingsSearchTypes';

/** AWB 产品模式「远程控制」页的 Server 侧 SSH 主机管理；静态元数据，不挂载组件、不走 IPC。 */
export default {
  id: 'awb-remote-hosts',
  order: 9,
  entries: [
    { id: 'remoteControl.awbHosts', isVisible: () => isAwbProductModeEnabled(), fallbackTargetId: 'settings-panel-remote-control', tab: 'remote-control', targetId: 'settings-search-awb-remote-hosts', titleKey: 'settings.remoteControl.sections.ssh', sectionKey: 'settings.tabs.remoteControl', keywordKeys: ['settings.remote.add.title'], aliases: ['SSH', 'remote host', '远程主机', '远端机器'] },
  ],
} satisfies SettingsSearchModule;
