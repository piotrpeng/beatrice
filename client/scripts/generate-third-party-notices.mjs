#!/usr/bin/env node
/**
 * generate-third-party-notices.mjs
 *
 * 生成全工程及 Windows x64 桌面分发产物的第三方开源声明文件 THIRD-PARTY-NOTICES.txt。
 *
 * 范围:根目录及所有 workspace 包的生产依赖闭包(dependencies +
 * optionalDependencies,递归;workspace 内部包只穿透不收录),外加 Windows 分发
 * 的非 npm 资产(安装包内的 ripgrep / Electron，以及运行时下载的 Codex CLI，
 * 另含 vendored 代码)的手工条目。
 *
 * 输出(均应提交进仓库,但依赖范围不同):
 *   - <repo>/docs/legal/notices/ (全工程、desktop-win 产物及 SBOM)
 *   - <repo>/apps/desktop/resources/THIRD-PARTY-NOTICES.txt
 *     (仅桌面端生产依赖,随 forge extraResource 打进安装包)
 *
 * 用法:bun run licenses:generate
 * (依赖必须已 bun install;脚本纯离线,只读 node_modules。)
 */
// Modified by the Kwork project.

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import parseSpdxExpression from "spdx-expression-parse";

import { WINDOWS_INSTALL_TARGET } from "./shared/windows-install-target.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const DESKTOP_DIR = path.join(REPO_ROOT, "apps", "desktop");
const NOTICES_DIR = path.join(REPO_ROOT, "docs", "legal", "notices");
const SBOM_DIR = path.join(NOTICES_DIR, "sbom");
const CARGO_MANIFEST = path.join(
  DESKTOP_DIR,
  "cindy-updater",
  "src-tauri",
  "Cargo.toml",
);

/** 与根 package.json 的 workspaces 范围保持一致。 */
function discoverWorkspaceDirs() {
  const manifest = readJson(path.join(REPO_ROOT, "package.json"));
  const patterns = (manifest.workspaces ?? []).filter((pattern) =>
    pattern.endsWith("/*"),
  );
  const dirs = [];
  for (const pattern of patterns) {
    const parentDir = path.join(REPO_ROOT, pattern.slice(0, -2));
    if (!fs.existsSync(parentDir)) continue;
    for (const entry of fs.readdirSync(parentDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(parentDir, entry.name);
      if (fs.existsSync(path.join(dir, "package.json"))) dirs.push(dir);
    }
  }
  return [...new Set(dirs)].sort();
}

/** 已知 license 字段缺失 / 非常规的包,人工核实后在此固定声明 */
const PACKAGE_POLICIES = {
  // https://github.com/fabiospampinato/khroma (仓库内 LICENSE 为 MIT,npm 包漏带字段)
  khroma: { license: "MIT", url: "https://github.com/fabiospampinato/khroma" },
  // 以下三个 substack 旧包经 exceljs → unzipper → binary 进入 desktop 闭包,
  // 上游仓库已随作者删号下线,包内元数据缺失或写作 "MIT/X11"(非法 SPDX 表达)。
  // 人工核验结论只对 verifiedVersion 生效:版本升级后 override 自动失效,
  // license audit 会重新报错,强制重走核验而不是静默沿用旧结论。
  // buffers@0.1.1 包内无 license 字段:上游仓库后续 commit(1b745ee)补声明 MIT,
  // Debian node-buffers/0.1.1-5 copyright 与 ClearlyDefined 均审定为 Expat/MIT。
  buffers: {
    license: "MIT",
    url: "https://github.com/substack/node-buffers",
    verifiedVersion: "0.1.1",
  },
  // package.json 声明 "MIT/X11",归一为 MIT。
  chainsaw: {
    license: "MIT",
    url: "https://github.com/substack/node-chainsaw",
    verifiedVersion: "0.1.0",
  },
  // 包内 LICENSE 文件明示 MIT/X11,归一为 MIT。
  traverse: {
    license: "MIT",
    url: "https://github.com/substack/js-traverse",
    verifiedVersion: "0.3.9",
  },
  // 明确选择双许可证中的宽松分支,避免声明口径含糊。
  jszip: { license: "MIT" },
  "node-forge": { license: "BSD-3-Clause" },
  "pause-stream": { license: "MIT" },
  // substack 的这三个老包都漏带 SPDX 字段:buffers 的 package.json 完全没有
  // license 键,chainsaw / traverse 声明的是 "MIT/X11" —— X11 是 MIT 的历史
  // 别名,不是合法 SPDX id。traverse 的 LICENSE 正文就是标准 MIT 全文,三个包
  // 同作者同年代同许可,按 MIT 固定声明。它们经 exceljs → unzipper → binary 进
  // 生产闭包。
  buffers: { license: "MIT", url: "https://github.com/substack/node-buffers" },
  chainsaw: { license: "MIT", url: "https://github.com/substack/node-chainsaw" },
  traverse: { license: "MIT", url: "https://github.com/substack/node-traverse" },
  "@anthropic-ai/claude-agent-sdk": {
    category: "proprietary",
    license: "LicenseRef-Anthropic-Commercial-Terms",
  },
};

/** 商业发行明确禁止进入生产依赖闭包的包。 */
const FORBIDDEN_PACKAGE_POLICIES = {
  "@codesandbox/nodebox": {
    license: "LicenseRef-Sustainable-Use-1.0",
    reason: "仅允许内部业务使用或非商业用途,不允许 Cindy 商业版本对外分发。",
  },
};

/** license 文件名候选(按优先级) */
const LICENSE_FILE_PATTERNS = /^(licen[cs]e|copying|unlicense)(\.|-|$)/i;
const NOTICE_FILE_PATTERNS = /^notice(\.|$)/i;

function normalizeNoticeText(text) {
  return text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .trim();
}

// ---------------------------------------------------------------------------
// 依赖闭包遍历
// ---------------------------------------------------------------------------

/** 从 fromDir 向上逐层找 node_modules/<name>,返回真实路径(解 symlink) */
function resolvePkgDir(name, fromDir) {
  let dir = fromDir;
  for (;;) {
    const candidate = path.join(dir, "node_modules", ...name.split("/"));
    if (fs.existsSync(path.join(candidate, "package.json"))) {
      return fs.realpathSync(candidate);
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, "utf8"));
}

/**
 * 建立仓库内 package name -> 源码目录映射。
 *
 * bun 的 hoisted 布局在 Windows/NTFS 上不保证把 workspace 包链成指向源码的
 * symlink，因此不能只靠真实路径是否位于 node_modules 来判断它是不是内部包。
 */
function discoverProjectPackageDirs() {
  const result = new Map();
  const queue = [
    REPO_ROOT,
    path.join(REPO_ROOT, "apps"),
    path.join(REPO_ROOT, "packages"),
  ];
  const visited = new Set();

  while (queue.length) {
    const dir = queue.shift();
    if (visited.has(dir) || !fs.existsSync(dir)) continue;
    visited.add(dir);

    const packageJsonPath = path.join(dir, "package.json");
    if (fs.existsSync(packageJsonPath)) {
      const pkg = readJson(packageJsonPath);
      if (pkg.name && !result.has(pkg.name)) result.set(pkg.name, dir);
    }

    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (
        !entry.isDirectory() ||
        entry.name === "node_modules" ||
        entry.name.startsWith(".")
      ) {
        continue;
      }
      queue.push(path.join(dir, entry.name));
    }
  }
  return result;
}

const PROJECT_PACKAGE_DIRS = discoverProjectPackageDirs();

/** 包目录里找 license / notice 文本 */
function findLicenseFiles(pkgDir) {
  let entries = [];
  try {
    entries = fs.readdirSync(pkgDir);
  } catch {
    return { licenseText: null, noticeText: null };
  }
  const licenseFiles = entries
    .filter((e) => LICENSE_FILE_PATTERNS.test(e))
    .sort();
  const noticeFiles = entries
    .filter((e) => NOTICE_FILE_PATTERNS.test(e))
    .sort();
  const read = (files) =>
    files.length
      ? files
          .map((f) => {
            try {
              const full = path.join(pkgDir, f);
              if (!fs.statSync(full).isFile()) return null;
              return normalizeNoticeText(fs.readFileSync(full, "utf8"));
            } catch {
              return null;
            }
          })
          .filter(Boolean)
          .join("\n\n")
      : null;
  return {
    licenseText: read(licenseFiles) || null,
    noticeText: read(noticeFiles) || null,
  };
}

function licenseFieldToString(license, pkgJson) {
  if (typeof license === "string") return license;
  if (Array.isArray(license)) {
    return license
      .map((l) => (typeof l === "string" ? l : l?.type))
      .filter(Boolean)
      .join(" OR ");
  }
  if (license && typeof license === "object" && license.type)
    return license.type;
  // 老式 licenses 数组
  if (Array.isArray(pkgJson.licenses)) {
    return pkgJson.licenses.map((l) => l.type || l).join(" OR ");
  }
  return null;
}

function normalizeLicenseExpression(license) {
  if (!license) return "UNKNOWN";
  const normalized = license
    .replace(/\bApache2\b/g, "Apache-2.0")
    .replace(/\bMIT\s*\/\s*Apache-2\.0\b/g, "MIT OR Apache-2.0")
    .replace(/\bApache-2\.0\s*\/\s*MIT\b/g, "Apache-2.0 OR MIT")
    .replace(/\bUnlicense\s*\/\s*MIT\b/g, "Unlicense OR MIT")
    .replace(/\bBSD-3-Clause\s*\/\s*MIT\b/g, "BSD-3-Clause OR MIT")
    .trim();
  return normalized === "BSD" ? "LicenseRef-BSD-Variant" : normalized;
}

function repoUrl(pkgJson) {
  const r = pkgJson.repository;
  let url = typeof r === "string" ? r : r?.url || pkgJson.homepage || null;
  if (!url) return null;
  url = url
    .replace(/^git\+/, "")
    .replace(/\.git$/, "")
    .replace(/^git:\/\//, "https://")
    .replace(/^ssh:\/\/git@/, "https://")
    .replace(/^git@([^:]+):/, "https://$1/")
    .replace(/^github:/, "https://github.com/");
  if (/^[\w-]+\/[\w.-]+$/.test(url)) url = `https://github.com/${url}`;
  return url;
}

function matchesPackageConstraint(values, actual) {
  if (!Array.isArray(values) || values.length === 0 || !actual) return true;
  const denied = values
    .filter((value) => value.startsWith("!"))
    .map((value) => value.slice(1));
  if (denied.includes(actual)) return false;
  const allowed = values.filter((value) => !value.startsWith("!"));
  return allowed.length === 0 || allowed.includes(actual);
}

function matchesTarget(pkgJson, target) {
  return (
    matchesPackageConstraint(pkgJson.os, target.os) &&
    matchesPackageConstraint(pkgJson.cpu, target.cpu)
  );
}

/**
 * BFS 遍历给定入口的生产依赖闭包。workspace 内部包穿透但不收录。
 *
 * `target` 必填且强制校验：本函数判断一个平台可选依赖是否存在，只看 `node_modules` 里
 * 有没有对应目录，所以缺了 target 就等于把「本机恰好装了哪些架构」写进产物。这里刻意
 * 不提供「不过滤」的默认值——宁可让调用点直接报错，也不给出一条能静默恢复机器相关
 * 行为的路径。
 */
function collectClosure(entryDirs, target) {
  for (const axis of ["os", "cpu"]) {
    if (typeof target?.[axis] !== "string" || target[axis].length === 0) {
      throw new Error(
        `collectClosure() requires an explicit target.${axis}: license notices would otherwise depend on the generating machine`,
      );
    }
  }
  const collected = new Map(); // key: name@version
  const visitedDirs = new Set();
  const missing = new Set();
  const excluded = new Map();
  const queue = [...entryDirs];

  while (queue.length) {
    const pkgDir = queue.shift();
    if (visitedDirs.has(pkgDir)) continue;
    visitedDirs.add(pkgDir);

    const pkgJson = readJson(path.join(pkgDir, "package.json"));
    const deps = new Map();
    for (const depName of Object.keys(pkgJson.dependencies || {})) {
      deps.set(depName, { optional: false });
    }
    for (const depName of Object.keys(pkgJson.optionalDependencies || {})) {
      deps.set(depName, { optional: true });
    }

    for (const [depName, depMeta] of deps) {
      const depDir = resolvePkgDir(depName, pkgDir);
      if (!depDir) {
        const label = `${depName} (from ${pkgJson.name})`;
        if (depMeta.optional) missing.add(label);
        else
          throw new Error(
            `required production dependency is not installed: ${label}`,
          );
        continue;
      }
      const depJson = readJson(path.join(depDir, "package.json"));
      if (!matchesTarget(depJson, target)) continue;
      const internalSourceDir = PROJECT_PACKAGE_DIRS.get(depJson.name);
      const isWorkspacePkg =
        Boolean(internalSourceDir) ||
        !depDir.split(path.sep).includes("node_modules");

      if (isWorkspacePkg) {
        // 内部包:穿透其依赖,不收录自身
        const sourceDir = internalSourceDir || depDir;
        if (!visitedDirs.has(sourceDir)) queue.push(sourceDir);
        continue;
      }

      const key = `${depJson.name}@${depJson.version}`;
      if (collected.has(key)) continue;

      const forbiddenPolicy = FORBIDDEN_PACKAGE_POLICIES[depJson.name];
      if (forbiddenPolicy) {
        throw new Error(
          `forbidden production dependency: ${key} (${forbiddenPolicy.license}) — ${forbiddenPolicy.reason}`,
        );
      }

      // 带 verifiedVersion 的 override 只对核验过的那个版本生效;版本变化后
      // 回落到包自身元数据,让 license audit 重新把关。
      const rawPolicy = PACKAGE_POLICIES[depJson.name];
      const policy =
        rawPolicy?.verifiedVersion && rawPolicy.verifiedVersion !== depJson.version
          ? undefined
          : rawPolicy;
      if (policy?.category) {
        excluded.set(key, {
          ecosystem: "npm",
          name: depJson.name,
          version: depJson.version,
          license: policy.license,
          category: policy.category,
          url: repoUrl(depJson) || null,
          note: policy.note || null,
          licenseText: findLicenseFiles(depDir).licenseText,
        });
        collected.set(key, null); // 占位防重复入队遍历
        if (!visitedDirs.has(depDir)) queue.push(depDir);
        continue;
      }

      const override = policy;
      const { licenseText, noticeText } = findLicenseFiles(depDir);
      collected.set(key, {
        ecosystem: "npm",
        name: depJson.name,
        version: depJson.version,
        license: normalizeLicenseExpression(
          override?.license || licenseFieldToString(depJson.license, depJson),
        ),
        url: repoUrl(depJson) || override?.url || null,
        licenseText,
        noticeText,
      });
      if (!visitedDirs.has(depDir)) queue.push(depDir);
    }
  }

  const packages = [...collected.values()].filter(Boolean);
  packages.sort(
    (a, b) =>
      a.name.localeCompare(b.name) || a.version.localeCompare(b.version),
  );
  return {
    packages,
    missing: [...missing].sort(),
    excluded: [...excluded.values()].sort(
      (a, b) =>
        a.name.localeCompare(b.name) || a.version.localeCompare(b.version),
    ),
  };
}

function mergeClosures(...closures) {
  const packages = new Map();
  const excluded = new Map();
  const missing = new Set();
  for (const closure of closures) {
    for (const component of closure.packages) {
      packages.set(
        `${component.ecosystem}:${component.name}@${component.version}`,
        component,
      );
    }
    for (const component of closure.excluded || []) {
      excluded.set(
        `${component.ecosystem}:${component.name}@${component.version}`,
        component,
      );
    }
    for (const item of closure.missing || []) missing.add(item);
  }
  const sort = (a, b) =>
    a.ecosystem.localeCompare(b.ecosystem) ||
    a.name.localeCompare(b.name) ||
    a.version.localeCompare(b.version);
  return {
    packages: [...packages.values()].sort(sort),
    excluded: [...excluded.values()].sort(sort),
    missing: [...missing].sort(),
  };
}

/**
 * 在仓库安装目标（win32-x64，单一来源见 scripts/shared/windows-install-target.mjs）
 * 上收集闭包。
 *
 * collectClosure() 判断一个平台可选依赖是否存在，只看 `node_modules` 里有没有对应
 * 目录，所以 target 必须显式给出：缺了它，产物内容就取决于生成机器上恰好装了哪些
 * 架构。客户端只发 win32-x64，install 也只装这一组，声明的覆盖面即此。
 */
function collectInstallTargetClosure(entryDirs) {
  return collectClosure(entryDirs, WINDOWS_INSTALL_TARGET);
}

function cargoExecutable() {
  const candidate = process.env.USERPROFILE
    ? path.join(process.env.USERPROFILE, ".cargo", "bin", "cargo.exe")
    : null;
  return candidate && fs.existsSync(candidate) ? candidate : "cargo";
}

/** 收集 Windows updater 的运行时依赖闭包,跳过根包的 build/dev dependency。 */
function collectCargoClosure() {
  const raw = execFileSync(
    cargoExecutable(),
    [
      "metadata",
      "--locked",
      "--format-version",
      "1",
      "--filter-platform",
      "x86_64-pc-windows-msvc",
      "--manifest-path",
      CARGO_MANIFEST,
    ],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  ).replace(/^\uFEFF/, "");
  const metadata = JSON.parse(raw);
  const nodes = new Map(metadata.resolve.nodes.map((node) => [node.id, node]));
  const packageById = new Map(metadata.packages.map((pkg) => [pkg.id, pkg]));
  const rootId = metadata.resolve.root;
  const includedIds = new Set();
  const queue = [rootId];
  while (queue.length) {
    const id = queue.shift();
    if (includedIds.has(id)) continue;
    includedIds.add(id);
    const node = nodes.get(id);
    for (const dep of node?.deps || []) {
      const kinds = dep.dep_kinds || [];
      if (kinds.some((kind) => kind.kind === null)) queue.push(dep.pkg);
    }
  }

  const packages = [];
  for (const id of includedIds) {
    if (id === rootId) continue;
    const pkg = packageById.get(id);
    if (!pkg) continue;
    const pkgDir = path.dirname(pkg.manifest_path);
    const texts = findLicenseFiles(pkgDir);
    let licenseText = texts.licenseText;
    if (!licenseText && pkg.license_file) {
      const licensePath = path.resolve(pkgDir, pkg.license_file);
      if (fs.existsSync(licensePath)) {
        licenseText = normalizeNoticeText(fs.readFileSync(licensePath, "utf8"));
      }
    }
    packages.push({
      ecosystem: "cargo",
      name: pkg.name,
      version: pkg.version,
      license: normalizeLicenseExpression(pkg.license),
      url:
        pkg.repository ||
        pkg.homepage ||
        `https://crates.io/crates/${pkg.name}`,
      licenseText,
      noticeText: texts.noticeText,
    });
  }
  packages.sort(
    (a, b) =>
      a.name.localeCompare(b.name) || a.version.localeCompare(b.version),
  );
  return { packages, excluded: [], missing: [] };
}

// ---------------------------------------------------------------------------
// 非 npm 渠道的手工条目
// ---------------------------------------------------------------------------

const MIT_TEXT = (copyright) => `${copyright}

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.`;

function readToolVersion(tool) {
  try {
    return readJson(path.join(REPO_ROOT, "tools", tool, "latest.json")).version;
  } catch {
    return "bundled";
  }
}

function readWindowsUpdaterRuntimeVersion() {
  return readJson(
    path.join(
      REPO_ROOT,
      "apps",
      "desktop",
      "resources",
      "cindy-updater-runtime",
      "manifest.json",
    ),
  ).version;
}

function bundledComponent(component) {
  return { ecosystem: "bundled", ...component };
}

function buildProviderBrandingEntries() {
  const entries = [
    bundledComponent({
      name: "Lobe Icons SVG paths (vendored)",
      version: "5.14.0",
      license: "MIT",
      url: "https://github.com/lobehub/lobe-icons/tree/v5.14.0",
      licenseText: MIT_TEXT("MIT License\n\nCopyright (c) 2023 LobeHub"),
    }),
    bundledComponent({
      name: "LiteLLM mascot SVG path (adapted)",
      version: "adapted",
      license: "MIT",
      url: "https://github.com/BerriAI/litellm-docs/blob/main/static/img/logo.svg",
      licenseText: MIT_TEXT("MIT License\n\nCopyright (c) 2026 Berri AI"),
    }),
  ];
  return entries.sort(
    (a, b) =>
      (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) ||
      (a.url < b.url ? -1 : a.url > b.url ? 1 : 0),
  );
}

function readBundledLicense(relativePath) {
  return normalizeNoticeText(
    fs.readFileSync(path.join(REPO_ROOT, relativePath), "utf8"),
  );
}

/**
 * Windows x64 桌面分发的非 npm 组件声明（含安装包内资产与运行时受管下载资产）。
 *
 * @param sharpPackageName 安装目标对应的 sharp 预编译包名。该包的 README 与
 *   versions.json 是 per-arch 的(见下方 sharp 段)，所以必须用安装目标的那一个包，
 *   不能拿别的架构顶上。
 */
function buildDesktopCommonEntries(apacheText, sharpPackageName) {
  const entries = [];

  // ripgrep — 随包分发的搜索二进制
  entries.push(
    bundledComponent({
      name: "ripgrep (bundled binary)",
      version: readToolVersion("ripgrep"),
      license: "MIT OR Unlicense",
      url: "https://github.com/BurntSushi/ripgrep",
      licenseText: MIT_TEXT(
        "The MIT License (MIT)\n\nCopyright (c) 2015 Andrew Gallant",
      ),
    }),
  );

  // OpenAI Codex CLI — 运行时从 CDN 下载到 userData，不进入安装包
  entries.push(
    bundledComponent({
      name: "OpenAI Codex CLI (runtime-downloaded binary)",
      version: readToolVersion("codex"),
      license: "Apache-2.0",
      url: "https://github.com/openai/codex",
      licenseText:
        (apacheText ||
          "Apache License 2.0 — full text: https://www.apache.org/licenses/LICENSE-2.0") +
        "\n\nCopyright (c) OpenAI",
    }),
  );

  // Electron(devDependency 但二进制随包分发)
  let electronVersion = "bundled";
  let electronLicense = null;
  const electronDir = resolvePkgDir("electron", DESKTOP_DIR);
  if (electronDir) {
    electronVersion = readJson(path.join(electronDir, "package.json")).version;
    electronLicense = findLicenseFiles(electronDir).licenseText;
  }
  entries.push(
    bundledComponent({
      name: "Electron (bundled runtime)",
      version: electronVersion,
      license: "MIT",
      url: "https://github.com/electron/electron",
      licenseText:
        (electronLicense ||
          MIT_TEXT(
            "Copyright (c) Electron contributors\nCopyright (c) 2013-2020 GitHub Inc.",
          )) +
        "\n\nElectron 自身捆绑了 Chromium、Node.js、V8 等组件,其完整许可证集合\n" +
        "(LICENSES.chromium.html)由 Electron 打包流程自动包含在应用安装目录中。",
    }),
  );

  // TapDB SDK — vendored 进仓库的统计 SDK
  try {
    const tapdbLicense = normalizeNoticeText(
      fs.readFileSync(
        path.join(DESKTOP_DIR, "src", "renderer", "vendor", "tapdb", "LICENSE"),
        "utf8",
      ),
    );
    entries.push(
      bundledComponent({
        name: "TapDB SDK (vendored)",
        version: "vendored",
        license: "Apache-2.0",
        url: "https://www.taptap.cn/developer",
        licenseText: tapdbLicense,
      }),
    );
  } catch {
    /* vendored 目录被移除时自动跳过 */
  }

  // drawio viewer — vendored 进仓库的 .drawio 文件预览脚本(renderer 资源随包分发)
  try {
    const drawioDir = path.join(DESKTOP_DIR, "src", "renderer", "vendor", "drawio");
    const drawioLicense = normalizeNoticeText(
      fs.readFileSync(path.join(drawioDir, "LICENSE"), "utf8"),
    );
    const drawioVersion =
      /VERSION:"([\d.]+)"/.exec(
        fs.readFileSync(path.join(drawioDir, "viewer-static.min.js"), "utf8"),
      )?.[1] || "vendored";
    entries.push(
      bundledComponent({
        name: "drawio viewer (vendored)",
        version: drawioVersion,
        license: "Apache-2.0",
        url: "https://github.com/jgraph/drawio",
        licenseText:
          drawioLicense +
          "\n\nOnly the viewer JavaScript (viewer-static.min.js) is redistributed. " +
          "Upstream icon sets / stencils / templates carry an additional no-Atlassian-use " +
          "restriction; none of those assets are redistributed by this product.",
      }),
    );
  } catch {
    /* vendored 目录被移除时自动跳过 */
  }

  // sqlite-vec — 以原生动态库随 Windows 桌面安装包分发。
  entries.push(
    bundledComponent({
      name: "sqlite-vec (bundled native extension)",
      version: fs
        .readFileSync(
          path.join(DESKTOP_DIR, "native", "sqlite-vec", "VERSION"),
          "utf8",
        )
        .trim(),
      license: "MIT",
      url: "https://github.com/asg017/sqlite-vec/tree/v0.1.9",
      licenseText: readBundledLicense("apps/desktop/native/sqlite-vec/LICENSE"),
    }),
  );

  // sharp 预编译包内含多种第三方动态库;保留包自带清单和精确版本表。
  // README 与 versions.json 都是 per-arch 的,必须读安装目标那一个包,否则声明里
  // 会写着别的架构的描述。
  const sharpDir = resolvePkgDir(sharpPackageName, DESKTOP_DIR);
  if (!sharpDir)
    throw new Error(
      `sharp platform package is not installed: ${sharpPackageName}`,
    );
  const sharpJson = readJson(path.join(sharpDir, "package.json"));
  const sharpVersions = readJson(path.join(sharpDir, "versions.json"));
  const sharpLicensingReadme = normalizeNoticeText(
    fs.readFileSync(path.join(sharpDir, "README.md"), "utf8"),
  );
  entries.push(
    bundledComponent({
      name: `${sharpPackageName} embedded native libraries`,
      version: sharpJson.version,
      license: "LicenseRef-Sharp-Third-Party-Licenses",
      url: `https://github.com/lovell/sharp-libvips/tree/v${sharpPackageName.includes("libvips") ? sharpJson.version : "1.2.4"}`,
      licenseText:
        `${sharpLicensingReadme}\n\nExact bundled library versions:\n${JSON.stringify(sharpVersions, null, 2)}\n\n` +
        "Corresponding build recipes and pinned upstream source locations are available at the exact sharp-libvips tag above. " +
        `The bundled libvips version is ${sharpVersions.vips}.`,
    }),
  );

  // SQLite — better-sqlite3 静态编译进 native addon
  entries.push(
    bundledComponent({
      name: "SQLite (compiled into better-sqlite3)",
      version: "see better-sqlite3 package version above",
      license: "LicenseRef-Public-Domain",
      url: "https://sqlite.org",
      licenseText:
        "SQLite is in the public domain. See https://sqlite.org/copyright.html",
    }),
  );

  // vendored 上游源码不作为独立 npm 包出现,需显式声明。
  // (lark-openapi-mcp vendored 源已于 2026-07-22 随飞书 OpenAPI 工具链整体迁出
  // 本仓,改由独立插件包分发,不再随桌面包分发,故其声明从此处移除。)
  entries.push(
    bundledComponent({
      name: "openclaw fs-safe sources (vendored)",
      version: "vendored",
      license: "MIT",
      url: "https://github.com/openclaw/openclaw",
      licenseText: readBundledLicense(
        "packages/browser-control-runtime/src/_generated/vendor/fs-safe/LICENSE",
      ),
    }),
  );

  // Workspace packages are skipped by npm closure discovery; the adapted
  // OpenCLI recipes are bundled into Desktop main.
  const opencli = readJson(path.join(REPO_ROOT, "packages/opencli-vendor/UPSTREAM.json"));
  entries.push(
    bundledComponent({
      name: "OpenCLI browser recipes (adapted)",
      version: opencli.revision,
      license: "Apache-2.0",
      url: `${opencli.repository}/tree/${opencli.revision}`,
      licenseText: readBundledLicense("packages/opencli-vendor/LICENSE"),
    }),
  );

  // Tencent's public iLink client is the pinned protocol reference for the
  // Cindy-owned, host-agnostic implementation under packages/wechat-ilink.
  entries.push(
    bundledComponent({
      name: "Tencent openclaw-weixin protocol sources (adapted)",
      version: "2.4.6",
      license: "MIT",
      url: "https://github.com/Tencent/openclaw-weixin/tree/v2.4.6",
      licenseText: readBundledLicense(
        "packages/wechat-ilink/LICENSE.tencent-openclaw-weixin",
      ),
    }),
  );

  // ProviderLogoMark 使用的上游 SVG path 随桌面端分发。
  entries.push(...buildProviderBrandingEntries());

  return entries;
}

// ---------------------------------------------------------------------------
// 输出
// ---------------------------------------------------------------------------

function buildOutput({
  packages,
  manualEntries,
  productName,
  description,
  coverageNotes = [],
}) {
  const lines = [];
  const push = (s = "") => lines.push(s);

  push("=".repeat(78));
  push("THIRD-PARTY SOFTWARE NOTICES AND INFORMATION");
  push(productName);
  push("=".repeat(78));
  push();
  for (const line of description) push(line);
  push();
  push("本文件由 scripts/generate-third-party-notices.mjs 自动生成,请勿手改;");
  push("依赖变更后运行 `bun run licenses:generate` 重新生成。");
  push();
  push("我们感谢所有开源作者与维护者。");
  push("We are grateful to all open source authors and maintainers.");
  push();
  if (coverageNotes.length) {
    push("-".repeat(78));
    push("SCOPE NOTES:");
    for (const note of coverageNotes) push(`  - ${note}`);
    push();
  }
  push(
    "受限或专有第三方组件不列入开源包数量,另见配套的 THIRD-PARTY-RESTRICTED.txt。",
  );
  push(
    "Restricted or proprietary components are disclosed in the companion file.",
  );
  push();

  // —— Section 1: 非 npm 组件 ——
  push("=".repeat(78));
  push("SECTION 1: Non-npm components");
  push("=".repeat(78));
  for (const e of manualEntries) {
    const versionSuffix = `(${e.version})`;
    const heading = e.name.endsWith(versionSuffix)
      ? e.name
      : `${e.name} ${e.version}`;
    push();
    push("-".repeat(78));
    push(heading);
    push(`License: ${e.license}`);
    if (e.url) push(`Source: ${e.url}`);
    push("-".repeat(78));
    push(e.licenseText);
  }
  push();

  let section = 2;
  for (const ecosystem of ["npm", "cargo"]) {
    const selected = packages.filter(
      (component) => component.ecosystem === ecosystem,
    );
    if (!selected.length) continue;
    push("=".repeat(78));
    push(
      `SECTION ${section}: ${ecosystem} packages (${selected.length} packages)`,
    );
    push("=".repeat(78));
    push();
    for (const p of selected) {
      push(
        `- ${p.name}@${p.version} — ${p.license}${p.url ? ` — ${p.url}` : ""}`,
      );
    }
    push();
    section += 1;
  }

  // —— 许可证文本(按相同文本归组去重) ——
  push("=".repeat(78));
  push(`SECTION ${section}: Package license texts`);
  push("=".repeat(78));
  push();
  push("下面每段许可证文本前列出适用的包。无独立 LICENSE 文件的包以其");
  push("包元数据声明的 SPDX 标识为准(见前述 package sections)。");
  push();

  const textGroups = new Map(); // text -> [pkg labels]
  const noTextPkgs = [];
  for (const p of packages) {
    if (p.licenseText) {
      const arr = textGroups.get(p.licenseText) || [];
      arr.push(`${p.ecosystem}:${p.name}@${p.version}`);
      textGroups.set(p.licenseText, arr);
    } else {
      noTextPkgs.push(`${p.ecosystem}:${p.name}@${p.version} (${p.license})`);
    }
    if (p.noticeText) {
      const key = `NOTICE for ${p.ecosystem}:${p.name}@${p.version}:\n\n${p.noticeText}`;
      if (!textGroups.has(key))
        textGroups.set(key, [`${p.ecosystem}:${p.name}@${p.version} (NOTICE)`]);
    }
  }

  let idx = 0;
  for (const [text, pkgs] of textGroups) {
    idx += 1;
    push("-".repeat(78));
    push(`[${idx}] Applies to: ${pkgs.join(", ")}`);
    push("-".repeat(78));
    push(text);
    push();
  }

  if (noTextPkgs.length) {
    push("-".repeat(78));
    push(
      "Packages without a standalone license file (license per package.json):",
    );
    push("-".repeat(78));
    for (const p of noTextPkgs) push(`- ${p}`);
    push();
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

function componentKey(component) {
  return `${component.ecosystem}:${component.name}@${component.version}`;
}

function mergeComponents(...groups) {
  const result = new Map();
  for (const group of groups) {
    for (const component of group)
      result.set(componentKey(component), component);
  }
  return [...result.values()].sort(
    (a, b) =>
      a.ecosystem.localeCompare(b.ecosystem) ||
      a.name.localeCompare(b.name) ||
      a.version.localeCompare(b.version),
  );
}

function buildRestrictedOutput(
  components,
  productName = "Cindy project distributions",
) {
  const lines = [
    "=".repeat(78),
    "RESTRICTED AND PROPRIETARY THIRD-PARTY COMPONENTS",
    productName,
    "=".repeat(78),
    "",
    "本文件单列不是开放源代码许可的第三方组件;它们不计入开源包数量。",
    "This file separately discloses components not distributed under open-source licenses.",
    "",
  ];
  if (components.length === 0) {
    lines.push(
      "No restricted or proprietary components are declared for this artifact.",
      "",
    );
  }
  for (const component of components) {
    lines.push("-".repeat(78));
    lines.push(`${component.name}@${component.version}`);
    lines.push(`Category: ${component.category}`);
    lines.push(`License: ${component.license}`);
    if (component.url) lines.push(`Source: ${component.url}`);
    if (component.note) lines.push(`Compliance note: ${component.note}`);
    if (component.licenseText) {
      lines.push("-".repeat(78));
      lines.push(component.licenseText);
    }
    lines.push("");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

function purlFor(component) {
  if (component.ecosystem === "cargo") {
    return `pkg:cargo/${encodeURIComponent(component.name)}@${encodeURIComponent(component.version)}`;
  }
  if (component.ecosystem === "npm") {
    const name = component.name.startsWith("@")
      ? component.name.replaceAll("@", "%40")
      : encodeURIComponent(component.name);
    return `pkg:npm/${name}@${encodeURIComponent(component.version)}`;
  }
  return null;
}

function stableCreationTime() {
  try {
    const value = execFileSync(
      "git",
      [
        "log",
        "-1",
        "--format=%cI",
        "--",
        "bun.lock",
        path.relative(REPO_ROOT, CARGO_MANIFEST),
      ],
      { cwd: REPO_ROOT, encoding: "utf8" },
    ).trim();
    if (value) return new Date(value).toISOString().replace(".000Z", "Z");
  } catch {
    // 仅非 git 源码包会走固定 fallback,避免生成结果随机器时间漂移。
  }
  return "1970-01-01T00:00:00Z";
}

function buildSpdxDocument(artifact, components) {
  const sorted = mergeComponents(components);
  const digest = createHash("sha256")
    .update(sorted.map(componentKey).join("\n"))
    .digest("hex");
  const packages = sorted.map((component) => {
    const id = `SPDXRef-Package-${createHash("sha256").update(componentKey(component)).digest("hex").slice(0, 16)}`;
    const purl = purlFor(component);
    return {
      name: component.name,
      SPDXID: id,
      versionInfo: component.version,
      downloadLocation: /^https?:\/\//.test(component.url || "")
        ? component.url
        : "NOASSERTION",
      filesAnalyzed: false,
      licenseConcluded: component.license,
      licenseDeclared: component.license,
      copyrightText: "NOASSERTION",
      ...(purl
        ? {
            externalRefs: [
              {
                referenceCategory: "PACKAGE-MANAGER",
                referenceType: "purl",
                referenceLocator: purl,
              },
            ],
          }
        : {}),
    };
  });
  // licenseId -> (componentKey -> licenseText)。必须按组件分别留存,不能先到先得:
  // SPDX 的 hasExtractedLicensingInfos 对一个 licenseId 只存一份 extractedText,
  // 而同一个 LicenseRef 会被多个组件共用。只留其中一份,另一个组件就会引用到
  // 不属于它的说明和版本表。
  const licenseRefs = new Map();
  for (const component of sorted) {
    for (const match of component.license.matchAll(
      /LicenseRef-[A-Za-z0-9.-]+/g,
    )) {
      if (!licenseRefs.has(match[0])) licenseRefs.set(match[0], new Map());
      licenseRefs
        .get(match[0])
        .set(
          componentKey(component),
          component.licenseText || "No standalone license text available.",
        );
    }
  }
  return {
    spdxVersion: "SPDX-2.3",
    dataLicense: "CC0-1.0",
    SPDXID: "SPDXRef-DOCUMENT",
    name: `cindy-${artifact}`,
    documentNamespace: `https://cindy.app/spdx/${artifact}/${digest}`,
    creationInfo: {
      created: stableCreationTime(),
      creators: ["Tool: scripts/generate-third-party-notices.mjs"],
    },
    packages,
    relationships: packages.map((pkg) => ({
      spdxElementId: "SPDXRef-DOCUMENT",
      relationshipType: "DESCRIBES",
      relatedSpdxElement: pkg.SPDXID,
    })),
    ...(licenseRefs.size
      ? {
          hasExtractedLicensingInfos: [...licenseRefs].map(
            ([licenseId, textsByComponent]) => ({
              licenseId,
              // 独占该 licenseId 的组件保持原样输出(不给单组件产物引入无谓的
              // 格式变化);多组件共用时按组件加标题分段,让每个 package
              // 条目都能在文本里找到属于自己的那段。
              extractedText:
                textsByComponent.size === 1
                  ? [...textsByComponent.values()][0]
                  : [...textsByComponent]
                      .map(([key, text]) => `### ${key}\n\n${text}`)
                      .join(`\n\n${"-".repeat(72)}\n\n`),
            }),
          ),
        }
      : {}),
  };
}

function auditArtifact(label, closure, manualEntries) {
  const components = [...closure.packages, ...manualEntries];
  const invalid = components.filter((component) =>
    /^(UNKNOWN|UNLICENSED|SEE LICENSE|NOASSERTION)$/i.test(component.license),
  );
  const strongCopyleft = components.filter(
    (component) =>
      /(?:^|[^L])GPL|AGPL|SSPL/i.test(component.license) &&
      !/LicenseRef-/.test(component.license),
  );
  const malformed = components.filter((component) => {
    try {
      parseSpdxExpression(component.license);
      return false;
    } catch {
      return true;
    }
  });
  if (invalid.length || strongCopyleft.length || malformed.length) {
    const lines = [`license audit failed for ${label}`];
    for (const component of invalid)
      lines.push(
        `  invalid: ${componentKey(component)} (${component.license})`,
      );
    for (const component of strongCopyleft)
      lines.push(
        `  strong copyleft: ${componentKey(component)} (${component.license})`,
      );
    for (const component of malformed)
      lines.push(
        `  malformed SPDX: ${componentKey(component)} (${component.license})`,
      );
    throw new Error(lines.join("\n"));
  }
  console.log(
    `${label}: ${closure.packages.length} package dependencies + ${manualEntries.length} non-npm components`,
  );
}

function assertTrackedBinariesRegistered() {
  const binaryExtensions = new Set([
    ".exe",
    ".dll",
    ".dylib",
    ".so",
    ".aar",
    ".jar",
    ".wasm",
    ".ttf",
    ".otf",
    ".woff",
    ".woff2",
  ]);
  // cindy-updater.exe 不在列:它已不入仓(Windows 打包时现场 cargo build 生成,
  // 见 .gitignore)。若有人绕过 ignore 把它提交回来,这里会主动拦下要求登记。
  const registeredPrefixes = ["apps/desktop/native/sqlite-vec/"];
  // Windows updater 内置 VC++ Runtime 按精确文件登记(披露条目见
  // restrictedManualEntries):目录内新增其它二进制时这里会重新拦下要求补披露。
  const registeredFiles = new Set([
    "apps/desktop/resources/cindy-updater-runtime/vcruntime140.dll",
    "apps/desktop/resources/cindy-updater-runtime/vcruntime140_1.dll",
  ]);
  const files = execFileSync("git", ["ls-files", "-z"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  })
    .split("\0")
    .filter(Boolean);
  const unregistered = files.filter(
    (file) =>
      binaryExtensions.has(path.extname(file).toLowerCase()) &&
      !registeredFiles.has(file) &&
      !registeredPrefixes.some((prefix) => file.startsWith(prefix)),
  );
  if (unregistered.length) {
    throw new Error(
      `tracked binary assets need license registration:\n${unregistered.join("\n")}`,
    );
  }
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

assertTrackedBinariesRegistered();
if (!fs.existsSync(path.join(path.dirname(CARGO_MANIFEST), "Cargo.lock"))) {
  throw new Error(
    "cindy-updater Cargo.lock is required for deterministic license generation",
  );
}

// macOS 验收包按实际安装的 arm64 依赖生成声明，不需要 Windows updater 的 Rust 闭包。
if (process.argv[2] === "--macos-arm64") {
  const resourceDir = process.argv[3];
  if (!resourceDir || !fs.statSync(resourceDir).isDirectory()) {
    throw new Error("--macos-arm64 requires a packaged Resources directory");
  }
  const closure = collectClosure([DESKTOP_DIR], { os: "darwin", cpu: "arm64" });
  const apacheText = closure.packages.find(
    (component) => component.license === "Apache-2.0" &&
      component.licenseText?.includes("Version 2.0, January 2004"),
  )?.licenseText || "Apache License 2.0: https://www.apache.org/licenses/LICENSE-2.0";
  const manualEntries = buildDesktopCommonEntries(apacheText, "@img/sharp-libvips-darwin-arm64");
  const productName = "Kwork desktop application (macOS arm64)";
  auditArtifact("desktop-macos-arm64", closure, manualEntries);
  fs.writeFileSync(path.join(resourceDir, "THIRD-PARTY-NOTICES.txt"), buildOutput({
    packages: closure.packages,
    manualEntries,
    productName,
    description: ["macOS arm64 桌面验收包的第三方开源组件声明。"],
  }));
  fs.writeFileSync(path.join(resourceDir, "THIRD-PARTY-RESTRICTED.txt"),
    buildRestrictedOutput(closure.excluded, productName));
  fs.writeFileSync(path.join(resourceDir, "THIRD-PARTY-SBOM.spdx.json"),
    JSON.stringify(buildSpdxDocument("desktop-macos-arm64",
      mergeComponents(closure.packages, manualEntries)), null, 2) + "\n");
  process.exit(0);
}

const projectNpm = collectInstallTargetClosure([
  REPO_ROOT,
  ...discoverWorkspaceDirs(),
]);
const desktopNpm = collectClosure([DESKTOP_DIR], WINDOWS_INSTALL_TARGET);
const cargoClosure = collectCargoClosure();

const apacheText =
  projectNpm.packages.find(
    (component) =>
      component.license === "Apache-2.0" &&
      component.licenseText?.includes("Version 2.0, January 2004"),
  )?.licenseText ||
  "Apache License 2.0: https://www.apache.org/licenses/LICENSE-2.0";

const desktopProductName = "Cindy desktop application — Windows x64";
const desktopDescription = ["Windows x64 桌面安装包的第三方开源组件声明。"];
const desktopNotes = ["包含 Rust/Tauri updater 运行时 crate 闭包。"];
const desktopClosure = mergeClosures(desktopNpm, cargoClosure);
const desktopManual = buildDesktopCommonEntries(
  apacheText,
  "@img/sharp-win32-x64",
);

auditArtifact("desktop-win", desktopClosure, desktopManual);

const projectClosure = mergeClosures(projectNpm, desktopClosure);
auditArtifact("project-aggregate", projectClosure, desktopManual);

const restrictedManualEntries = [
  {
    ecosystem: "bundled",
    name: "Microsoft Visual C++ Runtime (Windows updater app-local DLLs)",
    version: readWindowsUpdaterRuntimeVersion(),
    license: "LicenseRef-Microsoft-Visual-Studio-Distributable-Code",
    category: "proprietary",
    url: "https://learn.microsoft.com/en-us/visualstudio/releases/2022/redistribution",
    note: "Bundled only with the Windows x64 updater; not covered by Cindy's Apache-2.0 license. Exact Microsoft source, hashes, sizes and signer identities are recorded in apps/desktop/resources/cindy-updater-runtime/manifest.json.",
    artifacts: ["desktop-win"],
  },
  {
    ecosystem: "bundled",
    name: "Claude Code CLI",
    version: readToolVersion("claude"),
    license: "LicenseRef-Anthropic-Commercial-Terms",
    category: "proprietary",
    url: "https://www.anthropic.com/legal/commercial-terms",
  },
];

const desktopRestricted = mergeComponents(
  desktopClosure.excluded,
  restrictedManualEntries,
);
const restricted = mergeComponents(
  projectClosure.excluded,
  desktopRestricted,
);

fs.mkdirSync(SBOM_DIR, { recursive: true });
const desktopSbomComponents = mergeComponents(
  desktopClosure.packages,
  desktopManual,
);
const outputs = [
  [
    path.join(NOTICES_DIR, "desktop-win.txt"),
    buildOutput({
      packages: desktopClosure.packages,
      manualEntries: desktopManual,
      productName: desktopProductName,
      description: desktopDescription,
      coverageNotes: desktopNotes,
    }),
  ],
  [
    path.join(SBOM_DIR, "desktop-win.spdx.json"),
    `${JSON.stringify(
      buildSpdxDocument("desktop-win", desktopSbomComponents),
      null,
      2,
    )}\n`,
  ],
  [
    path.join(NOTICES_DIR, "desktop-win-restricted.txt"),
    buildRestrictedOutput(desktopRestricted, desktopProductName),
  ],
  [
    path.join(NOTICES_DIR, "THIRD-PARTY-NOTICES.txt"),
    buildOutput({
      packages: projectClosure.packages,
      manualEntries: desktopManual,
      productName: "Cindy project aggregate",
      description: ["全工程第三方开源组件聚合声明。"],
      coverageNotes: [
        "桌面产物精确范围见 docs/legal/notices/desktop-win.txt;受限组件见独立清单。",
      ],
    }),
  ],
  [
    path.join(DESKTOP_DIR, "resources", "THIRD-PARTY-NOTICES.txt"),
    buildOutput({
      packages: desktopClosure.packages,
      manualEntries: desktopManual,
      productName: desktopProductName,
      description: desktopDescription,
      coverageNotes: desktopNotes,
    }),
  ],
  [
    path.join(NOTICES_DIR, "THIRD-PARTY-RESTRICTED.txt"),
    buildRestrictedOutput(restricted),
  ],
  [
    path.join(DESKTOP_DIR, "resources", "THIRD-PARTY-RESTRICTED.txt"),
    buildRestrictedOutput(desktopRestricted, desktopProductName),
  ],
];

for (const [target, output] of outputs) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, output, "utf8");
  console.log(
    `written: ${path.relative(REPO_ROOT, target)} (${(output.length / 1024).toFixed(0)} KB)`,
  );
}

console.log(`restricted/proprietary components: ${restricted.length}`);
