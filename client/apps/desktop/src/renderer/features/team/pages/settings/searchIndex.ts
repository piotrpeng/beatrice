/**
 * 设置搜索的索引与匹配（照 Multica settings-search）：每个分区一条（分区名），有「行锚点」的分区再加每个设置行一条。
 * 行锚点对应分区文件里的 `data-settings-anchor`，搜索选中后页面滚到那一行并闪一下。
 * 匹配：名称 / 说明包含搜索词，或名称拼音（全拼、首字母、混拼）前缀匹配（复用 employees/activity 的 matchesPinyin）。
 */
import { matchesPinyin } from '../../employees/activity';

/** 带行锚点的设置行：i18n 键（带命名空间）和行锚点；说明键可省 */
const ROWS: { tab: string; anchor: string; label: string; hint?: string }[] = [
  { tab: 'general', anchor: 'icon', label: 'teamSpaces:general.icon', hint: 'teamSpaces:general.iconHint' },
  { tab: 'general', anchor: 'name', label: 'teamSpaces:general.name' },
  { tab: 'general', anchor: 'description', label: 'teamSpaces:general.description', hint: 'teamSpaces:general.descriptionHint' },
  { tab: 'general', anchor: 'context', label: 'teamSpaces:general.context', hint: 'teamSpaces:general.contextHint' },
  { tab: 'general', anchor: 'slug', label: 'teamSpaces:general.slug', hint: 'teamSpaces:general.slugHint' },
  { tab: 'general', anchor: 'prefix', label: 'teamSpaces:general.prefix' },
  { tab: 'general', anchor: 'auto-archive', label: 'teamSpaces:general.autoArchive' },
  { tab: 'members', anchor: 'add', label: 'teamSpaces:members.addTitle' },
  { tab: 'preferences', anchor: 'sticky-comment-bar', label: 'teamIssues:prefs.sticky' },
  { tab: 'preferences', anchor: 'running-employee-reply', label: 'teamIssues:prefs.runningReply.title' },
  { tab: 'preferences', anchor: 'comment-image-layout', label: 'teamIssues:prefs.imageLayout.title' },
  { tab: 'preferences', anchor: 'floating-chat', label: 'teamChat:floating.setting' },
  { tab: 'preferences', anchor: 'quick-chat-employee', label: 'teamChat:floating.quickEmployee' },
];

export interface SettingsSearchDoc {
  /** 结果的稳定标识：`tab` 或 `tab#anchor` */
  id: string;
  tab: string;
  anchor?: string;
  label: string;
  hint: string;
  /** 所在分区名（分区自己的那条为空） */
  tabLabel: string;
}

export function buildSettingsDocs(t: (key: string) => string, tabIds: readonly string[]): SettingsSearchDoc[] {
  const docs: SettingsSearchDoc[] = tabIds.map((tab) => ({ id: tab, tab, label: t(`team:settings.${tab}`), hint: '', tabLabel: '' }));
  for (const row of ROWS) {
    if (!tabIds.includes(row.tab)) continue;
    docs.push({
      id: `${row.tab}#${row.anchor}`,
      tab: row.tab,
      anchor: row.anchor,
      label: t(row.label),
      hint: row.hint ? t(row.hint) : '',
      tabLabel: t(`team:settings.${row.tab}`),
    });
  }
  return docs;
}

/** 名称命中排在只命中说明的前面；空搜索词不返回任何东西 */
export function searchSettings(docs: SettingsSearchDoc[], query: string): SettingsSearchDoc[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const byLabel = (d: SettingsSearchDoc) => d.label.toLowerCase().includes(q) || matchesPinyin(d.label, q);
  const named = docs.filter(byLabel);
  const rest = docs.filter((d) => !named.includes(d) && (d.hint.toLowerCase().includes(q) || d.tabLabel.toLowerCase().includes(q) || matchesPinyin(d.tabLabel, q)));
  return [...named, ...rest];
}
