/**
 * 设置页里的「团队空间」一块（`/settings?space=<id>&team=<分区>`）：从 Team 进设置时，应用设置的导航下面接上当前空间的分区。
 * 每个分区一个文件（pages/settings/*），各项只改自己的分区文件。
 *
 * - TeamSettingsScope：给这块挂上 Team 的查询缓存、团队字典和空间 id（设置页不在 Team 外壳里）；
 * - TeamSettingsNav：组头是空间头像 + 名字，下面按 团队空间 → 任务与工作流 → 个人 → 连接 分组，行样式和应用设置导航一致；
 * - TeamSettingsPanel：分区大标题 + 范围徽标；只有所有者 / 管理员能改的分区（ADMIN_ONLY_TABS），普通成员在左栏看到锁、页内顶部是只读提示卡；
 *   设置搜索选中某一行时，分区里带 `data-settings-anchor` 的那一行滚进视野并闪一下。
 * 名字、头像、「关于你」、时区跟人走，不分空间，在应用设置「通用」里（TeamProfileFields）。
 */
import { SettingsPageHeader } from '@/components/settings/SettingsPageHeader';
import {
  AlarmClock,
  Bell,
  Boxes,
  FolderGit2,
  ListPlus,
  Lock,
  MessagesSquare,
  MousePointerClick,
  Server,
  Settings2,
  Tags,
  Users,
  Workflow,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { Avatar } from '@/components/avatar/Avatar';
import { NAV_ITEM_ACTIVE_CLASS, NAV_ITEM_CLASS, NAV_ITEM_IDLE_CLASS } from '@/components/settings/SettingsSidebarNav';
import { TruncatedTooltip } from '@/components/ui/truncated-tooltip';
import { cn } from '@/lib/utils';

import { TeamApiError } from '../../api';
import { TeamTip } from '../../components/TeamTip';
import { IssueCatalogProvider } from '../../issues/catalog';
import { TeamSpaceIdContext } from '../../nav';
import { teamQueryClient } from '../../query/client';
import { spaceDetailOptions } from '../../query/queries';
import { TeamQueryProvider } from '../../query/TeamQueryProvider';
import { useChannelsConfig } from '../../channels/ChannelParts';
import { useSpace, type SpaceDetail } from '../../spaces/useSpace';
import { canManageSpace } from '../../templates/model';
import { ChannelsSettings } from './ChannelsSettings';
import { CodeSettings } from './CodeSettings';
import { GeneralSettings } from './GeneralSettings';
import { LabelsSettings } from './LabelsSettings';
import { McpSettings } from './McpSettings';
import { MembersSettings } from './MembersSettings';
import { NotificationsSettings } from './NotificationsSettings';
import { PreferencesSettings } from './PreferencesSettings';
import { PropertiesSettings } from './PropertiesSettings';
import { QuickActionsSettings } from './QuickActionsSettings';
import { ReadOnlyNotice } from './ReadOnlyNotice';
import { SettingsActionsSlot, SettingsScopeBadge, type SettingsScope } from './SettingsLayout';
import { TemplatesSettings } from './TemplatesSettings';
import { WakeupsSettings } from './WakeupsSettings';
import { WorkflowsSettings } from './WorkflowsSettings';
import { buildSettingsDocs, type SettingsSearchDoc } from './searchIndex';
import { LOCATE_FLASH_MS } from '../../components/motion';

interface TeamSettingsTab {
  id: string;
  icon: LucideIcon;
  Component: ComponentType;
}

export const TEAM_SETTINGS_GROUPS: { id: string; tabs: TeamSettingsTab[] }[] = [
  {
    id: 'workspace',
    tabs: [
      { id: 'general', icon: Settings2, Component: GeneralSettings },
      { id: 'members', icon: Users, Component: MembersSettings },
      { id: 'templates', icon: Boxes, Component: TemplatesSettings },
    ],
  },
  {
    id: 'issues',
    tabs: [
      { id: 'workflows', icon: Workflow, Component: WorkflowsSettings },
      { id: 'wakeups', icon: AlarmClock, Component: WakeupsSettings },
      { id: 'labels', icon: Tags, Component: LabelsSettings },
      { id: 'properties', icon: ListPlus, Component: PropertiesSettings },
      { id: 'quick-actions', icon: Zap, Component: QuickActionsSettings },
    ],
  },
  {
    id: 'personal',
    tabs: [
      { id: 'preferences', icon: MousePointerClick, Component: PreferencesSettings },
      { id: 'notifications', icon: Bell, Component: NotificationsSettings },
    ],
  },
  {
    id: 'connections',
    tabs: [
      { id: 'code', icon: FolderGit2, Component: CodeSettings },
      { id: 'mcp', icon: Server, Component: McpSettings },
      { id: 'channels', icon: MessagesSquare, Component: ChannelsSettings },
    ],
  },
];

const TEAM_SETTINGS_TABS = TEAM_SETTINGS_GROUPS.flatMap((g) => g.tabs);
export const TEAM_SETTINGS_TAB_IDS = TEAM_SETTINGS_TABS.map((tab) => tab.id);

/** `?team=` 认不出（旧链接、拼错）时落到第一个分区 */
export function resolveTeamSettingsTab(raw: string | null): string {
  return TEAM_SETTINGS_TAB_IDS.includes(raw ?? '') ? raw! : TEAM_SETTINGS_TAB_IDS[0];
}

/** 只有所有者 / 管理员能改的分区：普通成员左栏打锁、页内顶部给「只读」提示卡 */
const ADMIN_ONLY_TABS = new Set(['general', 'members', 'templates', 'properties', 'code', 'mcp']);

/** 控制面没开放聊天工具渠道（ADR-0043）时不出现的分区 */
const CHANNEL_TABS = new Set(['channels']);
function useVisibleTab() {
  const { enabled } = useChannelsConfig();
  return (id: string) => enabled || !CHANNEL_TABS.has(id);
}

/** 每个分区的设置存在哪：这台电脑 / 当前团队空间（页头徽标） */
const TAB_SCOPE: Record<string, SettingsScope> = { preferences: 'device' };
const scopeOf = (id: string): SettingsScope => TAB_SCOPE[id] ?? 'space';

function missingTeamSpace(error: unknown): boolean {
  return error instanceof TeamApiError && error.status === 404 && error.code === 'team_space_not_found';
}

/** 重新核对深链指向的空间。新建或刚加入的空间可能还没出现在缓存的空间列表里。 */
export function useSettingsTeamSpace(spaceId: string | null): { space: SpaceDetail | null; missing: boolean } {
  const query = useQuery({
    ...spaceDetailOptions(spaceId ?? ''),
    refetchOnMount: 'always',
    retry: (count, error) => count < 1 && !missingTeamSpace(error),
  }, teamQueryClient);
  const missing = query.fetchStatus === 'idle' && missingTeamSpace(query.error);
  return { space: missing ? null : query.data ?? null, missing };
}

export function TeamSettingsScope({ spaceId, children }: { spaceId: string; children: ReactNode }) {
  return (
    <TeamQueryProvider>
      <TeamSpaceIdContext.Provider value={spaceId}>
        <IssueCatalogProvider spaceId={spaceId}>{children}</IssueCatalogProvider>
      </TeamSpaceIdContext.Provider>
    </TeamQueryProvider>
  );
}

/** 团队空间各分区和设置行的搜索条目（应用设置的搜索框一起搜） */
export function useTeamSettingsSearchDocs(): SettingsSearchDoc[] {
  const { t } = useTranslation(['team', 'teamSpaces', 'teamIssues', 'teamChat']);
  const visible = useVisibleTab();
  const ids = TEAM_SETTINGS_TAB_IDS.filter(visible);
  const key = ids.join(',');
  return useMemo(() => buildSettingsDocs((k) => t(k), ids), [t, key]); // eslint-disable-line react-hooks/exhaustive-deps
}

export function TeamSettingsNav({
  spaceId,
  active,
  onSelect,
}: {
  spaceId: string;
  /** 选中的分区；选的是应用设置时为 null */
  active: string | null;
  onSelect: (tab: string) => void;
}) {
  const { t } = useTranslation('team');
  const { space } = useSpace(spaceId);
  // 角色没取到之前不打锁，免得管理员也闪一下
  const readOnly = !!space && !canManageSpace(space.role);
  const visible = useVisibleTab();
  const navRef = useRef<HTMLDivElement>(null);
  // 从链接直接打开团队空间的分区时，这一块在导航下面，滚进视野
  useEffect(() => {
    if (active) navRef.current?.querySelector('[aria-current="page"]')?.scrollIntoView?.({ block: 'nearest' });
  }, [active]);

  return (
    <div ref={navRef} role="group" aria-label={t('settings.groups.workspace')} data-team-settings-nav
      className="mt-3 flex flex-col gap-0.5 border-t border-[var(--border-default)] pt-3">
      <div className="flex items-center gap-2 px-3 pb-1 text-12 font-medium text-[var(--text-tertiary)]">
        {space && <Avatar kind="space" name={space.name} avatar={space.icon} />}
        {space && (
          <TruncatedTooltip content={space.name} side="right" focusable>
            <span className="min-w-0 truncate text-[var(--text-secondary)]">{space.name}</span>
          </TruncatedTooltip>
        )}
        <span className={cn('shrink-0', space && 'ml-auto')}>{t('settings.groups.workspace')}</span>
      </div>
      {TEAM_SETTINGS_GROUPS.map((group) => (
        // 「团队空间」这一组的名字就是整块的组头，不再单独成组
        <div key={group.id} role={group.id === 'workspace' ? undefined : 'group'}
          aria-label={group.id === 'workspace' ? undefined : t(`settings.groups.${group.id}`)} className="flex flex-col gap-0.5">
          {group.id !== 'workspace' && (
            <div className="px-3 pb-1 pt-2.5 text-12 font-medium text-[var(--text-tertiary)]">{t(`settings.groups.${group.id}`)}</div>
          )}
          {group.tabs.filter((tab) => visible(tab.id)).map((tab) => {
            const selected = tab.id === active;
            const locked = readOnly && ADMIN_ONLY_TABS.has(tab.id);
            return (
              <TeamTip key={tab.id} text={locked ? t('settings.adminOnly') : null}>
                <button
                  type="button"
                  aria-current={selected ? 'page' : undefined}
                  onClick={() => onSelect(tab.id)}
                  className={cn(NAV_ITEM_CLASS, selected ? NAV_ITEM_ACTIVE_CLASS : NAV_ITEM_IDLE_CLASS)}
                >
                  <tab.icon size={15} strokeWidth={1.8} aria-hidden
                    className={cn('shrink-0', selected ? 'text-sidebar-item-active-foreground' : 'text-[var(--settings-menu-text)]')} />
                  <span className="truncate leading-none">{t(`settings.${tab.id}`)}</span>
                  {locked && <Lock size={12} strokeWidth={1.8} aria-hidden className="ml-auto shrink-0 opacity-70" />}
                </button>
              </TeamTip>
            );
          })}
        </div>
      ))}
    </div>
  );
}

export function TeamSettingsPanel({
  spaceId,
  tab,
  jump,
}: {
  spaceId: string;
  tab: string;
  /** 搜索选中的设置行；n 保证连选同一行也再闪一次 */
  jump: { anchor: string; n: number } | null;
}) {
  const { t } = useTranslation('team');
  const { space, members } = useSpace(spaceId);
  const readOnly = !!space && !canManageSpace(space.role);
  const admins = members.filter((m) => canManageSpace(m.role)).map((m) => m.display_name || m.username);
  const active = TEAM_SETTINGS_TABS.find((x) => x.id === tab) ?? TEAM_SETTINGS_TABS[0];
  const contentRef = useRef<HTMLDivElement>(null);
  const [actionsSlot, setActionsSlot] = useState<HTMLDivElement | null>(null);
  // 目标分区刚切过来时行还没渲染（要等数据），最多等 1.5 秒；找到后滚到视野中间，闪 1.6 秒
  useEffect(() => {
    if (!jump) return;
    let raf = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let row: HTMLElement | null | undefined;
    const startedAt = Date.now();
    const find = () => {
      row = contentRef.current?.querySelector<HTMLElement>(`[data-settings-anchor="${jump.anchor}"]`);
      if (row) {
        row.scrollIntoView?.({ block: 'center' });
        row.setAttribute('data-flash', 'true');
        const flashed = row;
        timer = setTimeout(() => flashed.removeAttribute('data-flash'), LOCATE_FLASH_MS);
      } else if (Date.now() - startedAt < 1500) {
        raf = requestAnimationFrame(find);
      }
    };
    find();
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(timer);
      row?.removeAttribute('data-flash');
    };
  }, [jump]);

  return (
    <div role="tabpanel" aria-label={t(`settings.${active.id}`)} ref={contentRef}
      className="[&_[data-settings-anchor]]:transition-colors [&_[data-settings-anchor]]:duration-[var(--motion-base)] [&_[data-flash=true]]:bg-[color-mix(in_srgb,var(--warning-accent)_14%,transparent)]">
      <SettingsPageHeader title={t(`settings.${active.id}`)}>
        <SettingsScopeBadge scope={scopeOf(active.id)} />
        {/* 页头右侧操作（照 Multica SettingsTab actions），由分区页经 SettingsTab 的 actions 放进来 */}
        <div ref={setActionsSlot} className="ml-auto flex items-center gap-2 empty:hidden" />
      </SettingsPageHeader>
      {readOnly && ADMIN_ONLY_TABS.has(active.id) && <ReadOnlyNotice names={admins} />}
      <SettingsActionsSlot.Provider value={actionsSlot}>
        <active.Component />
      </SettingsActionsSlot.Provider>
    </div>
  );
}
