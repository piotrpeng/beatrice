/**
 * projectsSidebarSection — 主列表(全部任务)段头控件不变量。
 *
 * 侧边栏重设计 D/E 期后本段是混排主列表:段头仍有两类折叠控件——
 * - 标题侧单箭头:收起/展开整段列表;
 * - 右侧折叠按钮(E 期):单层 = 收起所有分组 ↔ 展开;设备+项目双层 =
 *   循环 收项目层 → 收设备层 → 全部展开(foldState 状态机)。
 */
// Modified by the Kwork project.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const projectsSectionSource = readFileSync(
  resolve(__dirname, '..', 'features', 'cc-agent', 'sidebar', 'sections', 'ProjectsSection.tsx'),
  'utf8',
);

describe('Projects sidebar section', () => {
  it('keeps separate icons and handlers for section collapse vs group fold', () => {
    expect(projectsSectionSource).toContain('ChevronDown');
    expect(projectsSectionSource).toContain('ChevronRight');
    expect(projectsSectionSource).toContain('ChevronsDownUp');
    expect(projectsSectionSource).toContain('ChevronsUpDown');
    expect(projectsSectionSource).toContain(
      'const [isSectionCollapsed, setIsSectionCollapsed] = useState(false)',
    );
    expect(projectsSectionSource).toContain(
      'const SectionToggleIcon = isSectionCollapsed ? ChevronRight : ChevronDown',
    );
    // E 期折叠状态机 + 图标随「下一步动作」切换。AWB 不装载 device-link,
    // 上游的 'collapse-devices' 这一态没有对应的设备分组,必须保持缺席。
    expect(projectsSectionSource).toContain("'collapse-groups' | 'expand-all'");
    expect(projectsSectionSource).not.toContain('collapse-devices');
    expect(projectsSectionSource).toContain(
      "const FoldIcon = foldState === 'expand-all' ? ChevronsUpDown : ChevronsDownUp",
    );
  });

  it('makes the title and adjacent hover arrow collapse the section and keeps add-project at the far right', () => {
    const titleIndex = projectsSectionSource.indexOf("t('ccAgent.sidebar.allSessions')");
    const titleButtonIndex = projectsSectionSource.lastIndexOf('<button', titleIndex);
    const titleExpandedIndex = projectsSectionSource.indexOf(
      'aria-expanded={!isSectionCollapsed}',
      titleButtonIndex,
    );
    const hoverToggleIndex = projectsSectionSource.indexOf('<Tip text={sectionToggleLabel}');
    const hoverToggleExpandedIndex = projectsSectionSource.indexOf(
      'aria-expanded={!isSectionCollapsed}',
      hoverToggleIndex,
    );
    const sectionToggleIndex = projectsSectionSource.indexOf('aria-expanded={!isSectionCollapsed}');
    const foldIndex = projectsSectionSource.indexOf('onClick={handleFoldAll}');
    const filterIndex = projectsSectionSource.indexOf('<SidebarFilterPopover');

    expect(titleIndex).toBeGreaterThanOrEqual(0);
    expect(titleButtonIndex).toBeGreaterThanOrEqual(0);
    expect(titleExpandedIndex).toBeLessThan(titleIndex);
    expect(sectionToggleIndex).toBe(titleExpandedIndex);
    expect(hoverToggleIndex).toBeGreaterThan(titleIndex);
    expect(hoverToggleExpandedIndex).toBeGreaterThan(hoverToggleIndex);
    expect(foldIndex).toBeGreaterThan(hoverToggleExpandedIndex);
    expect(filterIndex).toBeGreaterThan(foldIndex);
    expect(projectsSectionSource.indexOf('onClick={onCreateProject}')).toBeGreaterThan(filterIndex);
  });

  it('hides the group fold control when the section is collapsed', () => {
    expect(projectsSectionSource).toMatch(
      /\{!isSectionCollapsed && foldState !== null && \(\s*<div className=\{HEADER_HOVER_ACTION_CLASS\}>\s*<Tip text=\{foldLabel\}/,
    );
  });

  // 段头「添加项目」= 本机目录上传 + SSH 远程项目两个入口(与新任务页工作目录
  // 选择器同源);AWB 产品模式下这是把项目加进侧栏的唯一入口。
  it('exposes an add-project menu with local upload and SSH entries', () => {
    expect(projectsSectionSource).toContain('onCreateProject?: () => void');
    expect(projectsSectionSource).toContain('onAddRemoteProject?: () => void');
    expect(projectsSectionSource).toContain("t('ccAgent.sidebar.newProject')");
    expect(projectsSectionSource).toContain('<Plus size={14} strokeWidth={2} />');
    expect(projectsSectionSource).toContain('onClick={onCreateProject}');
    expect(projectsSectionSource).toContain('onClick={onAddRemoteProject}');
    // 三个回调都没传时整个 ＋ 不渲染(非产品模式 / 未接线的调用方)。
    expect(projectsSectionSource).toContain('{(onCreateEmptyProject || onCreateProject || onAddRemoteProject) && (');
  });

  it('only shows project header actions while hovering or focusing the Projects header row', () => {
    expect(projectsSectionSource).toContain('group/sidebar-header flex h-6');
    expect(projectsSectionSource).toContain(
      'pointer-events-none opacity-0 transition-opacity duration-150',
    );
    expect(projectsSectionSource).toContain(
      'group-hover/sidebar-header:pointer-events-auto group-hover/sidebar-header:opacity-100',
    );
    expect(projectsSectionSource).toContain(
      'has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100',
    );
    expect(projectsSectionSource).not.toContain(
      'group-focus-within/sidebar-header:pointer-events-auto',
    );
    expect(projectsSectionSource).toContain('className={HEADER_HOVER_ACTION_CLASS}');
    // 查看「已归档」时显示设置按钮常驻(按钮上带提醒点),其余档位仍跟随段头 hover。
    expect(projectsSectionSource).toContain(
      "<div className={filter.status === 'archived' ? undefined : HEADER_HOVER_ACTION_CLASS}>",
    );
  });

  it('hides the project tree only through the section collapsed state', () => {
    expect(projectsSectionSource).toContain('{!isSectionCollapsed && foldState !== null && (');
    expect(projectsSectionSource).toContain('isCollapsed={collapsed.has(project.projectKey)}');
  });

  // 优先级排序「看的时候钉住档位、离开后再落到已看过最前」：本仓无设备分组层，
  // 上游同名用例里校验设备分组源码文本的断言不适用，只保留钉住机制这三条。
  it('holds the viewed task priority rank while it is being read', () => {
    expect(projectsSectionSource).toContain('useViewedPriorityHold(');
    expect(projectsSectionSource).toContain('holdViewedPriorityRank(');
    expect(projectsSectionSource).toContain('viewedSessionId ?? activeSessionId');

  });

  it('renders pre-grouped automation entries as one flat-list row', () => {
    expect(projectsSectionSource).toContain(
      "entry.kind === 'session' || entry.kind === 'automation-group'",
    );
    expect(projectsSectionSource).toContain('<SessionEntryRows');
    expect(projectsSectionSource).toContain('entries={[entry]}');
    expect(projectsSectionSource).not.toContain('sessions={[entry.session]}');
  });

  it('includes automation groups in the header batch fold state machine', () => {
    // 本仓组层判定基于 visibleMixedEntries(无设备分段,折叠后的可见列表就是全部)。
    expect(projectsSectionSource).toContain(
      "const hasGroupLayer = visibleMixedEntries.some((entry) => entry.kind !== 'session')",
    );
    expect(projectsSectionSource).toContain('useAutomationGroupsCollapsed(');
    expect(projectsSectionSource).toContain('setAllAutomationGroupsCollapsed(true)');
    expect(projectsSectionSource).toContain('setAllAutomationGroupsCollapsed(false)');
    expect(projectsSectionSource).toContain('allAutomationGroupsCollapsed');
    expect(projectsSectionSource).toContain(
      'automationGroupCollapsed={isAutomationGroupCollapsed}',
    );
    expect(projectsSectionSource).toContain(
      'onAutomationGroupCollapsedChange={setAutomationGroupCollapsed}',
    );
  });
});
