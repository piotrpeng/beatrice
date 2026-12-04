// @vitest-environment jsdom
// Modified by the Kwork project.

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { navigate, params } = vi.hoisted(() => ({
  navigate: vi.fn(),
  params: { value: {} as Record<string, string> },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('react-router-dom', () => ({
  useLocation: () => ({ pathname: '/', search: '' }),
  useParams: () => params.value,
  useNavigate: () => navigate,
}));

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({
    user: { name: 'Cindy user', avatar: null },
    mode: 'cloud',
    isCanary: false,
  }),
}));

vi.mock('@/hooks/useUpdateStatus', () => ({
  useUpdateStatus: () => ({ status: 'idle' }),
}));

vi.mock('@/hooks/useUpdateBannerDismiss', () => ({
  useUpdateBannerDismiss: () => ({ dismissed: false, restore: vi.fn() }),
}));

vi.mock('@/components/sidebar/MobileDownloadDialog', () => ({
  MobileDownloadDialog: ({
    open,
    remoteAvailable,
    onOpenRemoteSettings,
    onOpenDevices,
  }: {
    open: boolean;
    remoteAvailable: boolean;
    onOpenRemoteSettings: () => void;
    onOpenDevices: () => void;
  }) =>
    open ? (
      <div role="dialog">
        <span>{remoteAvailable ? 'remote available' : 'remote unavailable'}</span>
        <button type="button" onClick={onOpenRemoteSettings}>
          open remote settings
        </button>
        <button type="button" onClick={onOpenDevices}>
          open linked devices
        </button>
      </div>
    ) : null,
}));

// 下载手机版入口只在非 AWB 产品模式出现(产品模式默认开启,AWB 下整组隐藏)。
// 下面的用例覆盖的是原版 Cindy 入口,显式关掉产品模式;AWB 隐藏另有单独用例。
process.env.AWB_PRODUCT_MODE = '0';

import { UserInfoSection } from '@/components/sidebar/UserInfoSection';

beforeEach(() => {
  navigate.mockClear();
  params.value = {};
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      appDisplayVersion: '1.0.0',
      appDisplayVersionDetail: '1.0.0-test',
    },
  });
});

afterEach(cleanup);

describe('UserInfoSection mobile download entry', () => {
  it('AWB 产品模式下整组隐藏:没有下载按钮', () => {
    process.env.AWB_PRODUCT_MODE = '1';
    try {
      render(<UserInfoSection isCollapsed={false} />);
      expect(screen.queryByRole('button', { name: 'sidebar.user.downloadMobile' })).toBeNull();
    } finally {
      process.env.AWB_PRODUCT_MODE = '0';
    }
  });

  it.each([
    ['expanded', false],
    ['collapsed', true],
  ])('opens the dialog from the %s sidebar', (_label, isCollapsed) => {
    render(<UserInfoSection isCollapsed={isCollapsed} />);

    fireEvent.click(
      screen.getByRole('button', {
        name: 'sidebar.user.downloadMobile',
      }),
    );

    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getByText('remote available')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'open remote settings' }));
    expect(navigate).toHaveBeenCalledWith('/settings?tab=remote-control');
  });

  it('opens the expanded device list from the dialog', () => {
    render(<UserInfoSection isCollapsed={false} />);

    fireEvent.click(
      screen.getByRole('button', {
        name: 'sidebar.user.downloadMobile',
      }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'open linked devices' }));

    expect(navigate).toHaveBeenCalledWith('/settings?tab=remote-control&section=devices');
  });
});

describe('UserInfoSection settings gear', () => {
  it('卡片上的齿轮打开设置；在团队空间里打开这个空间的设置', () => {
    render(<UserInfoSection isCollapsed={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'sidebar.user.openSettings' }));
    expect(navigate).toHaveBeenLastCalledWith('/settings');
    cleanup();
    params.value = { spaceId: 's1' };
    render(<UserInfoSection isCollapsed={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'sidebar.user.openSettings' }));
    expect(navigate).toHaveBeenLastCalledWith('/settings?space=s1&team=general');
    // 点整张卡也是同一个去处
    navigate.mockClear();
    fireEvent.click(screen.getByRole('link', { name: 'sidebar.user.settingsLink' }));
    expect(navigate).toHaveBeenCalledWith('/settings?space=s1&team=general');
  });
});
