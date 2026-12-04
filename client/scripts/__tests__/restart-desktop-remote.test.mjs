// Modified by the Kwork project.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { clearDesktopViteCaches } from "../clear-desktop-vite-cache.mjs";
import {
	applyDesktopStartupConfigForPhase,
	commandUsesUserDataDir,
	defaultIsolatedUserDataDir,
	devEnvPrefix,
	hasIsolationIntent,
	isOfficialProductionUserDataDir,
	isRepositoryDesktopDevProcess,
	officialProductionUserDataDirs,
	resolveRestartTargetUserDataDir,
	sanitizeIsolationName,
	canonicalizeUserDataDir,
	formatDesktopStartupFailure,
	inspectSharedUserDataRegion,
	partitionDesktopDevProcesses,
	productionUserDataDir,
	readDesktopStartupStatus,
	parseWorktreePaths,
	osascriptLaunchDarwinTerminalArgs,
	shouldLaunchInSystemTerminal,
	waitForDesktopStartup,
	uiMockArgvConflictMessage,
} from "../restart-desktop-remote.mjs";
import {
	desktopWorktreesFromRepository,
	identifyDesktopProcesses,
	mergeDesktopInstanceRecords,
	parseWorktreeEntries,
} from "../desktop-whoami.mjs";
import {
	buildDesktopRestartSteps,
	runDesktopRestart,
} from "../desktop-restart-runner.mjs";

function appleScriptLines(args) {
	const lines = [];
	for (let i = 0; i < args.length - 1; i += 1) {
		if (args[i] === "-e") lines.push(args[i + 1]);
	}
	return lines;
}

// 被测脚本用 path.join / path.resolve 生成路径,分隔符随平台变(Windows 反斜杠、
// 且 path.resolve 会补盘符)。测试的合成路径也必须走同一套 path API,才能在
// macOS / Windows 上都与生产实际所见一致——硬编码 POSIX 字面量只在 *nix 成立。
const stepScript = (root, name) => path.join(root, "scripts", name);

test("macOS Terminal launch runs command before activating Terminal", () => {
	const lines = appleScriptLines(osascriptLaunchDarwinTerminalArgs("echo test"));
	const doScriptIndex = lines.indexOf("set targetTab to do script devCommand");
	const activateIndex = lines.indexOf("activate");

	assert.notEqual(doScriptIndex, -1);
	assert.notEqual(activateIndex, -1);
	assert.ok(
		doScriptIndex < activateIndex,
		"do script must run before activate to avoid Terminal creating an empty default window",
	);
});

test("desktop restart no longer depends on the retired Feishu build app id", () => {
	const source = fs.readFileSync(
		new URL("../restart-desktop-remote.mjs", import.meta.url),
		"utf8",
	);
	assert.equal(source.includes("VITE_FEISHU_APP_ID"), false);
});

test("desktop restart recognizes dev processes from sibling repository worktrees", () => {
	const mainRoot = path.resolve("/repo/cindy");
	const featureRoot = path.resolve("/repo/cindy-feature");
	const unrelatedRoot = path.resolve("/repo/unrelated");
	const worktrees = parseWorktreePaths([
		`worktree ${mainRoot}`,
		"HEAD abc123",
		"branch refs/heads/main",
		"",
		`worktree ${featureRoot}`,
		"HEAD def456",
		"branch refs/heads/carol/feature",
	].join("\n"));

	assert.deepEqual(worktrees, [mainRoot, featureRoot]);
	assert.equal(isRepositoryDesktopDevProcess({
		pid: 42,
		command: `node ${path.join(featureRoot, "node_modules/@electron-forge/cli")} electron-forge start`,
	}, worktrees, 999), true);
	assert.equal(isRepositoryDesktopDevProcess({
		pid: 43,
		command: `node ${path.join(unrelatedRoot, "node_modules/@electron-forge/cli")} electron-forge start`,
	}, worktrees, 999), false);
});

test("restart kill scope only targets the checkout that runs the script", () => {
	const ownRoot = path.resolve("/repo/cindy-feature");
	const otherRoot = path.resolve("/repo/cindy-pi-sandbox");
	const processes = [
		{ pid: 1, command: `node ${path.join(ownRoot, "node_modules/@electron-forge/cli")} start` },
		{ pid: 2, command: `${path.join(otherRoot, "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron")} .` },
		{ pid: 3, command: `node ${path.join(ownRoot, "node_modules/electron/dist")} --app-path=${path.join(ownRoot, "apps/desktop")}` },
	];

	const { targets, preserved } = partitionDesktopDevProcesses(processes, ownRoot);
	assert.deepEqual(targets.map((proc) => proc.pid), [1, 3]);
	assert.deepEqual(preserved.map((proc) => proc.pid), [2]);
});

test("userData conflict detection matches exact sandbox dirs only", () => {
	const helper =
		"/repo/cindy-pi-sandbox/node_modules/electron/dist/Electron Helper (Renderer).app/Contents/MacOS/Electron Helper (Renderer) " +
		"--type=renderer --user-data-dir=/Users/dev/Library/Application Support/Kwork-dev-pi-latest --standard-schemes=xdt-image";

	// 精确同名沙箱命中(路径含空格,值后面跟空格+下一个 flag)。
	assert.equal(
		commandUsesUserDataDir(helper, "/Users/dev/Library/Application Support/Kwork-dev-pi-latest"),
		true,
	);
	// 前缀同名不许误命中: Kwork-dev ≠ Kwork-dev-pi-latest, Kwork ≠ Kwork-dev-*。
	assert.equal(
		commandUsesUserDataDir(helper, "/Users/dev/Library/Application Support/Kwork-dev"),
		false,
	);
	assert.equal(
		commandUsesUserDataDir(helper, "/Users/dev/Library/Application Support/Kwork"),
		false,
	);
	// 行尾结束与尾斜杠归一。
	assert.equal(
		commandUsesUserDataDir(
			"electron --user-data-dir=/Users/dev/Library/Application Support/Kwork-dev-a",
			"/Users/dev/Library/Application Support/Kwork-dev-a/",
		),
		true,
	);
	// 完全无关的命令行不命中。
	assert.equal(
		commandUsesUserDataDir("node scripts/dev.mjs", "/Users/dev/Library/Application Support/Kwork-dev"),
		false,
	);
});

test("shared production userData path is region-aware", () => {
		assert.equal(path.basename(productionUserDataDir()), "KworkGlobal");
		assert.equal(path.basename(productionUserDataDir("global")), "KworkGlobal");
		assert.equal(path.basename(productionUserDataDir("cn")), "Kwork");
		assert.equal(path.basename(productionUserDataDir("dev")), "KworkDev");
});

test("isolated userData uses one stable Kwork dev namespace", () => {
		assert.equal(path.basename(defaultIsolatedUserDataDir("")), "Kwork-dev");
		assert.equal(path.basename(defaultIsolatedUserDataDir("dev")), "Kwork-dev");
		assert.equal(path.basename(defaultIsolatedUserDataDir("review")), "Kwork-dev-review");
});

test("hasIsolationIntent sees argv and ambient XDT_ISOLATED=1", () => {
	assert.equal(hasIsolationIntent([]), false);
	assert.equal(hasIsolationIntent(["--isolated"]), true);
	assert.equal(hasIsolationIntent(["--isolated=review"]), true);
	assert.equal(hasIsolationIntent([], { XDT_ISOLATED: "1" }), true);
	assert.equal(hasIsolationIntent([], { XDT_ISOLATED: "0" }), false);
});

// --mock writes demo tasks: only into a named sandbox, never shared or the daily dev profile.
test("--mock needs its own named sandbox", () => {
	assert.equal(uiMockArgvConflictMessage(["--wait-ready"]), null);
	assert.equal(uiMockArgvConflictMessage(["--mock", "--isolated=ui-mock"]), null);
	for (const argv of [
		["--mock"],
		["--mock", "--isolated"],
		["--mock", "--isolated=dev"],
		["--mock", "--isolated=ui-mock", "--preserve-running"],
	]) {
		assert.match(uiMockArgvConflictMessage(argv), /--mock .* own sandbox/);
	}
});

test("isOfficialProductionUserDataDir matches every official region profile", () => {
	assert.equal(isOfficialProductionUserDataDir(productionUserDataDir("cn")), true);
	assert.equal(isOfficialProductionUserDataDir(productionUserDataDir("global")), true);
	assert.equal(isOfficialProductionUserDataDir(productionUserDataDir("dev")), true);
		assert.equal(isOfficialProductionUserDataDir(defaultIsolatedUserDataDir("")), false);
	assert.ok(officialProductionUserDataDirs().some((dir) => path.basename(dir) === "Kwork"));
	assert.ok(officialProductionUserDataDirs().some((dir) => path.basename(dir) === "KworkGlobal"));
});

test("isolated restart target pointing at the other region's official profile is refused", () => {
	const cnFromGlobal = resolveRestartTargetUserDataDir({
		envUserDataDir: productionUserDataDir("cn"),
		isolatedArg: "--isolated",
		selectedRegion: "global",
	});
	assert.equal(isOfficialProductionUserDataDir(cnFromGlobal), true);
	const globalFromCn = resolveRestartTargetUserDataDir({
		envUserDataDir: productionUserDataDir("global"),
		isolatedArg: "--isolated",
		selectedRegion: "cn",
	});
	assert.equal(isOfficialProductionUserDataDir(globalFromCn), true);
});

test("env-only XDT_ISOLATED=1 derives the default sandbox, not the official profile", () => {
	const target = resolveRestartTargetUserDataDir({
		isolatedEnv: "1",
		selectedRegion: "cn",
	});
	assert.equal(target, defaultIsolatedUserDataDir(""));
	assert.equal(isOfficialProductionUserDataDir(target), false);
	const named = resolveRestartTargetUserDataDir({
		isolatedEnv: "1",
		isolatedName: "review",
		selectedRegion: "global",
	});
	assert.equal(named, defaultIsolatedUserDataDir("review"));
});

test("invalid env isolation name falls back to the default sandbox", () => {
	assert.equal(sanitizeIsolationName("../Kwork"), "");
	assert.equal(sanitizeIsolationName("我的沙箱"), "");
	const target = resolveRestartTargetUserDataDir({
		isolatedEnv: "1",
		isolatedName: "../Kwork",
		selectedRegion: "cn",
	});
	assert.equal(target, defaultIsolatedUserDataDir(""));
	assert.equal(isOfficialProductionUserDataDir(target), false);
});

test("canonicalizeUserDataDir follows symlink parents when the leaf does not exist yet", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "cindy-canon-"));
	const realParent = path.join(root, "real");
	const linkParent = path.join(root, "link");
	try {
		fs.mkdirSync(realParent);
		fs.symlinkSync(realParent, linkParent);
		const viaLink = canonicalizeUserDataDir(path.join(linkParent, "Kwork"));
		const viaReal = canonicalizeUserDataDir(path.join(realParent, "Kwork"));
		assert.equal(viaLink, viaReal);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("isolated official-profile refuse happens before mkdir in the restart main flow", () => {
	const source = fs.readFileSync(new URL("../restart-desktop-remote.mjs", import.meta.url), "utf8");
	const refuseIdx = source.indexOf("isOfficialProductionUserDataDir(targetUserDataDir)");
	const mkdirIdx = source.indexOf("fs.mkdirSync(process.env.XDT_USER_DATA_DIR");
	assert.ok(refuseIdx > 0);
	assert.ok(mkdirIdx > refuseIdx);
});

test("preserve-running only shares a target with live records from the same region", () => {
	const userData = fs.mkdtempSync(path.join(os.tmpdir(), "cindy-shared-region-"));
	const records = path.join(userData, ".dev-instances");
	const knownRoot = path.resolve("/repo/cindy-global");
	fs.mkdirSync(records);
	try {
		fs.writeFileSync(
			path.join(records, `${process.pid}.json`),
			`${JSON.stringify({ schemaVersion: 1, pid: process.pid, region: "global", rootDir: knownRoot })}\n`,
		);
		const processes = [{
			pid: process.pid + 1,
			command: `electron --type=renderer --user-data-dir=${userData} --app-path=${path.join(knownRoot, "apps", "desktop")}`,
		}];
		assert.deepEqual(inspectSharedUserDataRegion(userData, "global", processes), {
			compatible: true,
			reason: null,
		});
		const mismatch = inspectSharedUserDataRegion(userData, "cn", processes);
		assert.equal(mismatch.compatible, false);
		assert.match(mismatch.reason, /pid=.*region=global/);

		fs.writeFileSync(
			path.join(records, `${process.pid}.json`),
			`${JSON.stringify({ schemaVersion: 1, pid: process.pid, rootDir: knownRoot })}\n`,
		);
		const unknown = inspectSharedUserDataRegion(userData, "global", processes);
		assert.equal(unknown.compatible, false);
		assert.match(unknown.reason, /region=unknown/);

		fs.writeFileSync(
			path.join(records, `${process.pid}.json`),
			`${JSON.stringify({ schemaVersion: 1, pid: process.pid, region: "global", rootDir: knownRoot })}\n`,
		);
		const unrecorded = inspectSharedUserDataRegion(userData, "global", [
			...processes,
			{
				pid: process.pid + 2,
				command: `electron --type=renderer --user-data-dir=${userData} --app-path=/repo/unknown/apps/desktop`,
			},
		]);
		assert.equal(unrecorded.compatible, false);
		assert.match(unrecorded.reason, /not covered/);
		assert.match(unrecorded.reason, new RegExp(`pid=${process.pid + 2}`));
	} finally {
		fs.rmSync(userData, { recursive: true, force: true });
	}
});

test("desktop restart runner forwards user args (incl. --isolated) into the kill stage", () => {
	const root = "/repo/cindy";
	const steps = buildDesktopRestartSteps(
		["--region=global", "--isolated=tgbot-review", "--wait-ready"],
		root,
	);
	assert.deepEqual(steps[0].args, [
		stepScript(root, "restart-desktop-remote.mjs"),
		"--region=global",
		"--isolated=tgbot-review",
		"--kill-only",
	]);
	assert.deepEqual(steps[steps.length - 1].args, [
		stepScript(root, "restart-desktop-remote.mjs"),
		"--region=global",
		"--isolated=tgbot-review",
		"--wait-ready",
	]);
});

test("desktop restart clears only the two Vite cache directories after stopping", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "kwork-vite-cache-"));
	const appCache = path.join(root, "apps", "desktop", ".vite");
	const depsCache = path.join(root, "apps", "desktop", "node_modules", ".vite");
	const keep = path.join(root, "apps", "desktop", "keep.txt");
	try {
		fs.mkdirSync(appCache, { recursive: true });
		fs.mkdirSync(depsCache, { recursive: true });
		fs.writeFileSync(keep, "keep\n");
		assert.deepEqual(clearDesktopViteCaches(root), [appCache, depsCache]);
		assert.equal(fs.existsSync(appCache), false);
		assert.equal(fs.existsSync(depsCache), false);
		assert.equal(fs.readFileSync(keep, "utf8"), "keep\n");
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("desktop restart runner keeps the kill-before-deps order by default", () => {
	const root = "/repo/cindy";
	const steps = buildDesktopRestartSteps(["--wait-ready"], root);
	assert.deepEqual(steps.map((step) => step.args), [
		[stepScript(root, "restart-desktop-remote.mjs"), "--kill-only"],
		[stepScript(root, "clear-desktop-vite-cache.mjs")],
		[stepScript(root, "ensure-deps.mjs")],
		[stepScript(root, "ensure-dev-runtime-assets.mjs")],
		[stepScript(root, "restart-desktop-remote.mjs"), "--wait-ready"],
	]);
});

test("desktop restart process-control phase does not initialize startup configuration", () => {
	const processControlEnv = {};
	assert.equal(
		applyDesktopStartupConfigForPhase({
			argv: ["--kill-only", "--region=global", "--endpoints-cdn"],
			env: processControlEnv,
			mode: "remote",
		}),
		null,
	);
	assert.deepEqual(processControlEnv, {});

	const startupEnv = {};
	assert.deepEqual(
		applyDesktopStartupConfigForPhase({
			argv: ["--region=global"],
			env: startupEnv,
			mode: "remote",
		}),
		{
			region: "global",
			endpointsCdn: false,
			endpointManifestFile: "config/endpoint.global.json",
		},
	);
	assert.deepEqual(startupEnv, {
		CINDY_AUTH_REGION: "global",
		VITE_CINDY_AUTH_REGION: "global",
		XDT_ENDPOINT_MANIFEST_FILE: "config/endpoint.global.json",
	});
});

test("desktop restart rejects an unmerged migration before the kill step", () => {
	const repo = fs.mkdtempSync(path.join(os.tmpdir(), "cindy-restart-policy-"));
	const calls = [];
	try {
		fs.mkdirSync(path.join(repo, "apps", "desktop", "drizzle"), { recursive: true });
		fs.writeFileSync(path.join(repo, "apps", "desktop", "drizzle", "0000_init.sql"), "SELECT 0;\n");
		const git = (...args) => {
			const result = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
			assert.equal(result.status, 0, result.stderr);
		};
		git("init", "-b", "main");
		git("config", "user.name", "Restart Policy Test");
		git("config", "user.email", "restart-policy@example.invalid");
		git("add", ".");
		git("commit", "-m", "base");
		git("update-ref", "refs/remotes/origin/main", "HEAD");
		git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
		git("switch", "-c", "feature");
		fs.writeFileSync(path.join(repo, "apps", "desktop", "drizzle", "0001_feature.sql"), "SELECT 1;\n");

		assert.throws(
			() => runDesktopRestart(["--wait-ready"], repo, (step) => calls.push(step)),
			/Shared Kwork userData cannot run migration artifacts/,
		);
		assert.deepEqual(calls, []);
	} finally {
		fs.rmSync(repo, { recursive: true, force: true });
	}
});

test("preserve-running skips every kill stage and reaches the readiness start", () => {
	const root = "/repo/cindy";
	const steps = buildDesktopRestartSteps(
		["--wait-ready", "--", "--preserve-running"],
		root,
	);
	assert.deepEqual(steps.map((step) => step.args), [
		[stepScript(root, "ensure-deps.mjs")],
		[stepScript(root, "ensure-dev-runtime-assets.mjs")],
		[
			stepScript(root, "restart-desktop-remote.mjs"),
			"--preserve-running",
			"--wait-ready",
		],
	]);
});

test("precise replacement stays in the preserve-running pipeline", () => {
	const root = "/repo/cindy";
	const steps = buildDesktopRestartSteps(
		["--wait-ready", "--", "--preserve-running", "--replace-running-root=/repo/old-preview"],
		root,
	);
	assert.deepEqual(steps.map((step) => step.args), [
		[stepScript(root, "ensure-deps.mjs")],
		[stepScript(root, "ensure-dev-runtime-assets.mjs")],
		[
			stepScript(root, "restart-desktop-remote.mjs"),
			"--preserve-running",
			"--replace-running-root=/repo/old-preview",
			"--wait-ready",
		],
	]);
});

test("local restart keeps --local on both process-control stages", () => {
	const root = "/repo/cindy";
	const steps = buildDesktopRestartSteps(["--local", "--wait-ready"], root);
	assert.deepEqual(steps[0].args, [
		stepScript(root, "restart-desktop-remote.mjs"),
		"--local",
		"--kill-only",
	]);
	assert.deepEqual(steps.at(-1).args, [
		stepScript(root, "restart-desktop-remote.mjs"),
		"--local",
		"--wait-ready",
	]);
});

test("desktop readiness status is parsed only after an atomic status file appears", () => {
	const statusPath = new URL(`./startup-${process.pid}.json`, import.meta.url);
	try {
		assert.equal(readDesktopStartupStatus(statusPath), null);
		fs.writeFileSync(statusPath, '{"state":"ready","pid":123}\n');
		assert.deepEqual(readDesktopStartupStatus(statusPath), { state: "ready", pid: 123 });
	} finally {
		fs.rmSync(statusPath, { force: true });
	}
});

test("desktop readiness waiter removes an acknowledged ready status", async () => {
	const statusPath = fileURLToPath(new URL(`./startup-ready-${process.pid}.json`, import.meta.url));
	try {
		fs.writeFileSync(statusPath, '{"state":"ready","pid":123}\n');
		await waitForDesktopStartup(statusPath, 10);
		assert.equal(fs.existsSync(statusPath), false);
	} finally {
		fs.rmSync(statusPath, { force: true });
	}
});

test("desktop readiness waiter keeps waiting after ready-to-show and surfaces database failure", async () => {
	const statusPath = fileURLToPath(new URL(`./startup-db-failed-${process.pid}.json`, import.meta.url));
	try {
		fs.writeFileSync(statusPath, '{"state":"window-ready","pid":123}\n');
		setTimeout(() => {
			fs.writeFileSync(statusPath, JSON.stringify({
				state: "failed",
				code: "MIGRATE_FAILED",
				message: "applied migration runtime identity changed at seq 77 (0077_nebulous_veda.sql)",
			}) + "\n");
		}, 10);

		await assert.rejects(
			waitForDesktopStartup(statusPath, 1_000),
			/MIGRATE_FAILED.*seq 77.*0077_nebulous_veda\.sql/,
		);
		assert.equal(fs.existsSync(statusPath), false);
	} finally {
		fs.rmSync(statusPath, { force: true });
	}
});

test("desktop readiness timeout leaves an abandoned tombstone for late Electron events", async () => {
	const statusPath = fileURLToPath(new URL(`./startup-timeout-${process.pid}.json`, import.meta.url));
	try {
		fs.writeFileSync(statusPath, '{"state":"pending"}\n');
		await assert.rejects(waitForDesktopStartup(statusPath, 0), /did not finish window\/auth\/database startup/);
		assert.equal(readDesktopStartupStatus(statusPath)?.state, "abandoned");
	} finally {
		fs.rmSync(statusPath, { force: true });
	}
});

test("structured startup failures keep their actionable reason", () => {
	assert.equal(
		formatDesktopStartupFailure({
			state: "failed",
			code: "SINGLE_INSTANCE_OWNED",
			message: "Another Kwork instance owns the primary slot.",
			detail: { userDataDir: "/tmp/Kwork" },
		}),
		"[SINGLE_INSTANCE_OWNED] Another Kwork instance owns the primary slot. (userDataDir=/tmp/Kwork)",
	);
});

test("desktop whoami maps monorepo worktrees to their client roots", () => {
	const repoRoot = path.resolve("/repo/kwork");
	const standaloneRoot = path.resolve("/repo/cindy");
	const entries = [
		{ rootDir: repoRoot, branch: "Kwork" },
		{ rootDir: standaloneRoot, branch: "main" },
	];
	const mapped = desktopWorktreesFromRepository(
		entries,
		(candidate) => candidate === path.join(repoRoot, "client", "package.json"),
	);
	assert.deepEqual(mapped, [
		{ rootDir: path.join(repoRoot, "client"), branch: "Kwork" },
		entries[1],
	]);
});

test("desktop whoami identifies multiple passive previews sharing one userData", () => {
	const previewRoot = path.resolve("/repo/cindy-preview");
	const previewRootTwo = path.resolve("/repo/cindy-preview-two");
	const userData = path.resolve("/tmp/Kwork");
	const worktrees = parseWorktreeEntries([
		`worktree ${previewRoot}`,
		"HEAD abc123",
		"branch refs/heads/carol/preview/example",
		"",
		`worktree ${previewRootTwo}`,
		"HEAD def456",
		"branch refs/heads/carol/preview/two",
	].join("\n"));
	const electronMain = path.join(previewRoot, "node_modules", "electron", "dist", "Electron");
	const electronHelper = path.join(previewRoot, "node_modules", "electron", "helper");
	const appPath = path.join(previewRoot, "apps", "desktop");
	const devEnv = path.join(previewRoot, "apps", "desktop", "scripts", "dev-remote-env.mjs");
	const electronMainTwo = path.join(previewRootTwo, "node_modules", "electron", "dist", "Electron");
	const electronHelperTwo = path.join(previewRootTwo, "node_modules", "electron", "helper");
	const appPathTwo = path.join(previewRootTwo, "apps", "desktop");
	const devEnvTwo = path.join(previewRootTwo, "apps", "desktop", "scripts", "dev-remote-env.mjs");
	const processes = [
		{ pid: 10, ppid: 9, command: `${electronMain} .` },
		{ pid: 12, ppid: 10, command: `${electronHelper} --type=crashpad-handler --user-data-dir=${userData} /prefetch:4` },
		{ pid: 11, ppid: 10, command: `${electronHelper} --type=renderer --user-data-dir=${userData} --app-path=${appPath}` },
		{ pid: 9, ppid: 8, command: `XDT_SCHEDULER_PASSIVE='1' node ${devEnv} electron-forge start` },
		{ pid: 20, ppid: 19, command: `${electronMainTwo} .` },
		{ pid: 21, ppid: 20, command: `${electronHelperTwo} --type=renderer --user-data-dir=${userData} --app-path=${appPathTwo}` },
		{ pid: 19, ppid: 18, command: `set "XDT_SCHEDULER_PASSIVE=1" && node ${devEnvTwo} electron-forge start` },
	];
	const instances = identifyDesktopProcesses(processes, worktrees);

	assert.deepEqual(instances, [{
		pid: 10,
		rootDir: previewRoot,
		branch: "carol/preview/example",
		state: "ready",
		ready: true,
		mode: "remote",
		passive: true,
		isolated: null,
		userDataDir: userData,
		commit: null,
		commitVerified: false,
		source: "process-scan",
	}, {
		pid: 20,
		rootDir: previewRootTwo,
		branch: "carol/preview/two",
		state: "ready",
		ready: true,
		mode: "remote",
		passive: true,
		isolated: null,
		userDataDir: userData,
		commit: null,
		commitVerified: false,
		source: "process-scan",
	}]);
});

test("passive previews do not use a one-slot userData lock", () => {
	const bootstrap = fs.readFileSync(
		new URL("../../apps/desktop/src/main/bootstrap-electron.ts", import.meta.url),
		"utf8",
	);
	assert.equal(bootstrap.includes(".passive-dev.lock"), false);
	assert.equal(
		fs.existsSync(new URL("../../apps/desktop/src/main/passiveDevLock.ts", import.meta.url)),
		false,
	);
});

test("desktop whoami prefers launch-time commit metadata over process inference", () => {
	const worktrees = [{ rootDir: "/repo/cindy-preview", branch: "carol/preview/example" }];
	const scanned = [{
		pid: 10,
		rootDir: "/repo/cindy-preview",
		branch: "carol/preview/example",
		state: "ready",
		ready: true,
		mode: "unknown",
		passive: false,
		isolated: null,
		userDataDir: "/tmp/Kwork",
		commit: null,
		commitVerified: false,
		source: "process-scan",
	}];
	const merged = mergeDesktopInstanceRecords(scanned, [{
		pid: 10,
		rootDir: "/repo/cindy-preview",
		state: "ready",
		mode: "remote",
		region: "global",
		passive: true,
		isolated: false,
		userDataDir: "/tmp/Kwork",
		commit: "abc123",
		startedAtMs: 1,
		updatedAtMs: 2,
	}], worktrees);

	assert.equal(merged[0].commit, "abc123");
	assert.equal(merged[0].commitVerified, true);
	assert.equal(merged[0].region, "global");
	assert.equal(merged[0].source, "record");
});

// ── 登录 scenario harness env 白名单透传(implementation-plan Step 0 WHAT4)──

test("devEnvPrefix passes Kwork product mode and control plane URL to Desktop", () => {
	const prefix = devEnvPrefix(
		{
			AWB_PRODUCT_MODE: "1",
			AWB_CONTROL_PLANE_URL: "http://192.0.2.227:8788",
			AWB_ACC_NO_BACKGROUND_THROTTLE: "1",
		},
		"win32",
	);
	assert.match(prefix, /set "AWB_PRODUCT_MODE=1"/);
	assert.match(prefix, /set "AWB_CONTROL_PLANE_URL=http:\/\/10\.0\.9\.227:8788"/);
	assert.match(prefix, /set "AWB_ACC_NO_BACKGROUND_THROTTLE=1"/);
});

test("devEnvPrefix passes XDT_LOGIN_SCENARIO and VITE_SPLASH_PHASE_FIXTURE through on macOS with shell-safe quoting", () => {
	const prefix = devEnvPrefix(
		{
			XDT_LOGIN_SCENARIO: "error:verify-code:INVALID_CODE",
			VITE_SPLASH_PHASE_FIXTURE: "spawn_failed",
		},
		"darwin",
	);
	assert.equal(
		prefix,
		"XDT_LOGIN_SCENARIO='error:verify-code:INVALID_CODE' VITE_SPLASH_PHASE_FIXTURE='spawn_failed' CINDY_CUA_SMOKE='0' ",
	);
});

test("devEnvPrefix escapes single quotes in scenario values on POSIX shells", () => {
	const prefix = devEnvPrefix({ XDT_LOGIN_SCENARIO: "providers:both'x" }, "darwin");
	// shellSingleQuote 语义:内嵌单引号切段转义,拼回后 shell 读到原值。
	assert.ok(prefix.startsWith("XDT_LOGIN_SCENARIO='"));
	assert.ok(prefix.includes("'\\''") || prefix.includes("'\"'\"'"));
});

test("devEnvPrefix passes harness envs through on Windows cmd with quote stripping", () => {
	const prefix = devEnvPrefix(
		{
			XDT_LOGIN_SCENARIO: 'providers:"both"',
			VITE_SPLASH_PHASE_FIXTURE: "updating",
		},
		"win32",
	);
	assert.equal(
		prefix,
		'set "XDT_LOGIN_SCENARIO=providers:both" && set "VITE_SPLASH_PHASE_FIXTURE=updating" && set "CINDY_CUA_SMOKE=0" && ',
	);
});

test("devEnvPrefix overrides a stale Computer Use smoke flag in the target shell", () => {
	for (const value of [undefined, "", "0", "1", "cursor-goal", "invalid"]) {
		const env = value === undefined ? {} : { CINDY_CUA_SMOKE: value };
		const node = process.platform === "win32" ? "%CINDY_TEST_NODE%" : "$CINDY_TEST_NODE";
		const result = spawnSync(
			`${devEnvPrefix(env)}"${node}" -p "process.env.CINDY_CUA_SMOKE"`,
			{
				shell: true,
				env: { ...process.env, CINDY_CUA_SMOKE: "1", CINDY_TEST_NODE: process.execPath },
				encoding: "utf8",
				timeout: 5000,
			},
		);
		assert.equal(result.status, 0, result.stderr);
		assert.equal(result.stdout.trim(), ["1", "cursor-goal"].includes(value) ? value : "0", `caller value: ${value}`);
	}
});

test("devEnvPrefix omits harness envs when unset (whitelist stays opt-in)", () => {
	// 只有 Computer Use 冒烟开关总被显式写成 0，覆盖长寿终端里残留的旧值。
	assert.equal(devEnvPrefix({}, "darwin"), "CINDY_CUA_SMOKE='0' ");
});

test("devEnvPrefix passes explicit model catalog test controls to Desktop", () => {
	const prefix = devEnvPrefix(
		{
			XDT_MODELS_URL: "http://127.0.0.1:43181/api/model-catalog/catalog",
			XDT_MODELS_PATH: "/tmp/model catalog.json",
			XDT_DISABLE_MODELS_FETCH: "1",
		},
		"darwin",
	);
	assert.equal(
		prefix,
		"CINDY_CUA_SMOKE='0' XDT_MODELS_URL='http://127.0.0.1:43181/api/model-catalog/catalog' " +
			"XDT_MODELS_PATH='/tmp/model catalog.json' XDT_DISABLE_MODELS_FETCH='1' ",
	);
});

test("devEnvPrefix passes native iOS dev switches to Electron", () => {
	assert.equal(
		devEnvPrefix(
			{
				CINDY_IOS_SIMULATOR_NATIVE_H264: "1",
				CINDY_IOS_SIMULATOR_NATIVE_HID: "1",
			},
			"darwin",
		),
		"CINDY_CUA_SMOKE='0' CINDY_IOS_SIMULATOR_NATIVE_H264='1' CINDY_IOS_SIMULATOR_NATIVE_HID='1' ",
	);
});

test("shouldLaunchInSystemTerminal: --wait-ready 在 Windows/macOS 即使有交互终端也新开窗口", () => {
	assert.equal(shouldLaunchInSystemTerminal({ waitReady: true, interactive: true, platform: "win32" }), true);
	assert.equal(shouldLaunchInSystemTerminal({ waitReady: true, interactive: true, platform: "darwin" }), true);
	assert.equal(shouldLaunchInSystemTerminal({ waitReady: false, interactive: true, platform: "win32" }), false);
	assert.equal(shouldLaunchInSystemTerminal({ waitReady: false, interactive: false, platform: "win32" }), true);
	assert.equal(shouldLaunchInSystemTerminal({ waitReady: true, interactive: true, platform: "linux" }), false);
});
