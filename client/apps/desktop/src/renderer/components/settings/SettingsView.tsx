// Modified by the Kwork project.
import { SettingsPageHeader } from './SettingsPageHeader';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Navigate, useNavigate, useOutletContext, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useSyncExternalStore } from 'react';
import { ArrowLeft } from 'lucide-react';

import { cn } from '@/lib/utils';
import { Tip } from '@/components/ui/tooltip';
import { TAB_IDS, TAB_LABEL_KEY, isSettingsTab } from '@/lib/tabLabels';
import type { SettingsTab } from '@/lib/tabLabels';
import { AgentIslandSection } from './AgentIslandSection';
import { SettingsSidebarNav } from './SettingsSidebarNav';
import { isLegacyAppearanceDeepLink, resolveSettingsSearchEntry } from './settingsSearchCatalog';
import { SettingsSearchNavigationContext } from './SettingsSearchNavigation';
import type { SettingsSearchContext } from './settingsSearchTypes';
import { useSettingsSectionTarget } from './useSettingsSectionTarget';
import { useSettingsEscape } from './useSettingsEscape';
import { UserProfileCard } from './UserProfileCard';
import { VoiceInputSection } from './VoiceInputSection';
import { AppearanceSection } from './AppearanceSection';
import { SubagentModelSection } from './SubagentModelSection';
import { ProvidersSection } from './ProvidersSection';
import { AwbModelCatalogSection } from './AwbModelCatalogSection';
import { McpServersSection } from './McpServersSection';
import { RemoteControlSection } from './RemoteControlSection';
import { NotificationSection } from './NotificationSection';
import { WindowBehaviorSection, showsWindowBehaviorSection } from './WindowBehaviorSection';
import { ComposerSendShortcutSection } from './ComposerSendShortcutSection';
import { SoloTaskPreferencesSection } from './SoloTaskPreferencesSection';
import { KeyboardShortcutsSection } from './KeyboardShortcutsSection';
import { LanguageSection } from './LanguageSection';
import { LogoutSection } from './LogoutSection';
import { ImBotSection, isImBotSettingsGroup, type ImBotSettingsGroup } from './ImBotSection';
import { AboutSection } from './AboutSection';
import { UserPromptSection } from './UserPromptSection';
import { MemorySection } from './MemorySection';
import { CompactionSection } from './CompactionSection';
import { TerminalShellSection } from './TerminalShellSection';
import { LinkOpenSection } from './LinkOpenSection';
import { StreamFadeSection } from './StreamFadeSection';
import { TipsSection } from './TipsSection';
import { ExperimentalSection } from './ExperimentalSection';
import { GitSafetySection } from './GitSafetySection';
import { SessionImportSection } from './SessionImportSection';
import { HelpSection } from './HelpSection';
import { HelpAssistantPanel } from './HelpAssistantPanel';
import { AgentResourceSection } from './AgentResourceSection';
import { CollaborationSection } from './CollaborationSection';
import { QuotaRetrySection } from './QuotaRetrySection';
import { BuiltinToolsSection } from './BuiltinToolsSection';
import { ContactsSection } from './contacts/ContactsSection';
import { ComputerUseSection } from './ComputerUseSection';
import { useAuth } from '@/contexts/AuthContext';
import { getLastWorkingDir, subscribeToLastWorkingDir } from '@/state/lastWorkingDir';
import { BillingSettingsSection } from '@/features/billing/BillingPage';
import { canAccessBillingSettings } from './billingVisibility';
import { UsageHistorySection } from './usage/UsageHistorySection';
import { TeamProfileFields } from '@/features/team/pages/settings/TeamProfileFields';
import {
  TeamSettingsNav,
  TeamSettingsPanel,
  TeamSettingsScope,
  resolveTeamSettingsTab,
  useSettingsTeamSpace,
  useTeamSettingsSearchDocs,
} from '@/features/team/pages/settings/TeamSettingsSection';
import { searchSettings as searchTeamSettings } from '@/features/team/pages/settings/searchIndex';
import { SettingsSearchBox, type ExtraSettingsSearch } from './SettingsSearchBox';
import { awbHiddenSettingsTabs, isAwbProductModeEnabled } from '../../../shared/awbProductMode';
import { CURRENT_CINDY_REGION } from '../../../shared/brandRegion';

const DEFAULT_SETTINGS_MENU_WIDTH = 260;

interface SettingsOutletContext {
  sidebarWidth?: number;
}

export function SettingsView() {
  const navigate = useNavigate();
  const outletContext = useOutletContext<SettingsOutletContext | null>();
  const [searchParams, setSearchParams] = useSearchParams();
  const { t } = useTranslation();
  const [searchActivation, setSearchActivation] = useState(0);
  const { mode, dataOwnerId, user } = useAuth();
  const menuWidth = outletContext?.sidebarWidth ?? DEFAULT_SETTINGS_MENU_WIDTH;
  const [helpAssistantOpen, setHelpAssistantOpen] = useState(false);
  const workingDir = useSyncExternalStore(
    subscribeToLastWorkingDir,
    getLastWorkingDir,
    getLastWorkingDir,
  );
  const rawTab = searchParams.get('tab');
  const rawSection = searchParams.get('section');
  // 从 Team 进来时带 ?space=：导航下面接上这个团队空间的设置；?team= 是选中的团队空间分区
  const spaceParam = searchParams.get('space');
  const { space: teamSpace, missing: teamSpaceMissing } = useSettingsTeamSpace(spaceParam);
  const teamTab = teamSpace && searchParams.has('team') ? resolveTeamSettingsTab(searchParams.get('team')) : null;
  const [teamJump, setTeamJump] = useState<{ anchor: string; n: number } | null>(null);
  const canAccessBilling = canAccessBillingSettings({
    mode,
    membershipKind: user?.membershipKind ?? null,
  });
  const productHiddenTabs = useMemo(() => new Set(awbHiddenSettingsTabs()), []);
  const shouldRedirectToPlugins =
    rawTab === 'ghosts' || rawTab === 'api-keys' || rawTab === 'connections';

  const activeTab = useMemo<SettingsTab>(() => {
    const raw = rawTab;
    // legacy 别名:旧「远端机器」(remote) /「设备互联」(devices) 已并入「远程控制」(remote-control)。
    if (raw === 'remote' || raw === 'devices') return 'remote-control';
    // legacy 别名:旧「飞书机器人」(feishu-bot) /「Slack 机器人」(slack-bot) 已并入「IM 机器人」(im-bot)。
    if (raw === 'feishu-bot' || raw === 'slack-bot') {
      return productHiddenTabs.has('im-bot') ? 'remote-control' : 'im-bot';
    }
    // legacy 别名:旧独立「Tina」(tina) 已并入「IM 机器人」(im-bot)。
    if (raw === 'tina') {
      return productHiddenTabs.has('im-bot') ? 'remote-control' : 'im-bot';
    }
    if (raw === 'im-bot' && productHiddenTabs.has('im-bot')) return 'remote-control';
    if (raw === 'agent-island' && (productHiddenTabs.has(raw) || window.electronAPI?.platform !== 'darwin')) return 'general';
    if (raw === 'import' && productHiddenTabs.has('import')) return 'general';
    // AWB 产品模式没有云计费面，用量看「用量历史」；旧的 ?tab=billing 深链落到这里。
    if (raw === 'billing' && isAwbProductModeEnabled()) return 'usage';
    if (raw === 'billing' && (!canAccessBilling || productHiddenTabs.has('billing'))) return 'general';
    // 用量历史读 Server 用量，只在 AWB 产品模式下有数据源。
    if (raw === 'usage' && !isAwbProductModeEnabled()) return 'general';
    // legacy 深链:外观设置原在「通用」、回复动效原在「个性化」,旧 section 深链落到「外观」。
    if (isLegacyAppearanceDeepLink(raw, rawSection)) return 'appearance';
    return isSettingsTab(raw) ? raw : 'general';
  }, [canAccessBilling, productHiddenTabs, rawSection, rawTab]);

  useEffect(() => {
    if (rawTab !== 'billing' || canAccessBilling) return;
    const next = new URLSearchParams(searchParams);
    next.delete('tab');
    // 计费页不可见时它的深链意图(intent=topup)也一并作废,不留在 URL 上等着
    // 用户切到别的 tab 再被误消费。
    next.delete('intent');
    setSearchParams(next, { replace: true });
  }, [canAccessBilling, rawTab, searchParams, setSearchParams]);

  // 已不在这个团队空间（被移出 / 空间删了）：去掉团队空间那一块，留在应用设置
  useEffect(() => {
    if (!spaceParam || !teamSpaceMissing) return;
    const next = new URLSearchParams(searchParams);
    next.delete('space');
    next.delete('team');
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams, spaceParam, teamSpaceMissing]);

  // 「IM 机器人」官方/个人已纵向同页展示；?imGroup=cindy|personal 只负责把
  // 深链滚动到对应分区。旧「飞书机器人」深链继续定位到「个人」。
  const activeImGroupRaw = activeTab === 'im-bot' ? searchParams.get('imGroup') : null;
  const activeImBotGroup: ImBotSettingsGroup | null = isImBotSettingsGroup(activeImGroupRaw)
    ? activeImGroupRaw
    : null;
  const imBotTargetGroup: ImBotSettingsGroup | null =
    activeTab === 'im-bot'
      ? (activeImBotGroup ?? (searchParams.get('tab') === 'feishu-bot' ? 'personal' : null))
      : null;

  // 切分区后外层滚动容器回顶:滚动偏移是容器的、不随内层 key 重挂归零,
  // 长页滚到底再切短页会停在中段(review 反馈)。瞬时回顶,不做平滑。
  const contentScrollRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    contentScrollRef.current?.scrollTo({ top: 0 });
  }, [activeTab, teamTab]);

  const handleSelectTab = useCallback(
    (tab: SettingsTab) => {
      if (tab === activeTab && !teamTab) return;
      const next = new URLSearchParams(searchParams);
      next.delete('team');
      next.delete('openPanel');
      next.delete('ghost');
      next.delete('imGroup');
      next.delete('section');
      // providers 页深链参数(connect/wizard)与计费页深链参数(intent):切走 tab 即
      // 作废,防再切回来被误消费。
      next.delete('connect');
      next.delete('wizard');
      next.delete('intent');
      if (tab === 'general') {
        next.delete('tab');
      } else {
        next.set('tab', tab);
      }
      setSearchParams(next, { replace: true });
    },
    [activeTab, searchParams, setSearchParams, teamTab],
  );

  /** 切到团队空间的某个分区：应用设置的参数和上一个分区自己的参数（workflow、install 等）都不带过去 */
  const selectTeamTab = useCallback(
    (tab: string, jump: { anchor: string; n: number } | null = null) => {
      setTeamJump(jump);
      if (tab === teamTab) return;
      setSearchParams({ space: spaceParam ?? '', team: tab }, { replace: true });
    },
    [setSearchParams, spaceParam, teamTab],
  );
  const teamDocs = useTeamSettingsSearchDocs();
  const teamSearch = useMemo<ExtraSettingsSearch | undefined>(
    () =>
      teamSpace
        ? {
            search: (query) =>
              searchTeamSettings(teamDocs, query).map((doc) => ({
                id: doc.id,
                title: doc.label,
                meta: [teamSpace.name, doc.tabLabel].filter(Boolean).join(' · '),
              })),
            onSelect: (id) => {
              const doc = teamDocs.find((d) => d.id === id);
              if (doc) selectTeamTab(doc.tab, doc.anchor ? { anchor: doc.anchor, n: Date.now() } : null);
            },
          }
        : undefined,
    [selectTeamTab, teamDocs, teamSpace],
  );

  const handleSelectSearchResult = useCallback(
    ({ tab, sectionId }: { tab: SettingsTab; sectionId: string }) => {
      setSearchActivation((value) => value + 1);
      const next = new URLSearchParams(searchParams);
      for (const key of ['openPanel', 'ghost', 'imGroup', 'connect', 'wizard', 'intent', 'team']) {
        next.delete(key);
      }
      if (tab === 'general') next.delete('tab');
      else next.set('tab', tab);
      next.set('section', sectionId);
      setSearchParams(next, { replace: true });
    },
    [searchParams, setSearchParams],
  );

  // 设置是主窗口里的路由，Esc 与左上角返回按钮走同一出口，不关窗。
  const exitSettings = useCallback(() => navigate('/'), [navigate]);
  const settingsRootRef = useRef<HTMLDivElement | null>(null);

  // Esc 逐层返回：内层（搜索、弹窗、插件详情等）先消费，其余退出设置；帮助面板开着时归它。
  useSettingsEscape(settingsRootRef, !helpAssistantOpen, exitSettings);

  useEffect(() => {
    if (activeTab !== 'help') {
      setHelpAssistantOpen(false);
      return;
    }
    if (searchParams.get('openPanel') !== 'help') return;
    setHelpAssistantOpen(true);
    const next = new URLSearchParams(searchParams);
    next.delete('openPanel');
    setSearchParams(next, { replace: true });
  }, [activeTab, searchParams, setSearchParams]);

  const visibleTabIds = useMemo(
    () =>
      TAB_IDS.filter(
        (tabId) =>
          (canAccessBilling || tabId !== 'billing') &&
          (isAwbProductModeEnabled() || tabId !== 'usage') &&
          (tabId !== 'agent-island' || window.electronAPI?.platform === 'darwin') &&
          !productHiddenTabs.has(tabId),
      ),
    [canAccessBilling, productHiddenTabs],
  );

  const searchContext = useMemo<SettingsSearchContext>(() => ({
    region: CURRENT_CINDY_REGION,
    mode,
    membershipKind: user?.membershipKind ?? null,
    platform: window.electronAPI?.platform ?? '',
  }), [mode, user?.membershipKind]);
  // deep-link: ?section=<目录 id / 短别名 / 锚点 id> → 滚到当前 tab 内对应分区并短暂高亮。
  const requestedEntry = resolveSettingsSearchEntry(activeTab, searchParams.get('section'));
  const searchEntry =
    requestedEntry?.isVisible && !requestedEntry.isVisible(searchContext) ? null : requestedEntry;
  const searchNavigation = useMemo(
    () => ({ entry: searchEntry, activation: searchActivation }),
    [searchEntry, searchActivation],
  );
  useSettingsSectionTarget(
    searchEntry?.targetId ?? null,
    contentScrollRef,
    searchParams.toString() + ':' + searchActivation,
    searchEntry?.fallbackTargetId,
  );

  // The plugin catalog moved to the top-level /plugins route. Keep old links
  // working without leaving a second plugin management UI under Settings.
  if (shouldRedirectToPlugins) return <Navigate to="/plugins" replace />;

  const page = (
    <SettingsSearchNavigationContext.Provider value={searchNavigation}>
    <div
      ref={settingsRootRef}
      className="h-full w-full overflow-hidden bg-[var(--settings-bg)]"
      role="main"
      aria-label={t('settings.title')}
    >
      {/* Outer container — page itself does not scroll; columns own their scroll behavior.
          左侧保留原来的页头位置；右侧不再为页头预留 56px，贴着 46px 标题栏起排。 */}
      <div className="flex h-full min-h-0 w-full justify-start pb-5">
        {/* Inner sidebar mirrors the main sidebar width for a stable route transition. */}
        {/* 页头（返回、标题、搜索）固定在顶部，只有下面的菜单滚动。 */}
        <aside
          className="flex h-full min-h-0 shrink-0 flex-col gap-2 pl-6 pr-4 pt-7"
          style={{ width: menuWidth }}
          aria-label={t('settings.title')}
        >
          {/* Back navigation — gap 10, pb 18, aligned with menu items via px-3 */}
          <div className="flex shrink-0 items-center gap-2.5 px-3 pb-[18px]">
            <Tip text={t('settings.back')} side="bottom">
              <button
                type="button"
                onClick={exitSettings}
                aria-label={t('settings.back')}
                className="flex h-7 w-7 items-center justify-center rounded-full text-[var(--settings-back-icon)] transition-[color,background-color,transform] duration-150 hover:bg-titlebar-button-hover hover:text-[var(--settings-back-text)] active:scale-[0.98]"
              >
                <ArrowLeft size={20} />
              </button>
            </Tip>
            <h1 className="text-24 font-medium leading-[1.1] text-[var(--settings-back-text)]">
              {t('settings.title')}
            </h1>
          </div>

          {/* Tab list —— 全部是普通 cell(「IM 机器人」的分栏切换在其页面内部) */}
          <SettingsSearchBox
            visibleTabIds={visibleTabIds}
            searchContext={searchContext}
            onSelect={handleSelectSearchResult}
            extra={teamSearch}
          />
          {/* -mr-4 pr-4：滚动条仍贴左栏右缘，和原来整列滚动时的位置一致 */}
          <div className="-mr-4 flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto pr-4">
            <SettingsSidebarNav
              tabIds={visibleTabIds}
              activeTab={teamTab ? null : activeTab}
              onSelectTab={handleSelectTab}
              groupLabel={teamSpace ? t('settings.groups.app') : undefined}
            />
            {teamSpace && <TeamSettingsNav spaceId={teamSpace.id} active={teamTab} onSelect={(tab) => selectTeamTab(tab)} />}
          </div>
        </aside>

        {/* Content column — capped and centered in the remaining space.
            Most tabs scroll as a page; Session Import uses a fixed-height workspace
            so only its candidate list scrolls and the import action stays visible.
            right padding mirrors sidebar's 24px left inset.
            右侧贴 46px 标题栏起排，不跟随左侧页头高度下移。
            scrollbar-gutter:stable —— 所有分区都预留同一滚动条槽位；即使
            Session Import 自身不滚动，也要保持与普通滚动页相同的内容宽度。 */}
        <div
          ref={contentScrollRef}
          className={cn(
            'flex h-full min-h-0 min-w-0 flex-1 flex-col pl-4 pr-6 [scrollbar-gutter:stable]',
            activeTab === 'import' && !teamTab ? 'overflow-hidden' : 'overflow-y-auto',
          )}
        >
          {/* key={activeTab}:切分区时 wrapper 重挂跑 150ms 淡入(面板内容本就
              按 activeTab 条件卸载重挂,key 不额外丢状态;滚动容器在外层不重挂)。 */}
          <div
            key={teamTab ? `team:${teamTab}` : activeTab}
            className={cn(
              'mx-auto w-full min-w-0 max-w-[920px] px-1 pt-6 animate-fade-in',
              activeTab === 'import' && !teamTab ? 'h-full min-h-0' : 'pb-32',
            )}
          >
            {teamSpace && teamTab && <TeamSettingsPanel spaceId={teamSpace.id} tab={teamTab} jump={teamJump} />}

            {!teamTab && activeTab === 'general' && (
              <div
                role="tabpanel"
                id="settings-panel-general"
                aria-labelledby="settings-tab-general"
              >
                <div className="mb-5"><SettingsPageHeader title={t(TAB_LABEL_KEY.general)} /></div>
                {/* Section — User Info (pb 18) */}
                <section id="settings-search-target-general-user" className="pb-[18px]" aria-label={t('settings.sections.user')}>
                  <UserProfileCard />
                </section>

                {/* 「关于你」和时区跟人走、所有团队空间共用；取不到 Team 的个人资料时整节不显示 */}
                {isAwbProductModeEnabled() && (
                  <section id="settings-search-target-general-profile" className="py-[18px] empty:hidden">
                    <TeamProfileFields />
                  </section>
                )}

                {/* Section — Language (py 18) */}
                <section id="settings-search-target-general-language" className="py-[18px]" aria-label={t('settings.sections.language')}>
                  <LanguageSection />
                </section>

                {/* Section — Notifications (py 18) */}
                <section
                  id="settings-notifications"
                  className="py-[18px]"
                  aria-label={t('settings.sections.notifications')}
                >
                  <NotificationSection />
                </section>

                {/* Section — App Behavior(「应用行为」)
                    产品模式收掉「保持电脑唤醒」后 Linux 上整节为空,连容器一起摘掉不留空
                    padding(判据见 showsWindowBehaviorSection)。各行按平台隐藏的规则留在
                    WindowBehaviorSection 内部。 */}
                {showsWindowBehaviorSection() && (
                  <section
                    id="settings-window-behavior"
                    className="py-[18px]"
                    aria-label={t('settings.sections.windowBehavior')}
                  >
                    <WindowBehaviorSection />
                  </section>
                )}

                {isAwbProductModeEnabled() && (
                  <QuotaRetrySection mode="solo" />
                )}

                {/* Section — Composer send shortcut (应用级、本地输入偏好)。 */}
                <section
                  id="settings-composer"
                  className="py-[18px]"
                  aria-label={t('settings.sections.composer')}
                >
                  <ComposerSendShortcutSection />
                </section>
                {isAwbProductModeEnabled() && (
                  <section id="settings-solo-tasks" className="py-[18px]" aria-label={t('settings.soloTasks.title')}>
                    <SoloTaskPreferencesSection />
                  </section>
                )}

                {/* Section — Experimental (py 18)
                    内部按 EXPERIMENTAL_FEATURES 注册表渲染; admin-only 项对非 admin 用户
                    自动跳过。如果当前没有任何可见 feature, ExperimentalSection 自身返回 null,
                    section 容器仍占位 (空 padding) — 不显示空标题。 */}
                <section
                  id="settings-collaboration"
                  className="py-[18px]"
                  aria-label={t('settings.sections.collaboration')}
                >
                  <CollaborationSection />
                </section>

                {!isAwbProductModeEnabled() && (
                  <section
                    id="settings-agent-resource"
                    className="py-[18px]"
                    aria-label={t('settings.sections.agentResource')}
                  >
                    <AgentResourceSection />
                  </section>
                )}

                {!isAwbProductModeEnabled() && (
                  <section id="settings-search-target-general-git-safety" className="py-[18px]" aria-label={t('settings.sections.gitSafety')}>
                    <GitSafetySection />
                  </section>
                )}

                {!isAwbProductModeEnabled() && (
                  <section id="settings-search-target-general-experimental" className="py-[18px]" aria-label={t('settings.sections.experimental')}>
                    <ExperimentalSection />
                  </section>
                )}

                {/* Section — Logout (pt 18) */}
                <section className="pt-[18px]" aria-label={t('settings.sections.logout')}>
                  <LogoutSection />
                </section>
              </div>
            )}

            {!teamTab && activeTab === 'billing' && (
              <div
                role="tabpanel"
                id="settings-panel-billing"
                aria-labelledby="settings-tab-billing"
              >
                <section aria-label={t('settings.sections.billing')}>
                  <BillingSettingsSection
                    key={`billing:${dataOwnerId ?? 'none'}`}
                    accountId={dataOwnerId}
                  />
                </section>
              </div>
            )}

            {!teamTab && activeTab === 'usage' && (
              <div role="tabpanel" id="settings-panel-usage" aria-labelledby="settings-tab-usage">
                <section aria-label={t('settings.tabs.usage')}>
                  <UsageHistorySection />
                </section>
              </div>
            )}

            {!teamTab && activeTab === 'appearance' && (
              <div
                role="tabpanel"
                id="settings-panel-appearance"
                aria-labelledby="settings-tab-appearance"
              >
                <section className="pb-[18px]" aria-label={t('settings.sections.appearance')}>
                  <AppearanceSection />
                </section>
                {/* 流式输出淡入动效开关(默认开;reduced-motion 时无条件关);与外观各节同为 36px 节距 */}
                <section id="settings-search-target-appearance-stream-fade" className="pt-[18px] pb-[18px]" aria-label={t('settings.sections.streamFade')}>
                  <StreamFadeSection />
                </section>
              </div>
            )}

            {!teamTab && activeTab === 'personalization' && (
              <div
                role="tabpanel"
                id="settings-panel-personalization"
                aria-labelledby="settings-tab-personalization"
              >
                <section id="settings-search-target-personalization-user-prompt" className="pb-[18px]" aria-label={t('settings.sections.personalization')}>
                  <UserPromptSection />
                </section>
                <section id="settings-search-target-personalization-memory" className="pb-[18px]" aria-label={t('settings.sections.memory')}>
                  <MemorySection />
                </section>
                <section id="settings-search-target-personalization-subagents" className="pb-[18px]" aria-label={t('settings.sections.subagentModels')}>
                  <SubagentModelSection key={`subagent-models:${mode}:${dataOwnerId ?? 'none'}`} />
                </section>
                {!isAwbProductModeEnabled() && (
                  <section
                    id="settings-contacts"
                    className="pb-[18px]"
                    aria-label={t('settings.contacts.title')}
                  >
                    <ContactsSection key={`contacts:${dataOwnerId ?? 'none'}`} />
                  </section>
                )}
                <section id="settings-search-target-personalization-compaction" className="pb-[18px]" aria-label={t('settings.sections.compaction')}>
                  <CompactionSection key={`compaction:${mode}:${dataOwnerId ?? 'none'}`} />
                </section>
                {!isAwbProductModeEnabled() && (
                  <section id="settings-search-target-personalization-terminal-shell" className="pb-[18px]" aria-label={t('settings.sections.terminalShell')}>
                    <TerminalShellSection />
                  </section>
                )}
                {/* 消息流链接/HTML 文件左键的默认打开位置(内置侧边栏 / 系统浏览器) */}
                <section id="settings-search-target-personalization-link-open" className="pb-[18px]" aria-label={t('settings.sections.linkOpen')}>
                  <LinkOpenSection />
                </section>
                {/* "小技巧" section —— TipsSection 内部把多个功能性 cell
                    (SilentEncryptedRetryCell / ChatEmbeddingCell) 装在一个共享灰底 container,
                    形态跟 MemorySection 对齐 (单标题 + 多 cell + divider)。 */}
                <section id="settings-search-target-personalization-tips" className="pb-[18px]" aria-label={t('settings.sections.compatMode')}>
                  <TipsSection />
                </section>
              </div>
            )}

            {!teamTab && activeTab === 'agent-island' && (
              <div role="tabpanel" id="settings-panel-agent-island" aria-labelledby="settings-tab-agent-island">
                <AgentIslandSection />
              </div>
            )}

            {!teamTab && activeTab === 'voice-input' && (
              <div
                role="tabpanel"
                id="settings-panel-voice-input"
                aria-labelledby="settings-tab-voice-input"
              >
                <section aria-label={t('settings.sections.voiceInput')}>
                  <VoiceInputSection key={`voice-input:${mode}:${dataOwnerId ?? 'none'}`} />
                </section>
              </div>
            )}

            {!teamTab && activeTab === 'shortcuts' && (
              <div
                role="tabpanel"
                id="settings-panel-shortcuts"
                aria-labelledby="settings-tab-shortcuts"
              >
                {/* 应用级快捷键改绑; registry 见 shared/appShortcuts.ts。 */}
                <section aria-label={t('settings.sections.shortcuts')}>
                  <KeyboardShortcutsSection />
                </section>
              </div>
            )}

            {!teamTab && activeTab === 'providers' && (
              <div
                role="tabpanel"
                id="settings-panel-providers"
                aria-labelledby="settings-tab-providers"
              >
                <section className="pb-[18px]" aria-label={t('settings.sections.providers')}>
                  {isAwbProductModeEnabled() ? (
                    // AWB 产品模式：模型全部来自 Kwork Server，本机供应商配置无意义，
                    // providers 页替换为 Server 模型目录只读视图。
                    <AwbModelCatalogSection />
                  ) : (
                    <ProvidersSection />
                  )}
                </section>
              </div>
            )}

            {!teamTab && activeTab === 'remote-control' && (
              <div
                role="tabpanel"
                id="settings-panel-remote-control"
                aria-labelledby="settings-tab-remote-control"
              >
                <section aria-label={t('settings.sections.remoteControl')}>
                  <RemoteControlSection />
                </section>
              </div>
            )}

            {!teamTab && activeTab === 'builtin-tools' && (
              <div
                role="tabpanel"
                id="settings-panel-builtin-tools"
                aria-labelledby="settings-tab-builtin-tools"
              >
                <div className="mb-5"><SettingsPageHeader title={t(TAB_LABEL_KEY['builtin-tools'])} /></div>
                <section className="pb-[18px]" aria-label={t('settings.builtinTools.title')}>
                  <BuiltinToolsSection workingDir={workingDir ?? undefined} />
                </section>
                {/* 外部(自定义)MCP 与内置工具同页管理:内置在上、外部在下,组成「工具」页。 */}
                <section className="pb-[18px]" aria-label={t('settings.sections.mcpServers')}>
                  <McpServersSection />
                </section>
              </div>
            )}

            {!teamTab && activeTab === 'computer-use' && (
              <div
                role="tabpanel"
                id="settings-panel-computer-use"
                aria-labelledby="settings-tab-computer-use"
              >
                <section className="pb-[18px]" aria-label={t('settings.computerUse.title')}>
                  <ComputerUseSection workingDir={workingDir ?? undefined} />
                </section>
              </div>
            )}

            {!teamTab && activeTab === 'import' && (
              <div
                role="tabpanel"
                id="settings-panel-import"
                aria-labelledby="settings-tab-import"
                className="h-full min-h-0"
              >
                <section className="h-full min-h-0" aria-label={t('settings.sections.import')}>
                  <SessionImportSection />
                </section>
              </div>
            )}

            {!teamTab && activeTab === 'im-bot' && (
              <div role="tabpanel" id="settings-panel-im-bot" aria-labelledby="settings-tab-im-bot">
                {/* 官方/个人纵向同页展示；imGroup 只保留深链定位语义。 */}
                <section aria-label={t('settings.sections.imBot')}>
                  <ImBotSection targetGroup={imBotTargetGroup} />
                </section>
              </div>
            )}

            {!teamTab && activeTab === 'help' && (
              <div role="tabpanel" id="settings-panel-help" aria-labelledby="settings-tab-help">
                <section aria-label={t('settings.sections.help')}>
                  <HelpSection onAskHelp={() => setHelpAssistantOpen(true)} />
                </section>
              </div>
            )}

            {!teamTab && activeTab === 'about' && (
              <div role="tabpanel" id="settings-panel-about" aria-labelledby="settings-tab-about">
                <section aria-label={t('settings.sections.about')}>
                  <AboutSection />
                </section>
              </div>
            )}
          </div>
        </div>
      </div>
      <HelpAssistantPanel open={helpAssistantOpen} onClose={() => setHelpAssistantOpen(false)} />
    </div>
    </SettingsSearchNavigationContext.Provider>
  );
  // 团队空间那一块（导航和分区）要 Team 的查询缓存、团队字典和空间 id：设置页不在 Team 外壳里，这里挂上。
  // 按地址里的 space 挂（不等空间列表取回来），免得列表到了再整页重挂
  return spaceParam ? <TeamSettingsScope spaceId={spaceParam}>{page}</TeamSettingsScope> : page;
}
