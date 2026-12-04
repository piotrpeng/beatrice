// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

const projects = vi.hoisted(() => [
  { path: 'D:/code/local', name: 'local' },
  { path: 'awb://web', name: 'web', awbWorkspace: true },
]);

vi.mock('@/hooks/useProjectPickerOptions', () => ({ useProjectPickerOptions: () => projects }));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/hooks/useAgentCapabilities', () => ({
  useAgentCapabilities: () => ({ capabilities: null, loading: false, error: null }),
}));
vi.mock('@/hooks/useAwbRemoteCatalog', () => ({
  useAwbRemoteCatalog: () => ({ active: false, providers: [], capabilities: null, startModel: null, loading: false, error: null }),
}));
vi.mock('@/hooks/useProviders', () => ({ useProviders: () => ({ providers: [], loading: false }) }));
vi.mock('@/hooks/useDeviceProviders', () => ({ useDeviceProviders: () => ({ providers: [], loading: false, error: null }) }));
vi.mock('@/lib/sidebarWindow', () => ({ isSidebarWindow: () => false }));
vi.mock('@/components/new-chat/ModelSelector', () => ({ ModelSelector: () => null }));
vi.mock('@/components/new-chat/PermissionSelector', () => ({ PermissionSelector: () => null }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm: vi.fn() }) }));
vi.mock('@/state/modelVisibilityPrefs', () => ({ isModelEnabled: () => true, useModelVisibilityVersion: () => 0 }));
vi.mock('../workerModelAvailability', () => ({ selectWorkerModels: () => [] }));

import { CreateWorkerPopover } from '../CreateWorkerPopover';

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

describe('CreateWorkerPopover 的 Worker 项目目录选择器', () => {
  it('换项目目录时只列项目：没有「对话」、没有「对话或选择项目」标题、项目行没有删除按钮', () => {
    render(
      <MemoryRouter>
        <CreateWorkerPopover open title="创建新 Worker" workingDir="D:/code/local" onClose={vi.fn()} onCreate={vi.fn()} />
      </MemoryRouter>,
    );
    const dialog = screen.getByRole('dialog', { name: '创建新 Worker' });
    const section = within(dialog).getByText('orca.workerProjectDir').closest('div')!.parentElement!;
    fireEvent.click(within(section).getAllByRole('button')[0]);

    // 正向确认：选择器确实打开并列出了项目
    expect(screen.getByText('local')).toBeTruthy();
    expect(screen.getByText('web')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'newChat.folderPicker.dialogue' })).toBeNull();
    expect(screen.queryByText('newChat.folderPicker.dialogueOrSelectProject')).toBeNull();
    expect(screen.queryByRole('button', { name: 'newChat.folderPicker.removeFromList' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'ccAgent.sidebar.projectAction.deleteAwbProject' })).toBeNull();
  });
});
