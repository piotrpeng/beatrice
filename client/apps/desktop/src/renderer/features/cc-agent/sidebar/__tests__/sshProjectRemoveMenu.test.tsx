// @vitest-environment jsdom
// 侧栏项目右键菜单：SSH 项目有「移除项目」入口（点了交给父层做移除），本机项目没有。
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { simulateMenuExitAnimation } from '@/components/ui/__tests__/menuExitAnimation';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh-CN' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));

import { ProjectNode } from '../sections/ProjectNode';
import type { ProjectNode as ProjectNodeData } from '../../lib/projectGrouping';

afterEach(cleanup);

const noop = () => {};
function props(project: ProjectNodeData, onDeleteProject = vi.fn()) {
  return {
    project,
    statusFilter: 'all',
    isCollapsed: true,
    parentSectionCollapsed: false,
    runningSessionIds: new Set<string>(),
    attachedSessionIds: new Set<string>(),
    notifications: new Set<string>(),
    scheduleSessionIndex: new Map(),
    disableSessionCollapse: false,
    onToggle: noop,
    isProjectPinned: false,
    onToggleProjectPin: noop,
    onRenameProject: vi.fn(async () => {}),
    onRemoveFromSidebar: vi.fn(),
    onDeleteProject,
    onSessionClick: noop,
    onAction: noop,
    onRename: noop,
    onTogglePin: noop,
    onScheduleAction: noop,
    onCreateInProject: noop,
    onOpenConversationSearch: noop,
    onOpenInExplorer: noop,
    onLinkCodexProject: noop,
    linkingCodexProject: false,
    onBrowseFiles: noop,
    onArchiveAll: noop,
  } as unknown as Parameters<typeof ProjectNode>[0];
}

const sshProject = { projectKey: 'ssh:box:/srv/app', displayName: 'app', workingDir: 'ssh://box/srv/app', scope: 'remote', sessions: [] } as unknown as ProjectNodeData;
const localProject = { projectKey: 'local:/work/app', displayName: 'app', workingDir: '/work/app', scope: 'local', sessions: [] } as unknown as ProjectNodeData;
const awbProject = { ...sshProject, projectKey: 'awb:app', workingDir: 'awb://app', remoteHostId: 'awb' };

function openMenuOn(name: string) {
  fireEvent.contextMenu(screen.getByText(name));
  return screen.queryByRole('menuitem', { name: 'ccAgent.sidebar.projectAction.removeSshProject' });
}

describe('sidebar project menu: remove an SSH project', () => {
  it('an SSH project offers 移除项目, and picking it hands the project to the parent', () => {
    const onDeleteProject = vi.fn();
    render(<MemoryRouter><ProjectNode {...props(sshProject, onDeleteProject)} /></MemoryRouter>);
    const item = openMenuOn('app');
    expect(item).not.toBeNull();
    fireEvent.click(item!);
    expect(onDeleteProject).toHaveBeenCalledWith(sshProject);
  });

  it('a local project does not offer the SSH removal entry', () => {
    render(<MemoryRouter><ProjectNode {...props(localProject)} /></MemoryRouter>);
    expect(openMenuOn('app')).toBeNull();
    // 对照：菜单确实打开了（本机项目的「从侧栏移除」在）
    expect(screen.getByRole('menuitem', { name: 'ccAgent.sidebar.projectAction.removeFromSidebar' })).toBeTruthy();
  });
});

it.each([sshProject, awbProject])('opens the rename input after the exit animation for $workingDir', async (project) => {
  const animate = simulateMenuExitAnimation();
  const projectProps = props(project);
  render(<MemoryRouter><ProjectNode {...projectProps} /></MemoryRouter>);
  openMenuOn('app');
  const menu = screen.getByRole('menu');
  animate(menu, 'start');
  const rename = screen.getByRole('menuitem', { name: 'ccAgent.sidebar.projectAction.rename' });
  fireEvent.click(rename);
  expect(menu.isConnected).toBe(true);
  expect(screen.queryByLabelText('ccAgent.sidebar.projectAlias.inputLabel')).toBeNull();
  fireEvent.pointerMove(rename, { pointerType: 'mouse' });
  animate(menu, 'end');
  const input = await screen.findByLabelText('ccAgent.sidebar.projectAlias.inputLabel');
  expect(document.activeElement).toBe(input);
  fireEvent.change(input, { target: { value: 'App v2' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(projectProps.onRenameProject).toHaveBeenCalledWith(project, 'App v2');
});
