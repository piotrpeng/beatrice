// Modified by the Kwork project.
import { isAwbProductModeEnabled } from '../../../shared/awbProductMode';
import type { SettingsSearchModule } from './settingsSearchTypes';

export default {
  id: 'AgentIslandSection',
  order: 70,
  entries: [{
    id: 'settings.tabs.agentIsland',
    tab: 'agent-island',
    targetId: 'settings-panel-agent-island',
    titleKey: 'settings.tabs.agentIsland',
    sectionKey: 'settings.sections.agentIsland',
    isVisible: ({ platform }) => platform === 'darwin' && !isAwbProductModeEnabled(),
  }],
} satisfies SettingsSearchModule;
