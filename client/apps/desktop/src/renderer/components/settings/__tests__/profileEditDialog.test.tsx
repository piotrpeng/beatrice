// @vitest-environment jsdom
// 设置页「编辑名字和头像」弹窗的组件层口径：预填当前名字、保存时把去空白后的新名字交给主进程、
// 留空不改名、主进程说没存到服务端时提示一句。真正写服务端、卡片和侧栏随 AuthContext 刷新在主进程 / 真客户端里验。
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const toast = vi.hoisted(() => ({ warning: vi.fn(), error: vi.fn(), success: vi.fn() }));
vi.mock('@/lib/toast', () => ({ toast }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

import { ProfileEditDialog } from '../ProfileEditDialog';

const profileGetState = vi.fn();
const profileUpdate = vi.fn();

beforeEach(() => {
  profileGetState.mockReset().mockResolvedValue({ name: 'Alice', avatarUrl: null });
  profileUpdate.mockReset().mockResolvedValue({ synced: true });
  toast.warning.mockReset();
  toast.error.mockReset();
  vi.stubGlobal('electronAPI', { profileGetState, profileUpdate });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('设置页的编辑个人资料弹窗', () => {
  it('打开时预填当前名字，保存时把去掉首尾空白的新名字交给主进程', async () => {
    const onOpenChange = vi.fn();
    render(<ProfileEditDialog open onOpenChange={onOpenChange} />);
    const box = await screen.findByRole('textbox');
    await waitFor(() => expect((box as HTMLInputElement).value).toBe('Alice'));

    fireEvent.change(box, { target: { value: '  acc-name-1  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.userProfile.edit.save' }));

    await waitFor(() => expect(profileUpdate).toHaveBeenCalledTimes(1));
    expect(profileUpdate.mock.calls[0][0]).toMatchObject({ name: 'acc-name-1', avatar: { type: 'keep' } });
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it('名字留空等于不改名：提交 name 为 null', async () => {
    render(<ProfileEditDialog open onOpenChange={vi.fn()} />);
    const box = await screen.findByRole('textbox');
    await waitFor(() => expect((box as HTMLInputElement).value).toBe('Alice'));

    fireEvent.change(box, { target: { value: '   ' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.userProfile.edit.save' }));

    await waitFor(() => expect(profileUpdate).toHaveBeenCalledTimes(1));
    expect(profileUpdate.mock.calls[0][0].name).toBeNull();
  });

  it('主进程说没存到服务端（synced false）时提示「先存在本机」', async () => {
    profileUpdate.mockResolvedValue({ synced: false });
    render(<ProfileEditDialog open onOpenChange={vi.fn()} />);
    const box = await screen.findByRole('textbox');
    await waitFor(() => expect((box as HTMLInputElement).value).toBe('Alice'));

    fireEvent.click(screen.getByRole('button', { name: 'settings.userProfile.edit.save' }));

    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith('settings.userProfile.edit.savedLocally'));
  });
});
