// Modified by the Kwork project.
import { isAwbProductModeEnabled } from '../../../shared/awbProductMode';
import type { SettingsSearchModule } from './settingsSearchTypes';

/** Search metadata for cards rendered inside the long settings pages. */
export default {
  id: 'personalization-details',
  order: 31,
  entries: [
    { id: 'settings.composer.sendShortcut.label', fallbackTargetId: 'settings-composer', tab: 'general', targetId: 'settings-composer', titleKey: 'settings.composer.sendShortcut.label', sectionKey: 'settings.sections.composer', descriptionKey: 'settings.composer.sendShortcut.hint', aliases: ['send shortcut', 'enter to send', '发送快捷键'] },
    { id: 'settings.composer.followUp.label', fallbackTargetId: 'settings-composer', tab: 'general', targetId: 'settings-composer', titleKey: 'settings.composer.followUp.label', sectionKey: 'settings.sections.composer', descriptionKey: 'settings.composer.followUp.hint', aliases: ['follow-up', 'steer', '插话', '排队'] },
    { id: 'settings.memory.maker.label', fallbackTargetId: 'settings-search-target-personalization-memory', tab: 'personalization', targetId: 'settings-search-target-personalization-memory', titleKey: 'settings.memory.maker.label', sectionKey: 'settings.sections.memory', descriptionKey: 'settings.memory.maker.description', aliases: ['maker memory', '记忆'] },
    { id: 'settings.memory.agents.claude-code.label', fallbackTargetId: 'settings-search-target-personalization-memory', tab: 'personalization', targetId: 'settings-search-target-personalization-memory', titleKey: 'settings.memory.agents.claude-code.label', sectionKey: 'settings.sections.memory' },
    { id: 'settings.memory.agents.codex.label', fallbackTargetId: 'settings-search-target-personalization-memory', tab: 'personalization', targetId: 'settings-search-target-personalization-memory', titleKey: 'settings.memory.agents.codex.label', sectionKey: 'settings.sections.memory' },
    { id: 'settings.compaction.title', fallbackTargetId: 'settings-search-target-personalization-compaction', tab: 'personalization', targetId: 'settings-search-target-personalization-compaction', titleKey: 'settings.compaction.title', sectionKey: 'settings.sections.compaction', aliases: ['compaction', '上下文压缩'] },
    { id: 'settings.terminalShell.card.label', isVisible: () => !isAwbProductModeEnabled(), fallbackTargetId: 'settings-search-target-personalization-terminal-shell', tab: 'personalization', targetId: 'settings-search-target-personalization-terminal-shell', titleKey: 'settings.terminalShell.card.label', sectionKey: 'settings.sections.terminalShell', aliases: ['terminal', 'shell', '终端'] },
    { id: 'settings.linkOpen.web.label', fallbackTargetId: 'settings-search-target-personalization-link-open', tab: 'personalization', targetId: 'settings-search-target-personalization-link-open', titleKey: 'settings.linkOpen.web.label', sectionKey: 'settings.sections.linkOpen', aliases: ['open in sidebar', '内置侧栏'] },
    { id: 'settings.linkOpen.local.label', fallbackTargetId: 'settings-search-target-personalization-link-open', tab: 'personalization', targetId: 'settings-search-target-personalization-link-open', titleKey: 'settings.linkOpen.local.label', sectionKey: 'settings.sections.linkOpen', aliases: ['open externally', '系统浏览器'] },
    { id: 'settings.compatMode.title', fallbackTargetId: 'settings-search-target-personalization-tips', tab: 'personalization', targetId: 'settings-search-target-personalization-tips', titleKey: 'settings.compatMode.title', sectionKey: 'settings.sections.compatMode' },
  ],
} satisfies SettingsSearchModule;
