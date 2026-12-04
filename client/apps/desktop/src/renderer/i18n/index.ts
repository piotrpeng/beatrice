/**
 * i18n 入口 —— 同步 init i18next，导出常量与类型。
 *
 * 设计要点：
 * - 资源同步 import (零网络/零 IO)，i18n.init 同步完成 → React 首屏不闪。
 * - 默认 namespace 为 'common'；体积较小、边界清晰的功能文案可独立拆分。
 * - fallbackLng：缺 key 时不显示 key 本身,直接回退英文。
 * - 不接 LanguageDetector backend，用户偏好全部在 useLocale 里走 localStorage。
 *   'system' 的实际语言由 main 侧读取 OS 首选语言后传入 renderer。
 */
// Modified by the Kwork project.

import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import { BRAND_NAME } from '@cindy/maker-shared/branding';

import enCommon from './locales/en/common.json';
import enAiRename from './locales/en/aiRename.json';
import zhCNCommon from './locales/zh-CN/common.json';
import zhCNAiRename from './locales/zh-CN/aiRename.json';
import zhTWCommon from './locales/zh-TW/common.json';
import zhTWAIName from './locales/zh-TW/aiRename.json';
import jaCommon from './locales/ja/common.json';
import jaAiRename from './locales/ja/aiRename.json';
import koCommon from './locales/ko/common.json';
import koAiRename from './locales/ko/aiRename.json';
import en_team from './locales/en/team.json';
import en_teamSpaces from './locales/en/teamSpaces.json';
import en_teamEmployees from './locales/en/teamEmployees.json';
import en_teamProjects from './locales/en/teamProjects.json';
import en_teamIssues from './locales/en/teamIssues.json';
import en_teamIssueViews from './locales/en/teamIssueViews.json';
import en_teamRuns from './locales/en/teamRuns.json';
import en_teamSkills from './locales/en/teamSkills.json';
import en_teamSquads from './locales/en/teamSquads.json';
import en_teamWorkflows from './locales/en/teamWorkflows.json';
import en_teamQuickActions from './locales/en/teamQuickActions.json';
import en_teamChat from './locales/en/teamChat.json';
import en_teamAutopilots from './locales/en/teamAutopilots.json';
import en_teamWakeups from './locales/en/teamWakeups.json';
import en_teamInbox from './locales/en/teamInbox.json';
import en_teamUsage from './locales/en/teamUsage.json';
import en_teamVcs from './locales/en/teamVcs.json';
import en_teamChannels from './locales/en/teamChannels.json';
import en_teamTemplates from './locales/en/teamTemplates.json';
import en_teamGoals from './locales/en/teamGoals.json';
import zhCN_team from './locales/zh-CN/team.json';
import zhCN_teamSpaces from './locales/zh-CN/teamSpaces.json';
import zhCN_teamEmployees from './locales/zh-CN/teamEmployees.json';
import zhCN_teamProjects from './locales/zh-CN/teamProjects.json';
import zhCN_teamIssues from './locales/zh-CN/teamIssues.json';
import zhCN_teamIssueViews from './locales/zh-CN/teamIssueViews.json';
import zhCN_teamRuns from './locales/zh-CN/teamRuns.json';
import zhCN_teamSkills from './locales/zh-CN/teamSkills.json';
import zhCN_teamSquads from './locales/zh-CN/teamSquads.json';
import zhCN_teamWorkflows from './locales/zh-CN/teamWorkflows.json';
import zhCN_teamQuickActions from './locales/zh-CN/teamQuickActions.json';
import zhCN_teamChat from './locales/zh-CN/teamChat.json';
import zhCN_teamAutopilots from './locales/zh-CN/teamAutopilots.json';
import zhCN_teamWakeups from './locales/zh-CN/teamWakeups.json';
import zhCN_teamInbox from './locales/zh-CN/teamInbox.json';
import zhCN_teamUsage from './locales/zh-CN/teamUsage.json';
import zhCN_teamVcs from './locales/zh-CN/teamVcs.json';
import zhCN_teamChannels from './locales/zh-CN/teamChannels.json';
import zhCN_teamTemplates from './locales/zh-CN/teamTemplates.json';
import zhCN_teamGoals from './locales/zh-CN/teamGoals.json';
import zhTW_team from './locales/zh-TW/team.json';
import zhTW_teamSpaces from './locales/zh-TW/teamSpaces.json';
import zhTW_teamEmployees from './locales/zh-TW/teamEmployees.json';
import zhTW_teamProjects from './locales/zh-TW/teamProjects.json';
import zhTW_teamIssues from './locales/zh-TW/teamIssues.json';
import zhTW_teamIssueViews from './locales/zh-TW/teamIssueViews.json';
import zhTW_teamRuns from './locales/zh-TW/teamRuns.json';
import zhTW_teamSkills from './locales/zh-TW/teamSkills.json';
import zhTW_teamSquads from './locales/zh-TW/teamSquads.json';
import zhTW_teamWorkflows from './locales/zh-TW/teamWorkflows.json';
import zhTW_teamQuickActions from './locales/zh-TW/teamQuickActions.json';
import zhTW_teamChat from './locales/zh-TW/teamChat.json';
import zhTW_teamAutopilots from './locales/zh-TW/teamAutopilots.json';
import zhTW_teamWakeups from './locales/zh-TW/teamWakeups.json';
import zhTW_teamInbox from './locales/zh-TW/teamInbox.json';
import zhTW_teamUsage from './locales/zh-TW/teamUsage.json';
import zhTW_teamVcs from './locales/zh-TW/teamVcs.json';
import zhTW_teamChannels from './locales/zh-TW/teamChannels.json';
import zhTW_teamTemplates from './locales/zh-TW/teamTemplates.json';
import zhTW_teamGoals from './locales/zh-TW/teamGoals.json';
import ja_team from './locales/ja/team.json';
import ja_teamSpaces from './locales/ja/teamSpaces.json';
import ja_teamEmployees from './locales/ja/teamEmployees.json';
import ja_teamProjects from './locales/ja/teamProjects.json';
import ja_teamIssues from './locales/ja/teamIssues.json';
import ja_teamIssueViews from './locales/ja/teamIssueViews.json';
import ja_teamRuns from './locales/ja/teamRuns.json';
import ja_teamSkills from './locales/ja/teamSkills.json';
import ja_teamSquads from './locales/ja/teamSquads.json';
import ja_teamWorkflows from './locales/ja/teamWorkflows.json';
import ja_teamQuickActions from './locales/ja/teamQuickActions.json';
import ja_teamChat from './locales/ja/teamChat.json';
import ja_teamAutopilots from './locales/ja/teamAutopilots.json';
import ja_teamWakeups from './locales/ja/teamWakeups.json';
import ja_teamInbox from './locales/ja/teamInbox.json';
import ja_teamUsage from './locales/ja/teamUsage.json';
import ja_teamVcs from './locales/ja/teamVcs.json';
import ja_teamChannels from './locales/ja/teamChannels.json';
import ja_teamTemplates from './locales/ja/teamTemplates.json';
import ja_teamGoals from './locales/ja/teamGoals.json';
import ko_team from './locales/ko/team.json';
import ko_teamSpaces from './locales/ko/teamSpaces.json';
import ko_teamEmployees from './locales/ko/teamEmployees.json';
import ko_teamProjects from './locales/ko/teamProjects.json';
import ko_teamIssues from './locales/ko/teamIssues.json';
import ko_teamIssueViews from './locales/ko/teamIssueViews.json';
import ko_teamRuns from './locales/ko/teamRuns.json';
import ko_teamSkills from './locales/ko/teamSkills.json';
import ko_teamSquads from './locales/ko/teamSquads.json';
import ko_teamWorkflows from './locales/ko/teamWorkflows.json';
import ko_teamQuickActions from './locales/ko/teamQuickActions.json';
import ko_teamChat from './locales/ko/teamChat.json';
import ko_teamAutopilots from './locales/ko/teamAutopilots.json';
import ko_teamWakeups from './locales/ko/teamWakeups.json';
import ko_teamInbox from './locales/ko/teamInbox.json';
import ko_teamUsage from './locales/ko/teamUsage.json';
import ko_teamVcs from './locales/ko/teamVcs.json';
import ko_teamChannels from './locales/ko/teamChannels.json';
import ko_teamTemplates from './locales/ko/teamTemplates.json';
import ko_teamGoals from './locales/ko/teamGoals.json';
import { DEFAULT_LOCALE } from '../../shared/locale';

export {
  DEFAULT_LOCALE,
  resolvePreferredSystemLocale,
  resolveSystemLocale,
  SUPPORTED_LOCALES,
} from '../../shared/locale';
export type { LocalePreference, SupportedLocale } from '../../shared/locale';

/** Team 模式每个领域一个 namespace（各建设项各写各的文件，互不冲突）。 */
export const TEAM_NAMESPACES = ['team', 'teamSpaces', 'teamEmployees', 'teamProjects', 'teamIssues', 'teamIssueViews', 'teamRuns', 'teamSkills', 'teamSquads', 'teamWorkflows', 'teamQuickActions', 'teamChat', 'teamAutopilots', 'teamWakeups', 'teamInbox', 'teamUsage', 'teamVcs', 'teamTemplates', 'teamGoals', 'teamChannels'] as const;

const resources = {
  en: { common: enCommon, aiRename: enAiRename, team: en_team, teamSpaces: en_teamSpaces, teamEmployees: en_teamEmployees, teamProjects: en_teamProjects, teamIssues: en_teamIssues, teamIssueViews: en_teamIssueViews, teamRuns: en_teamRuns, teamSkills: en_teamSkills, teamSquads: en_teamSquads, teamWorkflows: en_teamWorkflows, teamQuickActions: en_teamQuickActions, teamChat: en_teamChat, teamAutopilots: en_teamAutopilots, teamWakeups: en_teamWakeups, teamInbox: en_teamInbox, teamUsage: en_teamUsage, teamVcs: en_teamVcs, teamChannels: en_teamChannels, teamTemplates: en_teamTemplates, teamGoals: en_teamGoals },
  'zh-CN': { common: zhCNCommon, aiRename: zhCNAiRename, team: zhCN_team, teamSpaces: zhCN_teamSpaces, teamEmployees: zhCN_teamEmployees, teamProjects: zhCN_teamProjects, teamIssues: zhCN_teamIssues, teamIssueViews: zhCN_teamIssueViews, teamRuns: zhCN_teamRuns, teamSkills: zhCN_teamSkills, teamSquads: zhCN_teamSquads, teamWorkflows: zhCN_teamWorkflows, teamQuickActions: zhCN_teamQuickActions, teamChat: zhCN_teamChat, teamAutopilots: zhCN_teamAutopilots, teamWakeups: zhCN_teamWakeups, teamInbox: zhCN_teamInbox, teamUsage: zhCN_teamUsage, teamVcs: zhCN_teamVcs, teamChannels: zhCN_teamChannels, teamTemplates: zhCN_teamTemplates, teamGoals: zhCN_teamGoals },
  'zh-TW': { common: zhTWCommon, aiRename: zhTWAIName, team: zhTW_team, teamSpaces: zhTW_teamSpaces, teamEmployees: zhTW_teamEmployees, teamProjects: zhTW_teamProjects, teamIssues: zhTW_teamIssues, teamIssueViews: zhTW_teamIssueViews, teamRuns: zhTW_teamRuns, teamSkills: zhTW_teamSkills, teamSquads: zhTW_teamSquads, teamWorkflows: zhTW_teamWorkflows, teamQuickActions: zhTW_teamQuickActions, teamChat: zhTW_teamChat, teamAutopilots: zhTW_teamAutopilots, teamWakeups: zhTW_teamWakeups, teamInbox: zhTW_teamInbox, teamUsage: zhTW_teamUsage, teamVcs: zhTW_teamVcs, teamChannels: zhTW_teamChannels, teamTemplates: zhTW_teamTemplates, teamGoals: zhTW_teamGoals },
  ja: { common: jaCommon, aiRename: jaAiRename, team: ja_team, teamSpaces: ja_teamSpaces, teamEmployees: ja_teamEmployees, teamProjects: ja_teamProjects, teamIssues: ja_teamIssues, teamIssueViews: ja_teamIssueViews, teamRuns: ja_teamRuns, teamSkills: ja_teamSkills, teamSquads: ja_teamSquads, teamWorkflows: ja_teamWorkflows, teamQuickActions: ja_teamQuickActions, teamChat: ja_teamChat, teamAutopilots: ja_teamAutopilots, teamWakeups: ja_teamWakeups, teamInbox: ja_teamInbox, teamUsage: ja_teamUsage, teamVcs: ja_teamVcs, teamChannels: ja_teamChannels, teamTemplates: ja_teamTemplates, teamGoals: ja_teamGoals },
  ko: { common: koCommon, aiRename: koAiRename, team: ko_team, teamSpaces: ko_teamSpaces, teamEmployees: ko_teamEmployees, teamProjects: ko_teamProjects, teamIssues: ko_teamIssues, teamIssueViews: ko_teamIssueViews, teamRuns: ko_teamRuns, teamSkills: ko_teamSkills, teamSquads: ko_teamSquads, teamWorkflows: ko_teamWorkflows, teamQuickActions: ko_teamQuickActions, teamChat: ko_teamChat, teamAutopilots: ko_teamAutopilots, teamWakeups: ko_teamWakeups, teamInbox: ko_teamInbox, teamUsage: ko_teamUsage, teamVcs: ko_teamVcs, teamChannels: ko_teamChannels, teamTemplates: ko_teamTemplates, teamGoals: ko_teamGoals },
} as const;

// 同步 init —— 没有 backend / detector / suspense，i18n.init 立即返回。
// 不 await 也安全：所有 t() 调用之前 init 已经完成 (本文件 import 即 init)。
void i18n.use(initReactI18next).init({
  resources,
  lng: DEFAULT_LOCALE,
  // 缺 key 回退英文。
  fallbackLng: { default: [DEFAULT_LOCALE] },
  defaultNS: 'common',
  ns: ['common', 'aiRename', ...TEAM_NAMESPACES],
  interpolation: {
    escapeValue: false, // React 已转义
    // 品牌名单一事实源:locale 文案里的 {{appName}} 全部由此注入,改名只改
    // @cindy/maker-shared/branding 的 BRAND_NAME(见该文件对"不跟随改名"标识符的说明)。
    defaultVariables: { appName: BRAND_NAME },
  },
  parseMissingKeyHandler(key: string, defaultValue?: string) {
    if (
      (key.startsWith('ipcError.') || key.startsWith('chat.remoteError.')) &&
      key !== 'ipcError.INTERNAL'
    ) {
      const lng = i18n.resolvedLanguage || i18n.language;
      const fallback =
        i18n.getResource(lng, 'common', 'ipcError.INTERNAL') ??
        i18n.getResource('en', 'common', 'ipcError.INTERNAL');
      if (typeof fallback === 'string') return fallback;
    }
    return defaultValue ?? key;
  },
  returnNull: false,
});

export { i18n };
export default i18n;
