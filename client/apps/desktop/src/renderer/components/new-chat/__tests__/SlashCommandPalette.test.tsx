// @vitest-environment jsdom
// Modified by the Kwork project.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import zhCNCommon from '@/i18n/locales/zh-CN/common.json';
import type { UnifiedCommand } from '@/lib/slashCommands';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { SlashCommandPalette } from '../SlashCommandPalette';

beforeAll(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    configurable: true,
    value: vi.fn(),
  });
});

afterEach(cleanup);

const discoveredProjectSkill: UnifiedCommand = {
  kind: 'agent-skill',
  name: 'demo',
  source: 'skill',
  scope: 'repo',
  runtimeStatus: 'discovered',
};

describe('SlashCommandPalette project Skill rows', () => {
  it('keeps a discovered Skill disabled and non-actionable', () => {
    const onSelect = vi.fn();

    render(
      <SlashCommandPalette
        query=""
        commands={[discoveredProjectSkill]}
        focusedIndex={0}
        onFocusedIndexChange={vi.fn()}
        onSelect={onSelect}
        onClose={vi.fn()}
      />,
    );

    const row = screen.getByRole('button', {
      name: 'demo: commandPalette.projectSkillNotLoaded',
    });
    expect(row.getAttribute('aria-disabled')).toBe('true');
    expect(row.className).toContain('opacity-50');
    expect(row.className).toContain('cursor-not-allowed');

    fireEvent.mouseDown(row);
    fireEvent.click(row);

    expect(onSelect).not.toHaveBeenCalled();
  });

  it('uses the automatic loading copy without a trust or admission action', () => {
    expect(zhCNCommon.commandPalette.projectSkillNotLoaded).toBe(
      '当前 Pi 任务尚未加载此项目 Skill，新任务会自动尝试加载',
    );
    expect(zhCNCommon.commandPalette).not.toHaveProperty('projectTrustRequired');
    expect(zhCNCommon.commandPalette).not.toHaveProperty('projectSkillConfirmAction');
  });

  it('continues to select a loaded Skill normally', () => {
    const loaded: UnifiedCommand = {
      ...discoveredProjectSkill,
      runtimeStatus: 'loaded',
    };
    const onSelect = vi.fn();

    render(
      <SlashCommandPalette
        query=""
        commands={[loaded]}
        focusedIndex={0}
        onFocusedIndexChange={vi.fn()}
        onSelect={onSelect}
        onClose={vi.fn()}
      />,
    );

    fireEvent.mouseDown(screen.getByRole('button', { name: 'demo' }));

    expect(onSelect).toHaveBeenCalledWith(loaded);
  });

  it('renders section headers for skills, plugins, app, and agent', () => {
    const commands: UnifiedCommand[] = [
      {
        kind: 'agent-skill',
        name: 'grill-me',
        source: 'skill',
        scope: 'global',
      },
      {
        kind: 'agent-skill',
        name: 'ponytail:ponytail-help',
        source: 'plugin',
        scope: 'global',
        runtimeCommandName: 'ponytail:ponytail-help',
      },
      { kind: 'desktop', name: 'clear', description: 'Clear' },
      { kind: 'agent-builtin', name: 'compact', description: 'Compact' },
    ];

    render(
      <SlashCommandPalette
        query=""
        commands={commands}
        focusedIndex={0}
        onFocusedIndexChange={vi.fn()}
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByText('commandPalette.groupSkills')).toBeTruthy();
    expect(screen.getByText('commandPalette.groupPlugins')).toBeTruthy();
    expect(screen.getByText('ponytail:ponytail-help')).toBeTruthy();
    expect(screen.getByText('commandPalette.groupApp')).toBeTruthy();
    expect(screen.getByText('commandPalette.groupAgent')).toBeTruthy();
    expect(screen.getByText('commandPalette.metaPersonal')).toBeTruthy();
    // 插件组标题已经说明来源，行内不再重复一个「插件」标签。
    expect(screen.queryByText('commandPalette.metaPlugin')).toBeNull();
  });
});
