// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/components/awb/AwbDeleteProjectDialog', () => ({
  AwbDeleteProjectDialog: () => null,
}));
vi.mock('@/hooks/useKnownAwbProjects', () => ({ refreshKnownAwbProjects: vi.fn() }));
vi.mock('@/lib/recentWorkdirsStore', () => ({ recentWorkdirsStore: { remove: vi.fn() } }));
vi.mock('@/lib/awbProjectDelete', () => ({
  awbWorkspaceNameFromWorkingDir: (path: string) => path.replace(/^awb:\/\//, ''),
  deleteAwbProject: vi.fn(),
  isAwbWorkspaceDeletable: () => true,
}));

import { FolderPickerPopover, type FolderPickerOption } from '../FolderPickerPopover';

beforeAll(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(cleanup);

const renderPicker = (projectOptions: FolderPickerOption[]) =>
  render(
    <MemoryRouter>
      <FolderPickerPopover
        open
        onOpenChange={vi.fn()}
        onSelect={vi.fn()}
        projectOptions={projectOptions}
        onRemoveRemoteProject={vi.fn()}
      >
        <button type="button">trigger</button>
      </FolderPickerPopover>
    </MemoryRouter>,
  );

describe('FolderPickerPopover remove button', () => {
  it('does not offer removal on SSH project rows even when remote removal is wired', () => {
    renderPicker([
      { path: 'ssh://web-1/srv/app', name: 'app', sshProject: true },
      { path: 'D:/code/local', name: 'local' },
    ]);

    expect(screen.getByText('app')).toBeTruthy();
    // 只剩本机行的「从列表移除」,SSH 行没有。
    expect(screen.getAllByRole('button', { name: 'newChat.folderPicker.removeFromList' })).toHaveLength(1);
  });

  it('keeps delete on AWB workspace rows', () => {
    renderPicker([{ path: 'awb://web', name: 'web', awbWorkspace: true }]);

    expect(
      screen.getByRole('button', { name: 'ccAgent.sidebar.projectAction.deleteAwbProject' }),
    ).toBeTruthy();
  });
});
