// @vitest-environment jsdom
// Skill 详情里的启用开关：关掉 → 调 setEnabled(关) 并回到关的状态；失败留在原状态并提示；再打开 → 调 setEnabled(开)。
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { refresh, toastError, toastSuccess } = vi.hoisted(() => ({
  refresh: vi.fn(async () => {}),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, args?: Record<string, unknown>) => (args ? `${key}:${JSON.stringify(args)}` : key) }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('@/lib/toast', () => ({ toast: { error: toastError, success: toastSuccess } }));
vi.mock('../../hooks/useSkillhub', () => ({ refresh }));

import { SkillEnabledSwitch } from '../SkillEnabledSwitch';

const skill = { kind: 'skill', name: 'acc-skill', cindyEnabled: true } as unknown as SkillhubSkill;
const label = 'skillhub.management.enabledLabel:{"name":"acc-skill"}';
const setEnabled = vi.fn();

beforeEach(() => {
  setEnabled.mockReset();
  refresh.mockClear();
  toastError.mockClear();
  toastSuccess.mockClear();
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { skillhub: { setEnabled } } });
});
afterEach(cleanup);

describe('skill enable switch', () => {
  it('turning it off saves enabled=false, refreshes the list and shows off', async () => {
    setEnabled.mockResolvedValue({ success: true });
    const { rerender } = render(<SkillEnabledSwitch skill={skill} />);
    const sw = screen.getByRole('switch', { name: label });
    expect(sw.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(sw);
    await waitFor(() => expect(setEnabled).toHaveBeenCalledWith({ name: 'acc-skill', enabled: false }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    // 列表刷新后父层把新的 skill 传回来，开关跟着落在关上
    rerender(<SkillEnabledSwitch skill={{ ...skill, cindyEnabled: false } as SkillhubSkill} />);
    expect(screen.getByRole('switch', { name: label }).getAttribute('aria-checked')).toBe('false');
    expect(toastSuccess).toHaveBeenCalledWith('skillhub.management.disabledToast:{"name":"acc-skill"}');
  });

  it('a failed save keeps the switch where it was and says so', async () => {
    setEnabled.mockResolvedValue({ success: false });
    render(<SkillEnabledSwitch skill={skill} />);
    fireEvent.click(screen.getByRole('switch', { name: label }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('skillhub.management.toggleFailed'));
    await waitFor(() => expect(screen.getByRole('switch', { name: label }).getAttribute('aria-checked')).toBe('true'));
  });

  it('turning it back on saves enabled=true', async () => {
    setEnabled.mockResolvedValue({ success: true });
    render(<SkillEnabledSwitch skill={{ ...skill, cindyEnabled: false } as SkillhubSkill} />);
    fireEvent.click(screen.getByRole('switch', { name: label }));
    await waitFor(() => expect(setEnabled).toHaveBeenCalledWith({ name: 'acc-skill', enabled: true }));
  });
});
