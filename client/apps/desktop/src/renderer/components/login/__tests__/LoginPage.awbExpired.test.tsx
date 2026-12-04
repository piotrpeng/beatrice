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

/** 已存会话过期:输入的新密码必须真正走 api.login,而不是再拿旧会话重试。 */
describe('AWB login with an expired saved session', () => {
  it.each([
    ['testConnection reports auth_invalid', { ok: false, error: 'node ticket (auth_invalid)' }],
    ['testConnection throws 401', new Error('HTTP 401 unauthorized')],
  ])('%s: switches back to the submit form', async (_name, outcome) => {
    const awb = {
      get: vi.fn(async () => ({
        configured: true,
        controlPlaneUrl: 'http://cp.example:8788',
        operator: 'alice',
      })),
      testConnection: vi.fn(async () => {
        if (outcome instanceof Error) throw outcome;
        return outcome;
      }),
      login: vi.fn(async () => undefined),
    };
    vi.stubGlobal('electronAPI', { awb, authEnterLocal: vi.fn(async () => undefined) });

    render(<LoginPage />);

    const submit = await screen.findByTestId('login-awb-submit');
    expect(screen.queryByTestId('login-awb-resume')).toBeNull();
    expect(screen.getByText('登录已失效，请重新输入密码')).toBeTruthy();

    fireEvent.change(screen.getByPlaceholderText('密码'), { target: { value: 'new-pass' } });
    fireEvent.click(submit);

    await waitFor(() =>
      expect(awb.login).toHaveBeenCalledWith('alice', 'new-pass', 'http://cp.example:8788'),
    );
  });
});

/** 登录态被 Server 作废（停用 / 在别处退出）后回到登录页，要说清原因。 */
describe('AWB login after the Server revoked the session', () => {
  it.each([
    ['account-unavailable', 'logic.confirm.sessionExpiredReason.account-unavailable'],
    ['session-revoked', 'logic.confirm.sessionExpiredReason.session-revoked'],
    ['expired', '登录已失效，请重新输入密码'],
  ])('credentials already cleared with reason %s', async (reason, text) => {
    const awb = {
      get: vi.fn(async () => ({
        configured: false,
        controlPlaneUrl: 'http://cp.example:8788',
        operator: null,
        signedOutReason: reason,
      })),
      testConnection: vi.fn(),
      login: vi.fn(),
    };
    vi.stubGlobal('electronAPI', { awb, authEnterLocal: vi.fn(async () => undefined) });

    render(<LoginPage />);

    expect(await screen.findByText(text)).toBeTruthy();
    expect(awb.testConnection).not.toHaveBeenCalled();
  });

  it('saved session found revoked while restoring: shows the reason instead of going offline', async () => {
    const authEnterLocal = vi.fn(async () => undefined);
    const awb = {
      get: vi.fn(async () => ({
        configured: true,
        controlPlaneUrl: 'http://cp.example:8788',
        operator: 'alice',
      })),
      testConnection: vi.fn(async () => ({
        ok: false,
        error: 'session user is inactive (auth_user_disabled)',
        snapshot: { configured: false, signedOutReason: 'account-unavailable' },
      })),
      login: vi.fn(),
    };
    vi.stubGlobal('electronAPI', { awb, authEnterLocal });

    render(<LoginPage />);

    expect(
      await screen.findByText('logic.confirm.sessionExpiredReason.account-unavailable'),
    ).toBeTruthy();
    expect(authEnterLocal).not.toHaveBeenCalled();
  });
});
