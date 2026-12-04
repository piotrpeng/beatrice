// Modified by the Kwork project.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import parseSpdxExpression from "spdx-expression-parse";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);
const noticesDir = path.join(repoRoot, "docs", "legal", "notices");
// 客户端只发 win32-x64，生成器也只产出这一个产物的三个文件。
const artifactNames = ["desktop-win"];

function read(relativePath) {
  return fs.readFileSync(path.join(repoRoot, relativePath), "utf8");
}

test("retired desktop platforms produce no notices", () => {
  for (const retired of [
    "desktop-macos.txt",
    "desktop-macos-restricted.txt",
    "desktop-linux.txt",
    "desktop-linux-restricted.txt",
    "sbom/desktop-macos.spdx.json",
    "sbom/desktop-linux.spdx.json",
  ]) {
    assert.ok(
      !fs.existsSync(path.join(noticesDir, retired)),
      `${retired} 不该存在：桌面只发 Windows x64`,
    );
  }
});

test("the Windows notice is Windows-scoped and discloses restricted components separately", () => {
  const windows = read("docs/legal/notices/desktop-win.txt");
  const windowsRestricted = read(
    "docs/legal/notices/desktop-win-restricted.txt",
  );

  assert.match(windows, /@img\/sharp-win32-x64@/);
  assert.match(windows, /@img\/sharp-win32-x64 embedded native libraries/);
  assert.doesNotMatch(windows, /@img\/sharp-(?:darwin|linux)-/);
  assert.match(windows, /SECTION \d+: cargo packages/);
  // Android 自动化随 Mobile 工程一并退役：platform-tools 既不入仓也不该出现在声明里。
  assert.doesNotMatch(windows, /Android SDK Platform-Tools/);
  assert.doesNotMatch(windows, /LicenseRef-Android-Platform-Tools-Notice/);
  // 安装包内资产和运行时受管下载的 agent 二进制都必须出现在声明里。
  assert.match(windows, /OpenAI Codex CLI \(runtime-downloaded binary\) \d/);
  assert.match(windows, /ripgrep \(bundled binary\) \d/);
  assert.doesNotMatch(windowsRestricted, /@codesandbox\/nodebox/);
  assert.doesNotMatch(windowsRestricted, /Sustainable Use License/);
  assert.match(windowsRestricted, /Microsoft Visual C\+\+ Runtime/);
  assert.doesNotMatch(windows, /@codesandbox\/nodebox@0\.1\.8 —/);
});

// 闭包必须按显式目标平台收集：collectClosure() 判断可选依赖是否存在只看 node_modules
// 里有没有目录，省掉 target 就会让产物随生成机器的安装集合漂移。
//
// 这里守的是那一处强制校验本身，而不是去枚举调用点。枚举的写法（无论正则还是括号扫描）
// 都能被换一种调用形式绕过，且在本文件上会实打实误报——生成器的错误消息与注释里都出现
// 了 `collectClosure(`，而源码含带引号的正则字面量，使得零依赖的字符串跳过无法可靠实现。
// 强制校验则覆盖全部调用形式：`licenses:generate` 是产物的唯一生成途径，缺 target 的调用
// 必然在生成时抛错，产物不可能带着机器相关的内容进仓库。
test("collectClosure() refuses to run without an explicit target", () => {
  const source = read("scripts/generate-third-party-notices.mjs");
  const signature = source.match(/function collectClosure\(([^)]*)\)/)?.[1];
  assert.ok(signature, "找不到 collectClosure 定义，守卫已失效");
  assert.doesNotMatch(
    signature,
    /=/,
    "target 不得有默认值：默认值会让缺 target 的调用静默恢复成机器相关行为",
  );
  assert.match(source, /requires an explicit target/);
  // matchesTarget() 不得再有「target 为空则一律放行」的分支，那是漂移的根源。
  const matchesTarget = source.match(
    /function matchesTarget\([^)]*\)\s*\{[\s\S]*?\n\}/,
  )?.[0];
  assert.ok(matchesTarget, "找不到 matchesTarget 定义，守卫已失效");
  assert.doesNotMatch(matchesTarget, /return true/);
});

test("commercial distributions do not resolve forbidden Sustainable Use dependencies", () => {
  const lockfile = read("bun.lock");
  assert.doesNotMatch(lockfile, /@codesandbox\/nodebox/);
  assert.doesNotMatch(lockfile, /@codesandbox\/sandpack-(?:client|react)/);
});

test("every SPDX document is structurally consistent and has valid license expressions", () => {
  for (const artifact of artifactNames) {
    const file = path.join(noticesDir, "sbom", `${artifact}.spdx.json`);
    const document = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(document.spdxVersion, "SPDX-2.3");
    assert.equal(document.dataLicense, "CC0-1.0");
    assert.match(
      document.documentNamespace,
      new RegExp(`/spdx/${artifact}/[a-f0-9]{64}$`),
    );
    assert.ok(document.packages.length > 0);

    const packageIds = new Set();
    for (const pkg of document.packages) {
      assert.equal(pkg.filesAnalyzed, false);
      assert.doesNotThrow(
        () => parseSpdxExpression(pkg.licenseDeclared),
        pkg.name,
      );
      assert.equal(pkg.licenseDeclared, pkg.licenseConcluded);
      assert.ok(!packageIds.has(pkg.SPDXID), `duplicate SPDXID: ${pkg.SPDXID}`);
      packageIds.add(pkg.SPDXID);
    }
    assert.equal(document.relationships.length, document.packages.length);
    for (const relationship of document.relationships) {
      assert.equal(relationship.spdxElementId, "SPDXRef-DOCUMENT");
      assert.equal(relationship.relationshipType, "DESCRIBES");
      assert.ok(packageIds.has(relationship.relatedSpdxElement));
    }
  }
});

test("desktop resources include both open-source and restricted disclosures", () => {
  const desktopNotices = read("apps/desktop/resources/THIRD-PARTY-NOTICES.txt");
  const desktopRestricted = read(
    "apps/desktop/resources/THIRD-PARTY-RESTRICTED.txt",
  );
  const assertProviderBrandingOrder = (noticePath) => {
    const notice = read(noticePath);
    const liteLlmIndex = notice.indexOf("LiteLLM mascot SVG path (adapted)");
    const lobeIndex = notice.indexOf("Lobe Icons SVG paths (vendored)");
    assert.notEqual(liteLlmIndex, -1, `${noticePath} includes the LiteLLM notice`);
    assert.notEqual(lobeIndex, -1, `${noticePath} includes the Lobe Icons notice`);
    assert.ok(
      liteLlmIndex < lobeIndex,
      `${noticePath} keeps provider branding notices in canonical name order`,
    );
  };
  assert.match(desktopRestricted, /Claude Code CLI@/);
  assert.doesNotMatch(desktopRestricted, /WeChat OpenSDK/);
  assert.match(desktopNotices, /sqlite-vec/);
  assert.doesNotMatch(desktopNotices, /@img\/sharp-(?:darwin|linux)-/);
  assert.match(
    desktopNotices,
    /Lobe Icons SVG paths \(vendored\).*Copyright \(c\) 2023 LobeHub/s,
  );
  assert.match(
    desktopNotices,
    /LiteLLM mascot SVG path \(adapted\).*Copyright \(c\) 2026 Berri AI/s,
  );
  assert.doesNotMatch(
    desktopNotices,
    /LiteLLM mascot SVG path \(adapted\) adapted/,
  );
  assertProviderBrandingOrder(
    "apps/desktop/resources/THIRD-PARTY-NOTICES.txt",
  );
  assertProviderBrandingOrder(
    "docs/legal/notices/THIRD-PARTY-NOTICES.txt",
  );
  assert.ok(
    fs.existsSync(
      path.join(repoRoot, "apps/desktop/cindy-updater/src-tauri/Cargo.lock"),
    ),
  );
});
