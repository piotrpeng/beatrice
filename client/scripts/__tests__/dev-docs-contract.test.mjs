// Modified by the Kwork project.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const CANONICAL_DOCS = [
	"docs/dev-rules/environment-setup.md",
	"docs/dev-rules/desktop-development.md",
];
const CONTRIBUTING_DOCS = ["CONTRIBUTING.md", "CONTRIBUTING.en.md"];
const CHECKED_DOCS = [...CONTRIBUTING_DOCS, ...CANONICAL_DOCS];
const WORKSPACES = new Map([
	["desktop", "apps/desktop/package.json"],
	// `--cwd` 形态按目录写，两种键都要认。
	["apps/desktop", "apps/desktop/package.json"],
]);
// 文档里的 bun 命令统一写作 `bun run <script>`；裸 `bun install` / `bun --version`
// 是 bun 自己的子命令，不需要在 package.json 里有同名 script。
const BUN_BUILTINS = new Set(["install", "--version"]);

function readText(relativePath) {
	return fs.readFileSync(path.join(ROOT, relativePath), "utf8");
}

function readJson(relativePath) {
	return JSON.parse(readText(relativePath));
}

function readSupportedLocales(relativePath) {
	const declaration = readText(relativePath).match(/SUPPORTED_LOCALES\s*=\s*\[([^\]]*)\]/s)?.[1];
	const locales = declaration
		? [...declaration.matchAll(/["']([^"']+)["']/g)].map((match) => match[1])
		: [];
	assert.ok(locales.length, `${relativePath} must declare SUPPORTED_LOCALES`);
	return locales;
}

function workflowJob(workflow, jobId) {
	const lines = workflow.split(/\r?\n/);
	const start = lines.findIndex((line) => line === `  ${jobId}:`);
	if (start === -1) return undefined;
	const endOffset = lines
		.slice(start + 1)
		.findIndex((line) => /^  [a-zA-Z0-9_-]+:$/.test(line));
	const end = endOffset === -1 ? lines.length : start + 1 + endOffset;
	return lines.slice(start + 1, end).join("\n");
}

function shellLines(relativePath) {
	const markdown = readText(relativePath);
	return [...markdown.matchAll(/```(?:bash|sh)?\r?\n([\s\S]*?)```/g)]
		.flatMap((match) => match[1].split(/\r?\n/))
		.map((line) => line.trim())
		.filter((line) => line.startsWith("bun "));
}

function assertBunCommandExists(line, rootPackage) {
	const tokens = line.split(/\s+/);
	// 文档命令形态：`bun run <script>`、`bun run --filter <sel> <script>`、
	// `bun run --cwd <包目录> <bin> ...`（跑包内 bin）。
	const afterRun = tokens[1] === "run" ? tokens.slice(2) : tokens.slice(1);
	if (afterRun[0] === "--cwd") {
		const workspaceDir = afterRun[1];
		const binary = afterRun[2];
		const workspaceManifest = WORKSPACES.get(workspaceDir);
		assert.ok(workspaceManifest, `unknown workspace dir in documented command: ${line}`);
		const workspacePackage = readJson(workspaceManifest);
		assert.ok(
			workspacePackage.dependencies?.[binary] ||
				workspacePackage.devDependencies?.[binary] ||
				workspacePackage.scripts?.[binary],
			`documented binary '${binary}' is not declared by ${workspaceManifest}: ${line}`,
		);
		return;
	}
	if (afterRun[0] === "--filter") {
		const selector = afterRun[1];
		const command = afterRun[2];
		const workspaceManifest = WORKSPACES.get(selector);
		assert.ok(workspaceManifest, `unknown workspace selector in documented command: ${line}`);
		const workspacePackage = readJson(workspaceManifest);
		// `bun run <bin>` 既能跑 script 也能跑已声明依赖的 bin。
		assert.ok(
			workspacePackage.scripts?.[command] ||
				workspacePackage.dependencies?.[command] ||
				workspacePackage.devDependencies?.[command],
			`documented script '${command}' is missing from ${workspaceManifest}: ${line}`,
		);
		return;
	}

	const command = afterRun[0];
	if (BUN_BUILTINS.has(command)) return;
	assert.ok(rootPackage.scripts?.[command], `documented root script is missing: ${line}`);
}

/**
 * 去掉 fenced code block 与 inline code span,再抽链接。顺序不能反 —— fenced block
 * 内部含反引号,先剥 inline 会把围栏本身吃掉。
 *
 * 这样 `[x](y)` 这类**演示 markdown 语法**的写法不会被当成真链接(design-rules/DESIGN.md
 * 里有多处);而 [`foo.md`](./foo.md) 这种「链接文本本身是 inline code」的常见写法,剥完
 * 变成 [](./foo.md),目标仍在括号里,正则照常命中。
 */
function stripCodeSpans(text) {
	return (
		text
			// 围栏允许带缩进 —— 列表项里的围栏本就是缩进的(docs/design-rules/DESIGN.md
			// 与 docs/dev-rules/pi-remaining-work.md 各有一处)。只认行首 ``` 会漏掉它们,
			// 块内的示例链接就会被当成真链接。
			.replace(/^[ \t]*```[\s\S]*?^[ \t]*```/gm, "")
			// inline code 用「等长反引号串」配对,这样内容本身含反引号的写法也能整段剥掉
			// (docs/product-rules/task-and-conversation-naming.md 有 `` `${n} 个会话` ``)。
			// 刻意不跨行:落单的反引号不应该让后面整篇文档漏检。
			.replace(/(`+)(?:(?!\1)[^\n])*?\1/g, "")
	);
}

function localMarkdownLinks(relativePath) {
	return [...stripCodeSpans(readText(relativePath)).matchAll(/\[[^\]]*\]\(([^)]+)\)/g)]
		.map((match) => match[1].trim())
		.filter((target) => !/^(?:https?:|mailto:|#)/.test(target));
}

/**
 * 需要做内链体检的全部文档:根目录规则文件 + `docs/` 下所有 markdown(递归)。
 *
 * 覆盖面刻意做全 —— 悬空内链最容易出现在深层目录里:文档被删除时,引用它的索引
 * (如 `docs/legal/README.md`、`docs/README.md`)常常漏改。只体检 CHECKED_DOCS 那几篇
 * canonical 文档挡不住这类回归。
 */
function listLinkCheckedDocs() {
	const out = ["AGENTS.md", ...CONTRIBUTING_DOCS];
	const walk = (relativeDir) => {
		for (const entry of fs.readdirSync(path.join(ROOT, relativeDir), { withFileTypes: true })) {
			const relativePath = path.join(relativeDir, entry.name);
			if (entry.isDirectory()) walk(relativePath);
			else if (entry.name.endsWith(".md")) out.push(relativePath);
		}
	};
	walk("docs");
	return [...new Set(out)].sort();
}

test("recommended desktop restart commands always use the fixed dev profile", () => {
	const sources = [
		"scripts/help.mjs",
		"README.md",
		"README.zh-CN.md",
		"docs/dev-rules/desktop-development.md",
	];
	for (const relativePath of sources) {
		const commands = readText(relativePath)
			.split(/\r?\n/)
			.filter((line) => line.includes("bun run restart:desktop:"));
		assert.ok(commands.length > 0, `${relativePath} must document a desktop restart command`);
		for (const command of commands) {
			assert.match(command, /--isolated=dev\b/, `${relativePath} restart must use Kwork-dev: ${command}`);
		}
	}
});

test("developer docs only document bun commands that exist", () => {
	const rootPackage = readJson("package.json");
	for (const relativePath of CHECKED_DOCS) {
		for (const line of shellLines(relativePath)) {
			assertBunCommandExists(line, rootPackage);
		}
	}
});

test("developer docs do not duplicate canonical command lines", () => {
	const owners = new Map();
	for (const relativePath of CHECKED_DOCS) {
		for (const line of shellLines(relativePath)) {
			assert.equal(
				owners.get(line),
				undefined,
				`documented command is duplicated in ${owners.get(line)} and ${relativePath}: ${line}`,
			);
			owners.set(line, relativePath);
		}
	}
	for (const relativePath of CONTRIBUTING_DOCS) {
		assert.equal(shellLines(relativePath).length, 0, `${relativePath} must link to canonical command docs`);
	}
});

test("AGENTS and CONTRIBUTING route to the canonical developer docs", () => {
	const agents = readText("AGENTS.md");
	const contributingDocs = CONTRIBUTING_DOCS.map(readText);
	for (const relativePath of CANONICAL_DOCS) {
		assert.match(agents, new RegExp(relativePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
		for (const contributing of contributingDocs) {
			assert.match(contributing, new RegExp(relativePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
		}
	}
});

test("developer documentation links resolve", () => {
	for (const relativePath of listLinkCheckedDocs()) {
		const sourceDir = path.dirname(path.join(ROOT, relativePath));
		for (const target of localMarkdownLinks(relativePath)) {
			const fileTarget = decodeURIComponent(target.split("#", 1)[0]);
			assert.ok(
				fs.existsSync(path.resolve(sourceDir, fileTarget)),
				`broken local link in ${relativePath}: ${target}`,
			);
		}
	}
});

test("login-all-hifi embeds generated truth as a script-safe static literal", () => {
	const html = readText("docs/design-previews/login-all-hifi/index.html");
	const match = html.match(/<script id="qa-truth">const RAW = ([\s\S]*?)<\/script>/);
	assert.ok(match, "login-all-hifi must define RAW directly from its generated truth literal");
	assert.doesNotMatch(
		html,
		/document\.getElementById\(["']qa-truth["']\)\.textContent/,
		"generated truth must not re-enter HTML rendering through DOM text",
	);
	assert.deepEqual(JSON.parse(match[1]), readJson("docs/design-previews/login-all-hifi/truth.json"));
});

test("current desktop locale-aware QA artifacts cover every supported locale", () => {
	const supportedLocales = readSupportedLocales("apps/desktop/src/shared/locale.ts");
	const expectedSet = [...supportedLocales].sort();
	const currentLoginDemos = [
		{
			dir: "docs/design-previews/login-flow-hifi",
			copyPaths: [["copy"]],
		},
		{
			dir: "docs/design-previews/login-all-hifi",
			copyPaths: [["desk", "copy"]],
		},
		{
			dir: "docs/design-previews/login-deletion-bubble",
			copyPaths: [["desktop", "copy"]],
		},
	];

	for (const { dir, copyPaths } of currentLoginDemos) {
		const spec = readJson(`${dir}/spec.json`);
		const truth = readJson(`${dir}/truth.json`);
		assert.deepEqual(spec.matrix.langs, supportedLocales, `${dir} matrix locale order drifted`);
		assert.deepEqual(
			truth.supportedLocales.map(({ value }) => value),
			supportedLocales,
			`${dir} embedded locale order drifted`,
		);
		assert.deepEqual(
			[...new Set(spec.verify.cases.map(({ prefs }) => prefs.lang))].sort(),
			expectedSet,
			`${dir} representative cases must exercise every supported locale`,
		);
		for (const copyPath of copyPaths) {
			const copy = copyPath.reduce((value, key) => value?.[key], truth);
			assert.deepEqual(
				Object.keys(copy ?? {}).sort(),
				expectedSet,
				`${dir} truth ${copyPath.join(".")} locale coverage drifted`,
			);
		}
	}

	const newMakerDir = "docs/design-previews/newmaker-quickstart-cards";
	const newMakerSpec = readJson(`${newMakerDir}/spec.json`);
	const newMakerTruth = readJson(`${newMakerDir}/truth.json`);
	assert.deepEqual(newMakerSpec.matrix.langs, supportedLocales, `${newMakerDir} matrix locale order drifted`);
	assert.deepEqual(
		newMakerTruth.supportedLocales.map(({ value }) => value),
		supportedLocales,
		`${newMakerDir} embedded locale order drifted`,
	);
	assert.deepEqual(
		[...new Set(newMakerSpec.verify.cases.map(({ prefs }) => prefs.lang))].sort(),
		expectedSet,
		`${newMakerDir} representative cases must exercise every supported locale`,
	);
	assert.deepEqual(
		Object.keys(newMakerTruth.section.titles).sort(),
		expectedSet,
		`${newMakerDir} section-title locale coverage drifted`,
	);
	for (const [index, card] of newMakerTruth.cards.entries()) {
		assert.deepEqual(
			Object.keys(card.labels).sort(),
			expectedSet,
			`${newMakerDir} card ${index} locale coverage drifted`,
		);
	}

	for (const dir of ["docs/design-previews/login-deletion-bubble", newMakerDir]) {
		const html = readText(`${dir}/index.html`);
		const embedded = html.match(
			/<script id="qa-truth" type="application\/json">([\s\S]*?)<\/script>/,
		)?.[1];
		assert.ok(embedded, `${dir} must embed generated truth`);
		assert.deepEqual(JSON.parse(embedded), readJson(`${dir}/truth.json`), `${dir} embedded truth drifted`);
	}
});

test("runtime versions and the docs contract are code-owned", () => {
	const rootPackage = readJson("package.json");
	assert.equal(rootPackage.engines.node, ">=22.12");
	assert.match(rootPackage.packageManager, /^bun@1\./);
	assert.match(rootPackage.scripts["test:runner"], /scripts\/__tests__\/dev-docs-contract\.test\.mjs/);
});

test("client CI keeps the complete two-shard unit gate on Windows", () => {
	const workflow = readText(".github/workflows/ci.yml");
	const shards = workflowJob(workflow, "windows-unit-shards");
	assert.ok(shards, "client CI must define Windows unit shards");
	assert.match(shards, /^    runs-on: windows-latest$/m);
	assert.match(shards, /^      fail-fast: false$/m);
	assert.match(shards, /^        shard: \[1, 2\]$/m);
	assert.match(shards, /^      XDT_UNIT_TEST_SHARD: \$\{\{ matrix\.shard \}\}\/2$/m);
	assert.match(shards, /^        run: bun run test:unit$/m);
	assert.doesNotMatch(shards, /bun run test:unit\s+--/);

	const gate = workflowJob(workflow, "windows-unit");
	assert.ok(gate, "client CI must preserve the stable Windows unit check");
	assert.match(gate, /^    name: Windows unit tests$/m);
	assert.match(gate, /^    if: \$\{\{ always\(\) \}\}$/m);
	assert.match(gate, /^    needs: windows-unit-shards$/m);
	assert.match(gate, /^          WINDOWS_UNIT_SHARDS_RESULT: \$\{\{ needs\.windows-unit-shards\.result \}\}$/m);
	assert.match(gate, /^        run: test "\$WINDOWS_UNIT_SHARDS_RESULT" = "success"$/m);
});

test("client CI runs every static gate and complete unit shards on Windows behind stable verify", () => {
	const workflow = readText(".github/workflows/ci.yml");
	const checks = workflowJob(workflow, "verify-checks");
	assert.ok(checks, "client CI must define independent verification checks");
	assert.doesNotMatch(checks, /^    needs:/m);
	assert.match(checks, /^    runs-on: windows-latest$/m);
	assert.match(checks, /^        run: bun run install:deps$/m);
	for (const gate of [
		"bun run test:runner",
		"bun run check:endpoints",
		"bun run check:i18n",
		"bun run check:brand-terminology",
		"bun run check:i18n-glossary",
		"bun run --filter desktop typecheck",
		"bun run --filter desktop db:validate",
		"bun run ci:scheduler-guard",
	]) {
		assert.match(checks, new RegExp(`^        run: ${gate.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"));
	}
	// 客户端只发 win32-x64：Linux runner 上的绿灯覆盖不了 path separator、盘符与
	// 大小写差异，CI 里不再有 Linux job。只看 `runs-on:` 行本身——文件头的注释会
	// 提到别的 runner 名来说明那三个 PR 元数据 workflow 为什么不在该约束内。
	assert.doesNotMatch(workflow, /^\s*runs-on: (?!windows-latest)/m);
	assert.doesNotMatch(workflow, /linux-unit-shards/);
	assert.doesNotMatch(workflow, /bun install --frozen-lockfile/);

	const gate = workflowJob(workflow, "verify");
	assert.ok(gate, "client CI must preserve the stable verify check");
	assert.match(gate, /^    name: verify$/m);
	assert.match(gate, /^    if: \$\{\{ always\(\) \}\}$/m);
	assert.match(gate, /^      - verify-checks$/m);
	assert.match(gate, /^      - windows-unit-shards$/m);
	assert.match(gate, /^          VERIFY_CHECKS_RESULT: \$\{\{ needs\.verify-checks\.result \}\}$/m);
	assert.match(gate, /^          WINDOWS_UNIT_SHARDS_RESULT: \$\{\{ needs\.windows-unit-shards\.result \}\}$/m);
	assert.match(gate, /^          test "\$VERIFY_CHECKS_RESULT" = "success"$/m);
	assert.match(gate, /^          test "\$WINDOWS_UNIT_SHARDS_RESULT" = "success"$/m);
});
