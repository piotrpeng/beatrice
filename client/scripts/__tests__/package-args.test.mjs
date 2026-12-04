// 桌面打包参数解析与产物架构命名的单测（apps/desktop/scripts/ci/package-lib.mjs）。
//
// 这层是「能打出哪个包、包叫什么名字」的唯一判定点，错了会直接顶着错误的架构后缀
// 发出安装包。打包目标跟随宿主（Windows/Linux x64，macOS arm64），不交叉打包。
// 用 node 内置 test runner，不依赖 vitest。被测逻辑以纯函数为主，版本占位契约
// 包含少量仓库内文件 IO。
// Modified by the Kwork project.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  TARGET_ARCH,
  TARGET_PLATFORM,
  TARGET_PLATFORM_KEY,
  VERSIONLESS_VERSION,
  artifactBaseName,
  parsePackageArgs,
} from '../../apps/desktop/scripts/ci/package-lib.mjs';

test('Desktop 默认版本与 versionless 打包哨兵一致', () => {
  const desktopPackageJson = JSON.parse(fs.readFileSync(
    new URL('../../apps/desktop/package.json', import.meta.url),
    'utf8',
  ));
  assert.equal(desktopPackageJson.version, VERSIONLESS_VERSION);
});

const HOST = process.platform;
const ARCH = HOST === 'darwin' ? 'arm64' : 'x64';

test('打包目标跟随宿主', () => {
  assert.equal(TARGET_PLATFORM, HOST);
  assert.equal(TARGET_ARCH, ARCH);
  assert.equal(TARGET_PLATFORM_KEY, `${HOST}-${ARCH}`);
});

test('parsePackageArgs: 缺省即宿主平台和目标架构', () => {
  const out = parsePackageArgs([]);
  assert.equal(out.platform, HOST);
  assert.deepEqual(out.archs, [ARCH]);
  assert.equal(out.region, 'global');
  assert.equal(out.versionSpec, null);
});

test('parsePackageArgs: 显式传宿主平台及目标架构放行', () => {
  const out = parsePackageArgs(['--platform', HOST, '--arch', ARCH]);
  assert.equal(out.platform, HOST);
  assert.deepEqual(out.archs, [ARCH]);
});

test('parsePackageArgs: 拒绝非宿主平台', () => {
  for (const platform of ['darwin', 'freebsd', 'win32', 'linux'].filter((platform) => platform !== HOST)) {
    assert.throws(
      () => parsePackageArgs(['--platform', platform]),
      new RegExp(`桌面端只支持 ${HOST}`),
    );
  }
});

test('parsePackageArgs: 拒绝非目标架构', () => {
  for (const arch of [ARCH === 'x64' ? 'arm64' : 'x64', 'ia32', 'armv7l']) {
    assert.throws(
      () => parsePackageArgs(['--arch', arch]),
      new RegExp(`桌面端只支持 ${ARCH}`),
    );
  }
});

test('parsePackageArgs: 未知参数直接拒绝', () => {
  assert.throws(() => parsePackageArgs(['--unknown-flag']), /未知参数: --unknown-flag/);
});

test('parsePackageArgs: 版本无关本地包默认 global', () => {
  const out = parsePackageArgs([]);
  assert.equal(out.region, 'global');
  assert.equal(out.versionSpec, null);
});

test('parsePackageArgs: 版本化打包必须显式指定 region', () => {
  assert.throws(
    () => parsePackageArgs(['--version', '1.2.3']),
    /必须显式传 --region/,
  );
  assert.equal(
    parsePackageArgs(['--version', '1.2.3', '--region', 'global']).region,
    'global',
  );
  assert.equal(
    parsePackageArgs(['--version', '1.2.3', '--region', 'cn']).region,
    'cn',
  );
  // region 只能传一次。
  assert.throws(
    () => parsePackageArgs(['--region', 'cn', '--region', 'global']),
    /--region 只能传一次/,
  );
});

test('parsePackageArgs: 拒绝不支持的 region 与非法版本号', () => {
  assert.throws(() => parsePackageArgs(['--region', 'us']), /不支持的 region: us/);
  assert.throws(
    () => parsePackageArgs(['--version', 'v1.2.3', '--region', 'global']),
    /非法 --version: v1\.2\.3/,
  );
  assert.throws(
    () => parsePackageArgs(['--version', '1.2', '--region', 'global']),
    /非法 --version: 1\.2/,
  );
  // major/minor/patch 三个 bump 关键字放行。
  for (const kind of ['major', 'minor', 'patch']) {
    assert.equal(
      parsePackageArgs(['--version', kind, '--region', 'global']).versionSpec,
      kind,
    );
  }
});

test('parsePackageArgs: 包管理器透传的裸 -- 按分隔符跳过', () => {
  const out = parsePackageArgs(['--', '--region', 'cn']);
  assert.equal(out.region, 'cn');
});

test('artifactBaseName: 版本化与版本无关两种基名', () => {
  assert.equal(artifactBaseName({ version: '1.2.3', versionless: false }), 'kwork-1.2.3');
  assert.equal(artifactBaseName({ version: null, versionless: true }), 'kwork-unversioned');
});

test('正式包必须显式选择并完成版本化校验，测试包不发正式通知', () => {
  assert.equal(parsePackageArgs(['--region','cn','--version','1.2.3']).purpose, 'test');
  const formal = ['--purpose','release','--region','cn','--version','1.2.3'];
  assert.equal(parsePackageArgs(formal).purpose, 'release');
  assert.throws(() => parsePackageArgs([...formal,'--skip-smoke']), /正式包/);
  assert.throws(() => parsePackageArgs(['--purpose','release']), /正式包/);
});
