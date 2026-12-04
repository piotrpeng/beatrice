import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { buildMacOSUpdateScript } from '../../src/main/updateScriptMacOS';

const run = promisify(execFile);
const executableName = 'acc-update-fixture';
const appName = 'acc-update-fixture.app';
const bundleId = 'com.kwork.app.acc-update-fixture';

function makeBundle(root: string, marker: string, version: string, identifier: string): string {
  const bundle = path.join(root, appName);
  const contents = path.join(bundle, 'Contents');
  const binary = path.join(contents, 'MacOS', executableName);
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.writeFileSync(path.join(contents, 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>${executableName}</string>
<key>CFBundleIdentifier</key><string>${identifier}</string>
<key>CFBundleName</key><string>${executableName}</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>${version}</string>
<key>CFBundleVersion</key><string>${version}</string>
</dict></plist>`);
  execFileSync('/usr/bin/clang', ['-x', 'c', '-', '-o', binary], {
    input: `#include <stdio.h>
#include <unistd.h>
int main(void) {
  FILE *marker = fopen(${JSON.stringify(marker)}, "w");
  if (marker == NULL) return 1;
  fprintf(marker, "${version}:%d", getpid());
  fclose(marker);
  sleep(60);
  return 0;
}`,
  });
  execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', bundle]);
  return bundle;
}

async function waitForMarker(marker: string): Promise<string> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (fs.existsSync(marker)) return fs.readFileSync(marker, 'utf8');
    await delay(100);
  }
  throw new Error('Application did not write its launch marker');
}

async function exercise(scenario: 'success' | 'wrong-app' | 'wrong-digest'): Promise<void> {
  const accept = scenario === 'success';
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'acc-kwork-mac-update-')));
  const log = path.join(root, 'apply.log');
  const marker = path.join(root, 'launch');
  const archive = path.join(root, 'patch.zip');
  const lock = path.join(root, 'update.lock');
  let oldProcess: ReturnType<typeof spawn> | undefined;
  try {
    const installed = makeBundle(path.join(root, 'installed'), marker, '2.1.0', bundleId);
    const incoming = makeBundle(
      path.join(root, 'incoming'), marker, '2.1.1', scenario === 'wrong-app' ? bundleId + '.other' : bundleId,
    );
    const releaseZip = path.join(root, 'release.zip');
    execFileSync('/usr/bin/ditto', ['-c', '-k', '--keepParent', incoming, releaseZip]);
    const bytes = fs.readFileSync(releaseZip);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const server = createServer((_request, response) => response.end(bytes));
    server.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected HTTP listener');
      const response = await fetch(`http://127.0.0.1:${address.port}/kwork-2.1.1-arm64-hotfix.zip`);
      if (!response.ok) throw new Error('Local HTTP download failed');
      fs.writeFileSync(archive, Buffer.from(await response.arrayBuffer()));
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    oldProcess = spawn(path.join(installed, 'Contents', 'MacOS', executableName), { stdio: 'ignore' });
    await once(oldProcess, 'spawn');
    if (!(await waitForMarker(marker)).startsWith('2.1.0:')) {
      throw new Error('Old version did not start');
    }
    fs.unlinkSync(marker);

    const script = path.join(root, 'apply.sh');
    fs.writeFileSync(script, buildMacOSUpdateScript({
      pid: oldProcess.pid!,
      appPath: installed,
      zipPath: archive,
      version: '2.1.1',
      sha256: scenario === 'wrong-digest' ? '0'.repeat(64) : sha256,
      arch: 'arm64',
      lockFilePath: lock,
      logPath: log,
    }), { mode: 0o700 });
    const outcome = run('/bin/bash', [script], { timeout: 45_000 }).then(() => true, () => false);
    const oldExit = once(oldProcess, 'exit');
    oldProcess.kill();
    await oldExit;
    if (await outcome !== accept) throw new Error('Unexpected updater exit status');
    const expected = accept ? '2.1.1' : '2.1.0';
    const version = execFileSync('/usr/libexec/PlistBuddy', [
      '-c', 'Print :CFBundleShortVersionString', path.join(installed, 'Contents', 'Info.plist'),
    ], { encoding: 'utf8' }).trim();
    const launched = await waitForMarker(marker);
    if (version !== expected || !launched.startsWith(expected + ':') || fs.existsSync(lock)) {
      throw new Error(`Expected installed and running version ${expected}, got ${version} and ${launched}`);
    }
    console.log(`Mac update ${scenario}: installed and relaunched ${expected}`);
  } catch (error) {
    if (fs.existsSync(log)) console.error(fs.readFileSync(log, 'utf8'));
    throw error;
  } finally {
    oldProcess?.kill();
    if (fs.existsSync(marker)) {
      const pid = Number(fs.readFileSync(marker, 'utf8').split(':')[1]);
      if (Number.isSafeInteger(pid) && pid > 1) {
        try { process.kill(pid); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        }
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

await exercise('success');
await exercise('wrong-app');
await exercise('wrong-digest');
