import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
	FOREIGN_PACKAGE_MANAGER_CONFIG_FILES,
	PACKAGE_MANAGER_ALLOWLIST,
	PACKAGE_MANAGER_INVOCATION,
	findForeignConfigReferenceException,
	findPackageManagerException,
	globToRegExp,
} from "../shared/package-manager-allowlist.mjs";

// 客户端正式发 Windows x64，另按需构建 Linux x64 和 macOS arm64 验收包。JS/TS 包管理统一用 Bun。
// 这份契约测试把这两条钉成机器门禁：锁文件唯一、安装目标唯一、打包入口不经过
// npm runner、活跃命令里不出现真实的本仓包管理调用。
//
// 例外是**有理由的语义保留**，出处唯一：scripts/shared/package-manager-allowlist.mjs
// （npm 作为生态/registry 名词、给用户的外部项目装依赖、第三方 CLI 引导、安全规则文本、
// 命令解析与测试夹具、面向任意第三方仓库的通用探测）。清单里每条都要写理由，
// 新增一处未登记就红，登记了却命中不到也红。

const ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));

function gitLsFiles() {
	// cwd 是 client/，git 输出的路径相对当前目录（client/ 之外的会带 ../）；统一
	// 归一化成相对 client/ 的路径，跨目录断言才写得稳。
	return execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" })
		.split(/\r?\n/)
		.filter(Boolean)
		.map((file) => file.replace(/^client\//, ""));
}

function read(relativePath) {
	return fs.readFileSync(path.join(ROOT, relativePath), "utf8");
}

function readJson(relativePath) {
	return JSON.parse(read(relativePath));
}

test("the Admin UI build output stays committable", () => {
	// server/control-plane/frontend 的构建产物用内容哈希文件名，重建后是新文件名。
	// ignore 规则只作用于**未跟踪**文件，所以真正的隐患不是已入仓的那几个文件
	//（它们在 index 里，照样改得动），而是重建出的新文件名会被静默吞掉、
	// 提交时看不见，仓库里就只剩旧产物。这里拿一个不存在的新文件名探规则。
	const repoRoot = path.resolve(ROOT, "..");
	const assetsDir = "server/control-plane/awb_cp/static/admin/assets";
	const trackedAssets = execFileSync("git", ["ls-files", "--", assetsDir], {
		cwd: repoRoot,
		encoding: "utf8",
	})
		.split(/\r?\n/)
		.filter(Boolean);
	assert.ok(trackedAssets.length > 0, `${assetsDir} 的构建产物应当在版本控制里`);

	const probe = `${assetsDir}/index-XXXXXXXXXXXXXXXX.js`;
	const result = spawnSync("git", ["check-ignore", "--no-index", "--stdin"], {
		cwd: repoRoot,
		encoding: "utf8",
		input: probe,
	});
	// 退出码有语义：0 = 命中了 ignore 规则，1 = 一条都没命中（正是我们要的），
	// 128 = 用法/仓库错误。
	assert.notEqual(result.status, 128, `git check-ignore 用法错误：${result.stderr}`);
	assert.equal(
		result.status,
		1,
		`重建出的 Admin UI 产物会被 ignore 规则吞掉（${probe} 命中 ${(result.stdout ?? "").trim()}），`
			+ "提交时看不见新文件、仓库里只剩旧产物",
	);
});

test("bun is the only JS package manager lockfile in the tree", () => {
	const tracked = gitLsFiles();
	const foreign = tracked.filter((file) =>
		/(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock|pnpm-workspace\.yaml|\.npmrc)$/.test(file),
	);
	assert.deepEqual(foreign, [], "旧包管理器的 lock/config 不得回到仓库里");

	const bunLocks = tracked.filter((file) => file.endsWith("bun.lock")).sort();
	assert.deepEqual(
		bunLocks,
		["apps/desktop/cindy-updater/bun.lock", "bun.lock"],
		"只有这三个 bun lock，新增/删除要同时改这份清单",
	);
});

test("the client workspace manifest declares bun and no retired platform package", () => {
	const rootPackage = readJson("package.json");
	assert.match(rootPackage.packageManager, /^bun@\d+\.\d+\.\d+$/);
	assert.equal(rootPackage.scripts["install:deps"], "node scripts/bun-install.mjs");
	assert.deepEqual(rootPackage.workspaces, ["apps/desktop", "packages/*"]);
	assert.ok(
		!JSON.stringify(rootPackage.workspaces).includes("ios-simulator"),
		"退役平台不得留在 workspace 声明里",
	);
	// bun 不认识「版本限定 / 嵌套」的 override 键（形如 `pkg@^1.0.0` 或
	// `pkg@^1 > pkg2`），写了不报错也不生效——是静默无效的假约束。安全底线改由
	// 下一条测试按 lockfile 实际解析版本守。
	const qualifiedOverrides = Object.keys(rootPackage.overrides).filter((key) => {
		const at = key.indexOf("@", 1);
		return at !== -1 || /[<>]/.test(key);
	});
	assert.deepEqual(qualifiedOverrides, [], "bun 不支持版本限定 / 嵌套的 override 键");

	const desktopPackage = readJson("apps/desktop/package.json");
	assert.ok(
		!Object.keys(desktopPackage.dependencies).includes("@cindy/ios-simulator-runtime"),
		"iOS Simulator runtime 不得留在 workspace 依赖里",
	);
	for (const retired of ["@electron-forge/maker-deb", "@electron-forge/maker-zip"]) {
		assert.ok(
			!Object.keys(desktopPackage.devDependencies).includes(retired),
			`${retired} 只服务已退役平台`,
		);
	}
	for (const [name, command] of Object.entries(desktopPackage.scripts)) {
		assert.doesNotMatch(
			command,
			/\b(pnpm|npm|npx|corepack)\b/,
			`apps/desktop 的 ${name} 不得经过 npm runner`,
		);
	}
});

test("install:deps targets exactly win32/x64 on Windows and keeps the lockfile frozen", async () => {
	const installTarget = read("scripts/shared/windows-install-target.mjs");
	assert.match(
		installTarget,
		/WINDOWS_INSTALL_TARGET\s*=\s*\{\s*os:\s*"win32",\s*cpu:\s*"x64",?\s*\}/,
		"发行目标只有 win32-x64 一个，不得出现跨平台矩阵",
	);

	const { installTargetArgs } = await import("../shared/windows-install-target.mjs");
	assert.deepEqual(installTargetArgs("win32"), ["--os=win32", "--cpu=x64"]);
	// Linux 开发工作区只跑类型检查和单测：装宿主平台，不带任何 --os / --cpu
	assert.deepEqual(installTargetArgs("linux"), ["--ignore-scripts"]);
	assert.deepEqual(installTargetArgs("darwin"), []);

	const wrapper = read("scripts/bun-install.mjs");
	assert.match(wrapper, /--frozen-lockfile/);
	assert.match(wrapper, /installTargetArgs\(\)/);
});

test("every npm/pnpm/npx/corepack mention is an allowlisted, justified exception", () => {
	// 全仓扫描，不是一份手写文件清单——手写清单当年漏掉了 docs/release/发版说明.md
	// 和 packages/browser-control-runtime/upstream/MAINTAINING.md，门禁全绿而命令
	// 早就跑不起来。例外集中在 scripts/shared/package-manager-allowlist.mjs，
	// 每条必须带理由；命中而未登记 → 红，登记了却一条都不命中 → 也红（防清单腐烂）。
	const repoRoot = path.resolve(ROOT, "..");
	const files = execFileSync("git", ["ls-files"], { cwd: repoRoot, encoding: "utf8" })
		.split(/\r?\n/)
		.filter(Boolean)
		// 无扩展名的构建文件（Dockerfile 等）也要扫——`npm install -g bun` 就在
		// deploy/docker/Dockerfile 里，按扩展名过滤会把它整个放过去。
		.filter(
			(file) =>
				/\.(md|txt|mjs|cjs|js|ts|tsx|json|ya?ml|toml|sh|sql|py|rs)$/i.test(file) ||
				/(^|\/)(Dockerfile|Makefile|Procfile)[^/]*$/i.test(file),
		)
		.filter((file) => !file.endsWith(".lock"));

	const unregistered = [];
	const hitFiles = new Set();
	for (const file of files) {
		let text;
		try {
			text = fs.readFileSync(path.join(repoRoot, file), "utf8");
		} catch {
			continue;
		}
		const hits = [...text.matchAll(PACKAGE_MANAGER_INVOCATION)].map((match) => match[0].trim());
		if (hits.length === 0) continue;
		hitFiles.add(file);
		if (!findPackageManagerException(file)) {
			unregistered.push(`${file} → ${[...new Set(hits)].slice(0, 3).join(" | ")}`);
		}
	}

	assert.deepEqual(
		unregistered,
		[],
		"这些文件出现了包管理器调用，但没登记理由。要么改成 bun / 从本仓链路拿掉，"
			+ "要么在 scripts/shared/package-manager-allowlist.mjs 里补一条带理由的例外：\n"
			+ unregistered.join("\n"),
	);

	// 清单腐烂检查：每条例外都必须还命中至少一个文件，否则就是留在那里骗人的空条目。
	const stale = PACKAGE_MANAGER_ALLOWLIST.filter(
		(entry) => ![...hitFiles].some((file) => globToRegExp(entry.pattern).test(file)),
	).map((entry) => entry.pattern);

	assert.deepEqual(stale, [], "例外清单里有条目已经命中不到任何文件，直接删掉");
});

test("nothing treats a foreign package manager's config file as this repo's marker", () => {
	// 与上一条不同的失败方式：`pnpm-workspace.yaml` 里没有空白，写不进「包管理器调用」
	// 那条正则，所以它当年以「仓库根哨兵」的形式活了下来——extract.mjs 拿它判断
	// 「推导出的仓库根是不是本仓」，迁移后必定抛错。这类引用必须指向别人的仓库，
	// 不能指向本仓。
	const repoRoot = path.resolve(ROOT, "..");
	const files = execFileSync("git", ["ls-files"], { cwd: repoRoot, encoding: "utf8" })
		.split(/\r?\n/)
		.filter(Boolean);

	const offenders = [];
	for (const file of files) {
		let text;
		try {
			text = fs.readFileSync(path.join(repoRoot, file), "utf8");
		} catch {
			continue;
		}
		if (!FOREIGN_PACKAGE_MANAGER_CONFIG_FILES.test(text)) continue;
		if (!findForeignConfigReferenceException(file)) offenders.push(file);
	}

	assert.deepEqual(
		offenders,
		[],
		"这些文件把别的包管理器的配置文件名当成与本仓有关的东西（哨兵 / 本仓配置）。"
			+ "本仓的对应物是 bun.lock；确属「面向任意第三方仓库的通用探测」才登记例外：\n"
			+ offenders.join("\n"),
	);
});

test("the lockfile resolves the security floors that overrides cannot express", () => {
	// 这两条原本写成版本限定的 override（`js-yaml@^4.0.0` / `brace-expansion@^5.0.0`），
	// bun 静默忽略，等于没有约束。改成对 lockfile 实际解析版本的断言：
	// 版本掉回漏洞区间就红，而不是留一条看着像约束的字符串。
	const lock = read("bun.lock");
	const resolved = (name, rangePrefix) => {
		const hits = [...lock.matchAll(new RegExp(`"${name.replace(/[/@]/g, "\\$&")}@(\\d+\\.\\d+\\.\\d+)"`, "g"))]
			.map((match) => match[1])
			.filter((version) => version.startsWith(rangePrefix));
		assert.ok(hits.length, `${name}@${rangePrefix}* 必须解析到具体版本`);
		return hits.map((version) => version.split(".").map(Number));
	};
	const atLeast = (version, floor) => {
		for (let i = 0; i < floor.length; i++) {
			if (version[i] > floor[i]) return true;
			if (version[i] < floor[i]) return false;
		}
		return true;
	};

	for (const [name, rangePrefix, floor] of [
		["js-yaml", "4.", [4, 3, 0]],
		["brace-expansion", "5.", [5, 0, 8]],
	]) {
		for (const version of resolved(name, rangePrefix)) {
			assert.ok(
				atLeast(version, floor),
				`${name} 解析到 ${version.join(".")}，低于安全下限 ${floor.join(".")}`,
			);
		}
	}
});

test("the package target follows the host", () => {
	const packageLib = read("apps/desktop/scripts/ci/package-lib.mjs");
	assert.match(packageLib, /TARGET_PLATFORM\s*=\s*process\.platform;/);
	assert.match(packageLib, /TARGET_ARCH\s*=\s*TARGET_PLATFORM === 'darwin' \? 'arm64' : 'x64'/);
	assert.doesNotMatch(
		packageLib,
		/PLATFORM_ARCHS|SUPPORTED_PLATFORMS|debianArch/,
		"跨平台打包矩阵不得回到 package-lib",
	);

	const packageDesktop = read("apps/desktop/scripts/package-desktop.mjs");
	assert.doesNotMatch(packageDesktop, /\bnpx\b/, "打包入口不得调用 npx");
	assert.doesNotMatch(packageDesktop, /\.dmg/, "macOS 验收包走 ZIP");
	// forge 只能由 bun 解析到的本地 bin 拉起，不经 npm runner。
	assert.match(packageDesktop, /resolveBunInvocation\(\s*\/\/[^\n]*\n\s*\[\.\.\.\(TARGET_PLATFORM === 'darwin' \? \['--bun'\] : \[\]\), 'run', '--cwd'/);
	assert.match(packageDesktop, /'run', '--cwd'/);
	assert.match(packageDesktop, /'electron-forge', TARGET_PLATFORM === 'win32' \? 'make' : 'package'/);
	assert.match(packageDesktop, /TARGET_PLATFORM/);
	assert.match(packageDesktop, /TARGET_ARCH/);
	// packaged 目录名是 <appName>-<platform>-<arch>（appName 由 region 派生），
	// 不是平台键本身；写成 `out/win32-x64` 会让校验找不到刚打好的应用目录。
	const packagedDirLines = packageDesktop
		.split(/\r?\n/)
		.filter((line) => /const packagedDir = path\.join\(DESKTOP_ROOT, 'out'/.test(line));
	assert.ok(packagedDirLines.length >= 2, "打包脚本必须显式校验 packaged 目录存在");
	// Linux 分支先取 `const appName = packagedAppName(region)` 再拼，同样由 region 派生。
	const appNameFromRegion = /const appName = packagedAppName\(region\);/.test(packageDesktop);
	for (const line of packagedDirLines) {
		assert.match(
			line,
			appNameFromRegion ? /packagedAppName\(region\)|\$\{appName\}/ : /packagedAppName\(region\)/,
			`packaged 目录必须由 region 派生的应用名拼出，不能只用平台键：${line.trim()}`,
		);
	}
});

test("the forge config validates the host target and keeps the Windows maker", () => {
	const forge = read("apps/desktop/forge.config.ts");
	assert.doesNotMatch(forge, /MakerDeb|MakerZIP/, "非 Windows maker 不得留在 forge 配置里");
	assert.doesNotMatch(forge, /ios-simulator|android-platform-tools/, "退役平台资源不得留在 forge 配置里");
	assert.doesNotMatch(forge, /\bnpx\b/, "Forge 不得调用 npm runner");
	assert.match(forge, /if \(isMacTarget\) \{[\s\S]*?execFileSync\('xcrun', \[\s*'swiftc'/);
	assert.match(forge, /assertPackageTarget/);
});

test("only the product-building workflow may pin a runner", () => {
	// 「客户端 CI 只在 Windows」约束的是在哪里**构建与测试产品**。ci.yml 是唯一
	// 装依赖、跑 typecheck / 单测、出产物的工作流，它必须整个在 Windows 上。
	const workflowDir = ".github/workflows";
	const workflows = fs.readdirSync(path.join(ROOT, workflowDir)).filter((f) => f.endsWith(".yml"));
	assert.ok(workflows.includes("ci.yml"), "客户端必须保留 ci.yml 作为机器门禁");

	const productWorkflow = read(`${workflowDir}/ci.yml`);
	const runners = [...productWorkflow.matchAll(/^\s*runs-on: (\S+)$/gm)].map((m) => m[1]);
	assert.ok(runners.length > 0, "ci.yml 必须声明 runner");
	for (const runner of runners) {
		assert.equal(runner, "windows-latest", `产品门禁 ci.yml 不得跑在 ${runner} 上`);
	}
	// 只看 `runs-on:` 行本身，不看注释——注释里会提到别的 runner 名来说明为什么不用它们。
	assert.doesNotMatch(
		productWorkflow,
		/^\s*runs-on: (?!windows-latest)/m,
		"ci.yml 不得在任何 job 上换用非 Windows runner",
	);

	// 其余 workflow 一律不得构建产品：不装依赖、不跑构建命令。它们只做平台无关的
	// PR 元数据校验，跑在什么 runner 上（或是否交给上游 reusable workflow）都不
	// 影响 Windows-only 这条约束。
	for (const file of workflows) {
		if (file === "ci.yml") continue;
		const text = read(`${workflowDir}/${file}`);
		assert.doesNotMatch(
			text,
			/\b(bun|npm|pnpm|npx)\s+(install|ci|run|exec)\b/,
			`${file} 不得安装依赖或跑构建命令；真要构建产品就并进 ci.yml`,
		);
		assert.doesNotMatch(
			text,
			/--filter desktop|electron-forge|release:package/,
			`${file} 不得打包客户端`,
		);
	}
});

test("the checked-in installer notices cover Windows", () => {
	const notices = gitLsFiles().filter((file) => file.startsWith("docs/legal/notices/"));
	assert.ok(notices.length > 0, "notices 目录不得为空");
	for (const file of notices) {
		assert.doesNotMatch(
			file,
			/desktop-(macos|linux)/,
			`退役平台的 notice/SBOM 不得回到仓库：${file}`,
		);
	}
	for (const required of [
		"docs/legal/notices/desktop-win.txt",
		"docs/legal/notices/desktop-win-restricted.txt",
		"docs/legal/notices/sbom/desktop-win.spdx.json",
	]) {
		assert.ok(notices.includes(required), `缺少 Windows notice：${required}`);
	}
});

test("the tracked tree carries macOS arm64 sqlite-vec and excludes retired platform paths", () => {
	const tracked = gitLsFiles();
	assert.deepEqual(tracked.filter((file) => file.startsWith("apps/desktop/native/sqlite-vec/darwin")), [
		"apps/desktop/native/sqlite-vec/darwin-arm64/vec0.dylib",
	]);
	assert.deepEqual(tracked.filter((file) => /^apps\/desktop\/native\/.*macos-.*\.swift$/.test(file)), [
		"apps/desktop/native/agent-island/macos-agent-island-helper.swift",
		"apps/desktop/native/computer-permission-guide/macos-computer-permission-guide-helper.swift",
		"apps/desktop/native/region-gif/macos-region-gif-helper.swift",
		"apps/desktop/native/session-drag-release/macos-session-drag-release-helper.swift",
	]);
	for (const file of tracked) {
		assert.doesNotMatch(
			file,
			/^(packages\/ios-simulator-runtime|apps\/android-platform-tools-bin)\//,
			`退役平台的产品目录不得被跟踪：${file}`,
		);
		assert.doesNotMatch(
			file,
			/^apps\/desktop\/resources\/(dmg|ios-simulator)\//,
			`退役平台的打包资源不得被跟踪：${file}`,
		);
	}
});
