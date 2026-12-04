/**
 * AWB 产品：Claude 插件远程详情页的渲染与操作回归。
 * @vitest-environment jsdom
 */

import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AwbClaudePluginDetailView,
  type AwbDetailPlugin,
  type AwbDetailPluginCommand,
} from '../AwbClaudePluginDetailView';

const plugin: AwbDetailPlugin = {
  name: 'demo-plugin',
  description: 'Demo CC plugin',
  path: '/home/op/.claude/plugins/demo-plugin',
  manifest: '/home/op/.claude/plugins/demo-plugin/.claude-plugin/plugin.json',
  manifestSummary: { tools: ['search', 'browse'], hooks: ['PreToolUse'] },
  enabled: true,
  install: 'directory',
  pluginId: 'demo-plugin',
  version: '1.2.3',
};

const commands: AwbDetailPluginCommand[] = [
  {
    name: 'plugin-cmd',
    description: 'Plugin command',
    kind: 'command',
    plugin: 'demo-plugin',
    runtimeCommandName: 'plugin-cmd',
  },
  {
    name: 'plugin-skill',
    description: 'From plugin',
    kind: 'skill',
    plugin: 'demo-plugin',
    runtimeCommandName: 'plugin-skill',
  },
];

const renderDetail = ({
  p = plugin,
  cmds = commands,
  onToggle = vi.fn(),
  onUninstall = vi.fn(),
  busy = false,
}: {
  p?: AwbDetailPlugin;
  cmds?: AwbDetailPluginCommand[];
  onToggle?: (name: string, enabled: boolean) => Promise<void>;
  onUninstall?: (name: string) => Promise<void>;
  busy?: boolean;
} = {}) =>
  render(
    <AwbClaudePluginDetailView
      plugin={p}
      commands={cmds}
      busy={busy}
      onBack={vi.fn()}
      onToggleEnabled={onToggle}
      onUninstall={onUninstall}
    />,
  );

describe('AwbClaudePluginDetailView', () => {
  beforeEach(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
      configurable: true,
    });
  });

  it('shows name, version, source and full description', () => {
    renderDetail();
    expect(screen.getByRole('heading', { name: 'demo-plugin' })).toBeTruthy();
    expect(screen.getAllByText('v1.2.3').length).toBeGreaterThan(0);
    expect(screen.getAllByText('awbPlugin.sourceRemotePersonal').length).toBeGreaterThan(0);
    expect(screen.getAllByText('awbPlugin.installDirectory').length).toBeGreaterThan(0);
    expect(screen.getByText('Demo CC plugin')).toBeTruthy();
  });

  it('lists exported commands with slash prefix and kind chips', () => {
    renderDetail();
    expect(screen.getByText('/plugin-cmd')).toBeTruthy();
    expect(screen.getByText('plugin-skill')).toBeTruthy();
    expect(screen.getByText('awbPlugin.kindCommand')).toBeTruthy();
    expect(screen.getByText('Skill')).toBeTruthy();
  });

  it('shows manifest declared tools and hooks in the surface section', () => {
    renderDetail();
    expect(screen.getByText('search')).toBeTruthy();
    expect(screen.getByText('browse')).toBeTruthy();
    expect(screen.getByText('PreToolUse')).toBeTruthy();
    expect(screen.getByText(/tools \(2\)/)).toBeTruthy();
    expect(screen.getByText(/hooks \(1\)/)).toBeTruthy();
  });

  it('toggles enable state with the next value', () => {
    const onToggle = vi.fn();
    renderDetail({ onToggle });
    fireEvent.click(screen.getByRole('button', { name: 'awbPlugin.disableAria' }));
    expect(onToggle).toHaveBeenCalledWith('demo-plugin', false, undefined);
  });

  it('calls onUninstall from the hero action', () => {
    const onUninstall = vi.fn();
    renderDetail({ onUninstall });
    fireEvent.click(screen.getByRole('button', { name: 'awbPlugin.uninstall' }));
    expect(onUninstall).toHaveBeenCalledWith('demo-plugin', undefined);
  });

  it('copies the install path', () => {
    renderDetail();
    fireEvent.click(screen.getByRole('button', { name: 'awbPlugin.copyPath' }));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
      '/home/op/.claude/plugins/demo-plugin',
    );
  });

  it('shows a hint when the plugin exports no commands', () => {
    renderDetail({ cmds: [] });
    expect(screen.getByText('awbPlugin.noCommandsEnabled')).toBeTruthy();
  });

  it('shows a disabled-state hint for commands when the plugin is off', () => {
    renderDetail({ p: { ...plugin, enabled: false }, cmds: [] });
    expect(screen.getByText('awbPlugin.noCommandsDisabled')).toBeTruthy();
  });
});
