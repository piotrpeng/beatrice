import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const desktopRoot = path.resolve(__dirname, '../../../../..');

function source(relativePath: string): string {
  return fs.readFileSync(path.join(desktopRoot, relativePath), 'utf8');
}

describe('AWB login renderer boundary', () => {
  it('collects a control plane URL on the login form', () => {
    const login = source('src/renderer/components/login/LoginPage.awb.tsx');
    expect(login).toContain('login-awb-server-url');
    expect(login).toContain('await api.login(username, password, endpoint)');
  });

  it('passes the control plane URL through login IPC without exposing tokens', () => {
    const preload = source('src/preload/preload.ts');
    const types = source('src/renderer/vite-env.d.ts');
    const shared = source('src/shared/awbProfile.ts');
    expect(preload).toContain("ipcRenderer.invoke('awb:login', operator, password, serverUrl)");
    expect(types).toMatch(/login:\s*\(\s*operator: string,\s*password: string,\s*serverUrl: string/);
    expect(shared).toContain('controlPlaneUrl');
    expect(shared).not.toMatch(/accessToken|nodeUrl|nodeAccessToken/);
  });
});
