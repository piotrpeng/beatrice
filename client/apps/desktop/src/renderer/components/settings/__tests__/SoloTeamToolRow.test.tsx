// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const team = vi.hoisted(() => ({
  me: null as { solo_team_tools?: boolean } | null,
  saveTeamMe: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, args?: { name?: string }) => (args?.name ? `${key} ${args.name}` : key) }),
}));
vi.mock('@/features/team/useTeamMe', () => ({
  useTeamMe: () => team.me,
  saveTeamMe: team.saveTeamMe,
}));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn() } }));

import { SoloTeamToolRow } from '../SoloTeamToolRow';

describe('SoloTeamToolRow', () => {
  beforeEach(() => {
    team.saveTeamMe.mockReset().mockResolvedValue({});
  });
  afterEach(cleanup);

  it('还没拿到用户信息时不渲染', () => {
    team.me = null;
    const { container } = render(<SoloTeamToolRow divider={false} />);
    expect(container.firstChild).toBeNull();
  });

  it('服务端没给值按默认开; 关掉写回 solo_team_tools=false', () => {
    team.me = {};
    render(<SoloTeamToolRow divider={false} />);
    const sw = screen.getByRole('switch', { name: 'settings.builtinTools.toggleAria settings.soloTeamTools.name' });
    expect(sw.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(sw);
    expect(team.saveTeamMe).toHaveBeenCalledWith({ solo_team_tools: false });
  });

  it('已关: 开关为关, 点一下写回 true', () => {
    team.me = { solo_team_tools: false };
    render(<SoloTeamToolRow divider={false} />);
    const sw = screen.getByRole('switch', { name: 'settings.builtinTools.toggleAria settings.soloTeamTools.name' });
    expect(sw.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(sw);
    expect(team.saveTeamMe).toHaveBeenCalledWith({ solo_team_tools: true });
  });
});
