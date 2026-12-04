// Modified by the Kwork project.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DESKTOP_NOTICE_NAME,
  DESKTOP_RESTRICTED_NOTICE_NAME,
  packagedResourcesPath,
  stagePackagedThirdPartyNotices,
} from '../../../forge-third-party-notices';

const fixtures: string[] = [];

afterEach(() => {
  for (const fixture of fixtures.splice(0)) {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

function createFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdmaker-forge-notices-'));
  fixtures.push(root);
  const noticesRoot = path.join(root, 'docs', 'legal', 'notices');
  fs.mkdirSync(noticesRoot, { recursive: true });
  fs.writeFileSync(path.join(noticesRoot, DESKTOP_NOTICE_NAME), 'windows open\n');
  fs.writeFileSync(
    path.join(noticesRoot, DESKTOP_RESTRICTED_NOTICE_NAME),
    'windows restricted\n',
  );
  return { root, noticesRoot };
}

describe('Forge third-party notice staging', () => {
  it('stages the Windows notices under resources', () => {
    const fixture = createFixture();
    const buildPath = path.join(fixture.root, 'xdt-maker-win32-x64');
    const resourcesDir = path.join(buildPath, 'resources');
    fs.mkdirSync(resourcesDir, { recursive: true });

    const noticeName = stagePackagedThirdPartyNotices(buildPath, fixture.noticesRoot);

    expect(noticeName).toBe(DESKTOP_NOTICE_NAME);
    expect(packagedResourcesPath(buildPath)).toBe(resourcesDir);
    expect(fs.readFileSync(path.join(resourcesDir, 'THIRD-PARTY-NOTICES.txt'), 'utf8')).toBe(
      'windows open\n',
    );
    expect(
      fs.readFileSync(path.join(resourcesDir, 'THIRD-PARTY-RESTRICTED.txt'), 'utf8'),
    ).toBe('windows restricted\n');
  });

  it('fails when packaged resources are missing', () => {
    const fixture = createFixture();
    const buildPath = path.join(fixture.root, 'xdt-maker-win32-x64');

    expect(() => stagePackagedThirdPartyNotices(buildPath, fixture.noticesRoot)).toThrow(
      /packaged resources missing/,
    );
  });

  it('fails when the generated notices are missing', () => {
    const fixture = createFixture();
    fs.rmSync(path.join(fixture.noticesRoot, DESKTOP_NOTICE_NAME));
    const buildPath = path.join(fixture.root, 'xdt-maker-win32-x64');
    fs.mkdirSync(path.join(buildPath, 'resources'), { recursive: true });

    expect(() => stagePackagedThirdPartyNotices(buildPath, fixture.noticesRoot)).toThrow(
      /third-party notice missing/,
    );
  });
});
