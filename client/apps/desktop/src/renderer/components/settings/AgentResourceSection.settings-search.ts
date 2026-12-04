// Modified by the Kwork project.
import { isAwbProductModeEnabled } from '../../../shared/awbProductMode';
import type { SettingsSearchModule } from './settingsSearchTypes';

/** Search entries owned by AgentResourceSection. */
export default {
  id: 'AgentResourceSection',
  order: 30,
  entries: [
    { id: 'settings.agentResource.preset', isVisible: () => !isAwbProductModeEnabled(), tab: 'general', targetId: 'settings-agent-resource', titleKey: 'settings.agentResource.preset', sectionKey: 'settings.sections.agentResource' },
    { id: 'settings.agentResource.maxConcurrent', isVisible: () => !isAwbProductModeEnabled(), tab: 'general', targetId: 'settings-agent-resource', titleKey: 'settings.agentResource.maxConcurrent', sectionKey: 'settings.sections.agentResource', descriptionKey: 'settings.agentResource.maxConcurrentHint' },
    { id: 'settings.agentResource.priority', isVisible: () => !isAwbProductModeEnabled(), tab: 'general', targetId: 'settings-agent-resource', titleKey: 'settings.agentResource.priority', sectionKey: 'settings.sections.agentResource', descriptionKey: 'settings.agentResource.priorityHint' },
    { id: 'settings.agentResource.capThreads', isVisible: () => !isAwbProductModeEnabled(), tab: 'general', targetId: 'settings-agent-resource', titleKey: 'settings.agentResource.capThreads', sectionKey: 'settings.sections.agentResource', descriptionKey: 'settings.agentResource.capThreadsHint' },

  ],
} satisfies SettingsSearchModule;
