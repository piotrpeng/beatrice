#!/usr/bin/env node
/**
 * Static smoke for Kwork product defaults and desktop wiring.
 * Does not need Electron or monorepo install.
 *
 * Prints SMOKE_AWB_PRODUCT_MODE_OK
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function mustContain(file, needles) {
  const p = path.join(root, file);
  const text = fs.readFileSync(p, 'utf8');
  for (const n of needles) {
    if (!text.includes(n)) throw new Error(`missing in ${file}: ${n}`);
  }
}

// wiring presence
mustContain('client/apps/desktop/src/shared/awbProductMode.ts', [
  'isAwbProductModeEnabled',
  'preferLocalMode',
  'hiddenVendors: readonly []',
  "hideSettingsTabs: ['im-bot', 'voice-input', 'billing']",
]);
mustContain('client/apps/desktop/src/main/authManager.ts', [
  'if (getAwbProductMode().enabled)',
  "if (getActiveAppSession().mode === 'local' || !readAwbSessionCredentials())",
  'return enterLocalMode();',
]);
mustContain('client/apps/desktop/src/main/bootstrap-electron.ts', [
  "ipcMain.handle('auth:initialize'",
  'await authManager.initialize(',
]);
mustContain('client/apps/desktop/src/renderer/features/cc-agent/NewMakerDraftRoute.tsx', [
  'awbHiddenVendors',
  'productHidden',
]);
mustContain('client/apps/desktop/src/renderer/components/settings/SettingsView.tsx', [
  'awbHiddenSettingsTabs',
  'productHiddenTabs',
]);
mustContain('client/apps/desktop/src/renderer/components/settings/imBotVisibility.ts', [
  'isAwbProductModeEnabled',
  'awbImOff',
]);
mustContain('client/apps/desktop/src/renderer/components/settings/billingVisibility.ts', [
  'isAwbProductModeEnabled',
]);

console.log('SMOKE_AWB_PRODUCT_MODE_OK');
