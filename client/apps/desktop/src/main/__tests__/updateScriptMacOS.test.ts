// Modified by the Kwork project.
import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { buildMacOSUpdateScript } from '../updateScriptMacOS';

const script = buildMacOSUpdateScript({
  pid: 12345,
  appPath: "/Applications/Alice's Kwork.app",
  zipPath: '/tmp/Kwork update.zip',
  version: '2.1.1',
  sha256: 'a'.repeat(64),
  arch: 'arm64',
  lockFilePath: '/tmp/kwork-update.lock',
  logPath: '/tmp/kwork-update.log',
});

it.runIf(process.platform !== 'win32')('renders valid bash for paths with spaces and apostrophes', () => {
  execFileSync('/bin/bash', ['-n'], { input: script });
  expect(script).toContain(`APP='/Applications/Alice'"'"'s Kwork.app'`);
});

it('checks hash, bundle identity, version and architecture before moving the installed app', () => {
  const swap = script.indexOf('/bin/mv "$APP" "$BACKUP"');
  expect(swap).toBeGreaterThan(-1);
  const beforeSwap = script.slice(0, swap);
  expect(beforeSwap).toContain('/usr/bin/shasum -a 256 "$ZIP"');
  expect(beforeSwap).toContain('/usr/bin/codesign --verify --deep --strict "$NEW"');
  expect(beforeSwap).toContain('[ "$OLD_ID" = "$NEW_ID" ]');
  expect(beforeSwap).toContain('-verify_arch "$ARCH"');
  expect(beforeSwap).toContain('CFBundleShortVersionString');
});

it('keeps a backup until the replacement starts and restores it on failure', () => {
  expect(script).toContain('trap rollback EXIT');
  expect(script).toContain('/bin/mv "$BACKUP" "$APP"');
  expect(script).toContain('/bin/mv "$NEW" "$APP"');
  expect(script.indexOf('VERIFIED=1')).toBeGreaterThan(script.indexOf('/usr/bin/open "$APP" || OPEN_STATUS=$?'));
});
