/**
 * SidebarTopNav —— 侧栏顶部常驻动作/导航列表(取代原 HorizontalTabbar)。
 * ---------------------------------------------------------------------------
 * 一列连续的同款列表行:新建 / 搜索 / 自动任务 / Plugins / 远程机器。前两行和行距
 * 与 Team 侧栏的「新建任务 / 搜索 / 收件箱…」逐行对上,切模式时导航不跳。
 *   - 新建 / 自动任务:项目(cc-agent)视图的动作 —— 在任意视图点击都跳回项目视图并执行。
 *     新建行尾标着 C:不在输入框里时按 C 新建,与 Team 的「新建任务」同一个键。
 *   - Plugins:主视图切换(navigateToView),命中当前视图时高亮。
 *   - 搜索(SidebarInlineSearch):静息态与其余行同款「🔍 搜索」;hover / 聚焦
 *     就地展开成搜索框,结果由下方功能槽(CCAgentSidebarUpper)替换列表绘制。搜索状态经
 *     ConversationSearchProvider 的 context 共享(行在此、结果在功能槽,两者是兄弟子树)。
 *     有查询时自动任务 / Plugins 两行先收起,结果紧跟在搜索框下面。
 *   - 远程机器(MachineSwitcherMenu):末行,同款行样式的文字下拉,过滤下方会话列表
 *     的机器范围;无任何相关远程机器时组件自身 return null,不占行。
 * 去掉了原来的「项目(Bot)」标签 —— 项目即默认主视图,无单独入口。
 * rail 态的搜索仍是 CollapsedView 里独立的 ConversationSearchBox 图标弹窗(不走本行 / context)。
 *
 * 与 Shell"不感知路由"的原则:本组件是原 HorizontalTabbar 的同位替代,封装了
 * 自身的路由 / cc-agent 数据,Shell 仍只负责把它渲染在顶行(见 Sidebar.tsx)。
 *
 * rail(收窄)态不渲染本组件(同 HorizontalTabbar,仅 !isRail 时显示)。
 */
// Modified by the Kwork project.

import { useCallback } from 'react';
import { CirclePlus, Plug, Timer } from 'lucide-react';
import { useNavigate, useMatch } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { useBareKeyShortcut } from '@/hooks/useBareKeyShortcut';
import { SessionOrdinalBadgeKbd } from '@/features/cc-agent/sidebar/sessionOrdinalBadges';
import { AttentionDot } from '@/components/sidebar/AttentionDot';
import { useAnyGhostUnread } from '@/kwork-brain/ghostUnreadStore';
import { useActiveMainView } from '@/hooks/useActiveMainView';
import { MachineSwitcherMenu } from '@/features/cc-agent/sidebar/MachineSwitcherMenu';
import { SidebarInlineSearch } from '@/features/cc-agent/sidebar/SidebarInlineSearch';
import { useConversationSearchContext } from '@/features/cc-agent/sidebar/conversationSearchContext';

/** 列表行通用样式 —— 各行同款 pill 行。 */
const ROW_CLASS =
  'flex h-8 w-full items-center gap-2.5 rounded-full px-3 text-sm font-normal text-[var(--sidebar-nav-text)] transition-colors hover:bg-sidebar-item-hover';
/** 命中当前视图（自动任务 / Plugin 与 Skill 管理 / issue）时的高亮 —— 与下方会话列表
 *  选中行同款反相胶囊(sidebar-item-active 族;2026-07-21 用户裁决,替代原 chat-input-chip
 *  灰 chip,顶部导航选中态与对话选中样式统一)。hover:bg-sidebar-item-active 抵消
 *  ROW_CLASS 的半透明 hover(cn/twMerge last-wins),避免选中胶囊 hover 时闪回半透明。 */
const ROW_ACTIVE_CLASS =
  'bg-sidebar-item-active font-medium text-sidebar-item-active-foreground shadow-[inset_0_0_0_1px_var(--sidebar-item-active-border)] hover:bg-sidebar-item-active';

/**
 * 渲染范围。任务列表页把「新建」以外的行搬进列表滚动区(向上滚时一起滚走,
 * 对齐 Codex;2026-08-12 用户裁决),因此本组件要能分两段渲染:
 *   - 'all'(默认):全部行都渲染。非 cc-agent 视图(插件页 / Skill 页等)沿用,
 *     那些页的侧栏没有长列表,不存在滚动需求。
 *   - 'pinned':只渲染「新建」——Shell 顶部固定段。
 *   - 'scrollable':渲染其余行(搜索 / 自动任务 / 插件),由 cc-agent
 *     的侧栏滚动容器在列表最上方绘制。
 */
export type SidebarTopNavSection = 'all' | 'pinned' | 'scrollable';

export function SidebarTopNav({
  section = 'all',
}: {
  section?: SidebarTopNavSection;
} = {}): React.ReactElement {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { activeKey, navigateToView } = useActiveMainView();
  const onScheduleMatch = useMatch('/cc-agent/scheduled');
  const { search, allKnownProjects, openSignal } = useConversationSearchContext();
  // 任一插件有未读 → 入口行尾一颗**静态**绿点(聚合入口按 AttentionDot 规范不呼吸,
  // 呼吸留给单条卡片;见 AttentionDot 头部的形态规范)。
  const hasGhostUnread = useAnyGhostUnread();

  // 由草稿页按现有草稿、默认项目和最近选择的顺序解析通用新建目标。
  const handleNew = useCallback(() => {
    navigate('/cc-agent/new', { state: { workspacePrompt: 'generic' } });
  }, [navigate]);
  // 分两段渲染时只由带「新建」行的那段挂 C 键,避免一次按键新建两回。
  useBareKeyShortcut('c', section === 'scrollable' ? null : handleNew);

  // 搜索结果 overlay 只在 cc-agent 视图(CCAgentSidebarUpper)绘制;本行却在所有非 rail 视图都渲染。
  // 用户在 plugins / 设置等视图输入搜索时,先切回 cc-agent 视图,结果才有处显示(同视图为 no-op)。
  const ensureConversationView = useCallback(() => navigateToView('cc-agent'), [navigateToView]);

  const showPinned = section !== 'scrollable';
  const showScrollable = section !== 'pinned';
  const searching = search.query.trim().length > 0;
  const pinSearch = section === 'scrollable' && searching;
  const showRest = showScrollable && !searching;
  const automationsRow = showRest ? (
    <button
      onClick={() => navigate('/cc-agent/scheduled')}
      className={cn(ROW_CLASS, onScheduleMatch && ROW_ACTIVE_CLASS)}
      aria-label={t('ccAgent.layout.automations')}
      aria-current={onScheduleMatch ? 'page' : undefined}
    >
      <Timer
        size={15}
        strokeWidth={1.8}
        className={cn(
          'shrink-0',
          // 选中反相胶囊上图标跟随 active 前景(图标自带显式色,行级 text 覆盖不到它)。
          onScheduleMatch
            ? 'text-sidebar-item-active-foreground'
            : 'text-[var(--sidebar-nav-text)]',
        )}
      />
      <span className="leading-none">{t('ccAgent.layout.automations')}</span>
    </button>
  ) : null;
  const pluginsRow = showRest ? (
    <button
      onClick={() => navigateToView('plugins')}
      className={cn(ROW_CLASS, activeKey === 'plugins' && ROW_ACTIVE_CLASS)}
      aria-label={t('sidebar.tabs.plugins')}
      aria-current={activeKey === 'plugins' ? 'page' : undefined}
    >
      <Plug
        size={15}
        strokeWidth={1.8}
        className={cn(
          'shrink-0',
          // 同上:选中反相胶囊上图标跟随 active 前景。
          activeKey === 'plugins'
            ? 'text-sidebar-item-active-foreground'
            : 'text-[var(--sidebar-nav-text)]',
        )}
      />
      <span className="leading-none">{t('sidebar.tabs.plugins')}</span>
      {hasGhostUnread && <AttentionDot size={6} className="ml-auto mr-0.5" />}
    </button>
  ) : null;
  const searchRow = showScrollable ? (
    <SidebarInlineSearch
      search={search}
      allKnownProjects={allKnownProjects}
      openSignal={openSignal}
      onSearchActive={ensureConversationView}
    />
  ) : null;

  // 滚动段把搜索行拆成滚动容器的直接子项:sticky 才能钉在结果列表上,
  // 不被短导航父盒的底边提前带走。输入框仍是同一份实例。
  if (section === 'scrollable') {
    // 搜索行紧贴固定段的「新建」(间距 = pinned 段的 pb-0.5),自动任务 / 插件紧随其后。
    // 滚动容器右侧常驻 12px 滚动条槽(scrollbar-gutter: stable),它就充当右内边距,这里不再加 pr,
    // 行宽和行尾快捷键才与固定段的「新建」对齐。有查询时只剩搜索行,整块钉在顶部。
    return (
      <div
        className={cn(
          'flex flex-col gap-0.5 pl-3 pb-2.5',
          pinSearch && 'sticky top-0 z-30 bg-[var(--cmd-palette-bg)]',
        )}
      >
        {searchRow}
        {automationsRow}
        {pluginsRow}
      </div>
    );
  }

  return (
    // pt-1(原 2.5):顶行 chrome 收窄到 46px 后,列表整体上提贴近顶行(对齐 Codex)。
    // 分段渲染时(section≠'all')两段各自成块,由调用方分别放进固定区 / 滚动区;
    // padding 保持同一套,两段拼起来的视觉与整块渲染一致。pinned 段不带 pb,
    // 让滚动段紧随其后(行距仍由滚动段容器的 gap 承担)。
    <div
      className={cn(
        'flex flex-col pt-1 pr-3 pl-3',
        section === 'pinned' ? 'pb-0.5' : 'pb-2.5',
      )}
    >
      <div className="flex flex-col gap-0.5">
        {showPinned && (
          /* 新建 —— 图标 15/1.8 + meta 灰:与项目行的文件夹图标同规格同色
            (2026-07 用户定稿,对齐 Codex;文字仍用 foreground)。 */
          <button onClick={handleNew} className={ROW_CLASS} aria-label={t('ccAgent.layout.new')} aria-keyshortcuts="C">
            <CirclePlus
              size={15}
              strokeWidth={1.8}
              className="shrink-0 text-[var(--sidebar-nav-text)]"
            />
            <span className="min-w-0 flex-1 truncate text-left leading-none">{t('ccAgent.layout.new')}</span>
            <SessionOrdinalBadgeKbd label="C" />
          </button>
        )}
        {searchRow}
      </div>
      {showScrollable && (
        <div className="flex flex-col gap-0.5 pt-0.5">
          {automationsRow}
          {pluginsRow}
          <MachineSwitcherMenu />
        </div>
      )}
    </div>
  );
}
