// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ list: vi.fn(), getState: vi.fn(), setEnabled: vi.fn(), setProjectEnabled: vi.fn(), clearEnabled: vi.fn() }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: translate }),
}));
function translate(key: string, args?: { defaultValue?: string; name?: string }) {
  return args?.defaultValue ?? (args?.name ? `${key} ${args.name}` : key);
}
vi.mock('../../../../shared/awbProductMode', () => ({ isAwbProductModeEnabled: () => true }));
vi.mock('@/lib/recentWorkdirsStore', () => ({
  recentWorkdirsStore: { subscribe: () => () => {}, get: () => null, ensure: async () => [] },
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
const team = vi.hoisted(() => ({ me: null as { solo_team_tools?: boolean } | null }));
vi.mock('@/features/team/useTeamMe', () => ({ useTeamMe: () => team.me, saveTeamMe: vi.fn() }));

import { BuiltinToolsSection } from '../BuiltinToolsSection';
import { ComputerUseSection } from '../ComputerUseSection';

beforeEach(() => {
  vi.clearAllMocks();
  team.me = null;
  api.list.mockResolvedValue(['browser', 'docs', 'collab', 'host-exec', 'ssh'].map((id) => ({
    id, name: id, description: id, source: 'builtin', essential: false,
    effectiveEnabled: true, productDefaultEnabled: true,
  })));
  api.setEnabled.mockResolvedValue(undefined);
  api.clearEnabled.mockResolvedValue(undefined);
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { maker: { plugins: api } },
  });
});
afterEach(cleanup);

it.each([undefined, 'awb://demo', 'ssh://box/srv/app'])(
  '%s: AWB 工具页始终读写用户默认，不向本机写远端项目设置', async (workingDir) => {
    render(<BuiltinToolsSection workingDir={workingDir} />);
    await waitFor(() => expect(screen.getAllByRole('switch')).toHaveLength(5));
    expect(api.list).toHaveBeenCalledWith(undefined);
    expect(screen.queryByRole('button', { name: 'settings.builtinTools.scopePicker.ariaLabel' })).toBeNull();
    for (const id of ['browser', 'docs', 'collab', 'host-exec', 'ssh']) {
      fireEvent.click(screen.getByRole('switch', { name: `settings.builtinTools.toggleAria ${id}` }));
      await waitFor(() => expect(api.setEnabled).toHaveBeenCalledWith(id, false));
    }
    expect(api.setProjectEnabled).not.toHaveBeenCalled();
  },
);

it('本机命令的机器级自定义状态也能恢复默认', async () => {
  api.list.mockResolvedValue([{
    id: 'host-exec', name: 'host-exec', description: '', effectiveEnabled: false,
    globalOverride: { enabled: false }, productDefaultEnabled: true,
  }]);
  render(<BuiltinToolsSection />);
  fireEvent.click(await screen.findByRole('button', { name: 'settings.defaults.restore' }));
  await waitFor(() => expect(api.clearEnabled).toHaveBeenCalledWith('host-exec'));
});

it('AWB 工具页在内置工具列表末尾列出「团队空间」，开关读账号上的 solo_team_tools', async () => {
  team.me = { solo_team_tools: false };
  render(<BuiltinToolsSection />);
  const sw = await screen.findByRole('switch', { name: 'settings.builtinTools.toggleAria settings.soloTeamTools.name' });
  expect(sw.getAttribute('aria-checked')).toBe('false');
  expect(screen.getAllByRole('switch')).toHaveLength(6);
});

it('工具页五项开关保存后，重开工具页和浏览器页读到的是同一个值', async () => {
  const ids = ['browser', 'docs', 'collab', 'host-exec', 'ssh'];
  const store: Record<string, boolean> = Object.fromEntries(ids.map((id) => [id, true]));
  api.list.mockImplementation(async () =>
    ids.map((id) => ({ id, name: id, description: id, source: 'builtin', essential: false, effectiveEnabled: store[id], productDefaultEnabled: true })),
  );
  api.getState.mockImplementation(async (id: string) => ({ effectiveEnabled: store[id] }));
  api.setEnabled.mockImplementation(async (id: string, enabled: boolean) => {
    store[id] = enabled;
  });
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      platform: 'linux',
      openExternal: vi.fn(),
      maker: {
        plugins: api,
        browser: { status: vi.fn().mockResolvedValue({ detected: false, browserKind: null, executablePath: null }), openForLogin: vi.fn() },
        computer: { status: vi.fn().mockResolvedValue({ installed: false, executablePath: null, version: null, daemonRunning: false, installCommand: '', docsUrl: '' }), cancelPermissionGrant: vi.fn(), onPermissionGuideStatusChanged: vi.fn(() => () => undefined), onPermissionGuideCancelled: vi.fn(() => () => undefined), onUpdateProgress: vi.fn(() => () => undefined), checkUpdate: vi.fn() },
      },
      browserBackend: { getState: vi.fn().mockResolvedValue({ active: 'rsb-webview' }), getHealth: vi.fn().mockResolvedValue(null), setKind: vi.fn(), recover: vi.fn(), setUseRealProfile: vi.fn() },
    },
  });

  const browserSwitchChecked = async () => {
    const { container, unmount } = render(<ComputerUseSection />);
    const sw = await waitFor(() => {
      const el = container.querySelector('#automation-browser [role="switch"]');
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    const checked = sw.getAttribute('aria-checked');
    unmount();
    return checked;
  };
  const toolsChecked = async () => {
    const { unmount } = render(<BuiltinToolsSection />);
    await waitFor(() => expect(screen.getAllByRole('switch')).toHaveLength(5));
    const out = Object.fromEntries(
      ids.map((id) => [id, screen.getByRole('switch', { name: `settings.builtinTools.toggleAria ${id}` }).getAttribute('aria-checked')]),
    );
    unmount();
    return out;
  };

  for (const value of [false, true]) {
    const { unmount } = render(<BuiltinToolsSection />);
    await waitFor(() => expect(screen.getAllByRole('switch')).toHaveLength(5));
    for (const id of ids) {
      const sw = screen.getByRole('switch', { name: `settings.builtinTools.toggleAria ${id}` });
      if (sw.getAttribute('aria-checked') !== String(value)) fireEvent.click(sw);
      await waitFor(() => expect(api.setEnabled).toHaveBeenCalledWith(id, value));
    }
    unmount();
    expect(await toolsChecked()).toEqual(Object.fromEntries(ids.map((id) => [id, String(value)])));
    expect(await browserSwitchChecked()).toBe(String(value));
  }
});
