// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key,
  }),
}));
vi.mock('@/components/title-bar/WindowControls', () => ({ WindowControls: () => null }));

import { LoginPage } from '../LoginPage.awb';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** 控制面登录失败的错误码 → 给用户看的中文原因（IPC 把码拼在消息末尾的括号里）。 */
describe('AWB login error codes', () => {
  it.each([
    ['login_failed', '账号或密码错误'],
    ['account_not_provisioned', '账号还没开通，请联系管理员开号'],
    ['ldap_unavailable', '域认证服务暂时连不上，请稍后再试或联系管理员'],
  ])('%s', async (code, text) => {
    const awb = {
      get: vi.fn(async () => ({ configured: false, controlPlaneUrl: 'http://cp.example:8788', operator: 'zhangsan' })),
      testConnection: vi.fn(),
      login: vi.fn(async () => {
        throw new Error(`[LOGIN_FAILED] server said no (${code})`);
      }),
    };
    vi.stubGlobal('electronAPI', { awb, authEnterLocal: vi.fn(async () => undefined) });

    render(<LoginPage />);

    const submit = await screen.findByTestId('login-awb-submit');
    fireEvent.change(screen.getByPlaceholderText('账号'), { target: { value: 'zhangsan' } });
    fireEvent.change(screen.getByPlaceholderText('密码'), { target: { value: 'pw' } });
    fireEvent.click(submit);

    await waitFor(() => expect(awb.login).toHaveBeenCalled());
    expect(await screen.findByText(text)).toBeTruthy();
  });
});
