/**
 * 技能 / 插件页「添加」对话框的 main 侧：手动创建、从 URL 导入、从本机复制，
 * 最后都装进 Server 上当前账号的个人 HOME（技能两个引擎共用，插件按引擎分开）。
 *
 * - URL：控制面 `POST /team/v1/skills/fetch-url` 下载并打成 zip，再走节点安装 RPC
 * - 本机：扫这台电脑上 Claude Code / Codex 已装的技能、插件，打 zip 上传
 * - 同名：不带 overwrite 时节点回 `skill_exists` / `package_exists`，这里转成
 *   `{ conflict: true }` 交给界面问一句再带 overwrite 重发
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { TeamHttpError, teamRequest } from '../team/teamHttp.js';
import { findSkillPackageRoot, zipDirectoryContentsToFile } from '../skillhub/zipDirectory.js';
import { validatePluginZip, type PluginAgent } from '../skillhub/validatePluginPackage.js';
import { awbInstallPluginPackage, awbInstallSkill, awbInstallSkillPackage } from './fsBridge.js';

export type AddPackageKind = 'skill' | 'plugin';

export interface LocalPackage {
  name: string;
  description: string;
  path: string;
  /** 从哪个目录扫到的，给界面标来源 */
  source: string;
}

export interface AddPackageRequest {
  kind: AddPackageKind;
  /** 插件必填；技能两个引擎共用，不看它 */
  agent?: PluginAgent;
  source: 'manual' | 'url' | 'local';
  url?: string;
  path?: string;
  name?: string;
  description?: string;
  content?: string;
  overwrite?: boolean;
}

export type AddPackageResult = { conflict: true; name: string } | { conflict: false; name: string };

const CONFLICT_CODES = new Set(['skill_exists', 'package_exists']);

function codexHome(home: string): string {
  return process.env.CODEX_HOME?.trim() || path.join(home, '.codex');
}

function frontmatterField(text: string, key: string): string {
  const head = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? '';
  const line = head.split(/\r?\n/).find((l) => l.startsWith(`${key}:`));
  return (line?.slice(key.length + 1).trim() ?? '').replace(/^(["'])(.*)\1$/, '$2');
}

async function readText(file: string): Promise<string | null> {
  try {
    return await fs.promises.readFile(file, 'utf8');
  } catch {
    return null;
  }
}

async function subdirs(dir: string): Promise<string[]> {
  try {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    // 软链目录（Kwork 自己在 .claude/skills 下建的链接）也算
    return entries.filter((e) => !e.name.startsWith('.') && (e.isDirectory() || e.isSymbolicLink()))
      .map((e) => path.join(dir, e.name));
  } catch {
    return [];
  }
}

/** 本机已装的技能：~/.claude/skills、Codex 的 skills、~/.agents/skills 下带 SKILL.md 的目录，同名取先扫到的。 */
export async function listLocalSkills(home = os.homedir()): Promise<LocalPackage[]> {
  const roots: Array<[string, string]> = [
    [path.join(home, '.claude', 'skills'), '~/.claude/skills'],
    [path.join(codexHome(home), 'skills'), 'Codex skills'],
    [path.join(home, '.agents', 'skills'), '~/.agents/skills'],
  ];
  const out = new Map<string, LocalPackage>();
  for (const [root, source] of roots) {
    for (const dir of await subdirs(root)) {
      const md = (await readText(path.join(dir, 'SKILL.md'))) ?? (await readText(path.join(dir, 'skill.md')));
      if (md === null) continue;
      const name = frontmatterField(md, 'name') || path.basename(dir);
      if (!out.has(name)) {
        out.set(name, { name, description: frontmatterField(md, 'description'), path: dir, source });
      }
    }
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

async function pluginManifest(dir: string, agent: PluginAgent): Promise<{ name: string; description: string } | null> {
  const text = await readText(path.join(dir, agent === 'codex' ? '.codex-plugin' : '.claude-plugin', 'plugin.json'));
  if (text === null) return null;
  try {
    const data = JSON.parse(text) as Record<string, unknown>;
    return {
      name: typeof data.name === 'string' ? data.name.trim() : '',
      description: typeof data.description === 'string' ? data.description.trim() : '',
    };
  } catch {
    return null;
  }
}

/**
 * 本机已装的插件。Claude：`~/.claude/plugins/installed_plugins.json` 记的安装目录；
 * Codex：`$CODEX_HOME/plugins/cache/<marketplace>/<plugin>/<version>/`。
 */
export async function listLocalPlugins(agent: PluginAgent, home = os.homedir()): Promise<LocalPackage[]> {
  const dirs: Array<[string, string]> = [];
  if (agent === 'claude-code') {
    const text = await readText(path.join(home, '.claude', 'plugins', 'installed_plugins.json'));
    let plugins: Record<string, unknown> = {};
    try {
      plugins = ((text ? JSON.parse(text) : {}) as { plugins?: Record<string, unknown> }).plugins ?? {};
    } catch {
      plugins = {};
    }
    for (const [key, installs] of Object.entries(plugins)) {
      for (const item of Array.isArray(installs) ? installs : []) {
        const dir = (item as { installPath?: unknown }).installPath;
        if (typeof dir === 'string' && dir) dirs.push([dir, key.split('@')[1] ?? 'Claude Code']);
      }
    }
  } else {
    for (const market of await subdirs(path.join(codexHome(home), 'plugins', 'cache'))) {
      for (const plugin of await subdirs(market)) {
        for (const version of await subdirs(plugin)) dirs.push([version, path.basename(market)]);
      }
    }
  }
  const out = new Map<string, LocalPackage>();
  for (const [dir, source] of dirs) {
    const manifest = await pluginManifest(dir, agent);
    if (!manifest?.name || out.has(manifest.name)) continue;
    out.set(manifest.name, { name: manifest.name, description: manifest.description, path: dir, source });
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function listLocalPackages(kind: AddPackageKind, agent?: PluginAgent): Promise<LocalPackage[]> {
  if (kind === 'skill') return listLocalSkills();
  if (agent !== 'claude-code' && agent !== 'codex') throw new Error('agent must be claude-code or codex');
  return listLocalPlugins(agent);
}

function yamlString(text: string): string {
  return JSON.stringify(text.replace(/\s+/g, ' ').trim());
}

/** 手动创建的 SKILL.md：头里写 name / description（Codex 两个都要），正文原样。 */
export function buildSkillMd(name: string, description: string, content: string): string {
  const body = content.replace(/^---\r?\n[\s\S]*?\r?\n---[ \t]*\r?\n?/, '').trimStart();
  return `---\nname: ${yamlString(name)}\ndescription: ${yamlString(description)}\n---\n\n${body}`;
}

/** 控制面下载失败的错误码 → 给用户看的话；链接指错时带上服务端的原话（会说仓库里有几个）。 */
export function fetchErrorText(err: unknown, kind: AddPackageKind): string {
  const noun = kind === 'skill' ? 'Skill' : '插件';
  const code = err instanceof TeamHttpError ? err.code : '';
  const raw = err instanceof Error ? err.message : String(err);
  switch (code) {
    case 'team_skill_import_unsupported':
      return kind === 'skill'
        ? '只支持 github.com、skills.sh、clawhub.ai 的链接。'
        : '插件只支持 github.com 上的插件文件夹链接。';
    case 'team_skill_import_unavailable':
      return `Server 下载不到这个${noun}（可能无法访问外网）。可以先下载到本机，再用「从本地导入」。（${raw}）`;
    case 'team_skill_import_not_found':
      return '这个链接下没有找到内容。';
    case 'team_skill_import_invalid':
      return `这个链接没有指向单个${noun}：${raw}`;
    case 'team_skill_too_large':
      return `${noun}太大了：${raw}`;
    default:
      return raw;
  }
}

/** 临时 zip 目录：打包 / 解码都落盘，安装后整个目录删掉。 */
async function withTempPackageZip<T>(
  write: (file: string) => Promise<void>,
  run: (file: string) => Promise<T>,
): Promise<T> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'kwork-package-'));
  const file = path.join(dir, `${randomUUID()}.zip`);
  try {
    await write(file);
    return await run(file);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * 包名交给节点从 SKILL.md / plugin.json 里取，和「从本地导入」一致。技能「从来源更新」带上现有目录名
 * （`req.name`），覆盖的就是这一份；插件名必须等于 plugin.json 里的，不传。
 *
 * 技能走本地临时 zip → 流式上传 → RPC 只传 archive_path（节点已支持），不再把整包
 * base64 塞进 RPC。插件节点还没有 archive_path 支持，保留原 zipBytes 路径。
 */
async function installZip(req: AddPackageRequest, agent: PluginAgent | undefined, zipPath: string) {
  if (req.kind === 'plugin') {
    const zipBytes = await fs.promises.readFile(zipPath);
    await validatePluginZip(zipBytes, agent!);
    return awbInstallPluginPackage({ agent: agent!, zipBytes, overwrite: req.overwrite });
  }
  return awbInstallSkillPackage({
    zipPath,
    overwrite: req.overwrite,
    ...(req.source === 'url' && req.name ? { name: req.name } : {}),
  });
}

/** `seen.name` 记下已知的名字，同名冲突时给界面提示用。 */
async function install(req: AddPackageRequest, seen: { name: string }): Promise<{ name: string }> {
  const agent = req.kind === 'plugin' ? req.agent : undefined;
  if (req.kind === 'plugin' && agent !== 'claude-code' && agent !== 'codex') {
    throw new Error('agent must be claude-code or codex');
  }
  if (req.source === 'manual') {
    if (req.kind !== 'skill') throw new Error('插件不支持手动创建');
    const name = req.name?.trim() ?? '';
    if (!name) throw new Error('请填写 Skill 名称');
    seen.name = name;
    if (!req.content?.trim()) throw new Error('SKILL.md 内容不能为空');
    if ((req.description ?? '').length > 1024) throw new Error('描述不能超过 1024 个字符');
    return awbInstallSkill({
      skillMd: buildSkillMd(name, req.description ?? '', req.content),
      name,
      overwrite: req.overwrite,
    });
  }
  if (req.source === 'url') {
    const url = req.url?.trim() ?? '';
    if (!url) throw new Error('请填写 URL');
    const fetched = await teamRequest<{ name: string; archive_base64: string }>('POST', '/team/v1/skills/fetch-url', {
      url,
      kind: req.kind,
      ...(agent ? { agent } : {}),
    }).catch((err: unknown) => {
      throw new Error(fetchErrorText(err, req.kind));
    });
    seen.name = fetched.name;
    return withTempPackageZip(
      (file) => fs.promises.writeFile(file, Buffer.from(fetched.archive_base64, 'base64')),
      (file) => installZip(req, agent, file),
    );
  }
  // 本机复制：只认这次扫得到的目录，不接受界面随便给的路径。插件安装目录名是版本号，
  // 不能按「目录名 = 插件名」校验目录，打成根上就是插件的 zip 后再校验
  const listed = await listLocalPackages(req.kind, agent);
  const hit = listed.find((p) => p.path === req.path);
  if (!hit) throw new Error('本机找不到这个 Skill / 插件，刷新列表后再试');
  seen.name = hit.name;
  const root = req.kind === 'skill' ? await findSkillPackageRoot(await fs.promises.realpath(hit.path)) : hit.path;
  return withTempPackageZip(
    async (file) => {
      await zipDirectoryContentsToFile(root, file);
    },
    (file) => installZip(req, agent, file),
  );
}

export async function addPackage(req: AddPackageRequest): Promise<AddPackageResult> {
  const seen = { name: '' };
  try {
    const out = await install(req, seen);
    return { conflict: false, name: out.name || seen.name };
  } catch (err) {
    const code = (err as { code?: unknown })?.code;
    if (typeof code === 'string' && CONFLICT_CODES.has(code)) return { conflict: true, name: seen.name };
    throw err;
  }
}
