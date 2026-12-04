/**
 * Slash command palette helper —— ChatInput `/` 三源汇总 + dispatch。
 *
 * 三源 (palette refactor) + AWB 第四源:
 *   - desktop       : main 进程 DesktopCommandRegistry, 通过 IPC 拉取
 *   - agent-builtin : agent 子类硬编码白名单, 通过 IPC 拉取
 *   - agent-skill   : agent 用户/项目目录扫描, 通过 IPC 拉取（AWB 走 skill_list）
 *   - agent-plugin  : Server 托管会话(awb:// 与 ssh://)两个引擎都走, 按 engine 调
 *                     plugin_list 取插件导出的技能/命令, 不混进 skill_list(codex 的
 *                     skills/list 会把 plugins/cache 下的技能整体挡掉)
 *
 * 合并成 UnifiedCommand[] 给 SlashCommandPalette 渲染。
 * dispatch 时按 cmd.kind 分流:
 *   - 'desktop'        → executeDesktopCommand IPC (main 那边广播 DESKTOP_COMMAND_TRIGGERED)
 *   - 'agent-builtin'  → 当 prompt 前缀 send 给当前 session
 *   - 'agent-skill'    → 同 agent-builtin（含 source=plugin 的远程插件导出）
 *
 * 模块本身 UI-agnostic, 不依赖 React; SlashCommandPalette / ChatInput / CCAgentSessionView
 * 各自消费这里的纯函数, 方便单测。
 */
// Modified by the Kwork project.

import type { UnifiedCommand, AgentKind } from '@cindy/maker-core';

import { isAwbBackedWorkdir } from '@/../shared/awbProfile';
import { createLogger } from '@/lib/logger';

const log = createLogger('SlashCommands');
// Diagnostics only: retain at most 256 name/kind conflicts per renderer lifetime.
// Once full, suppress new conflicts too rather than evicting and repeating old warnings.
const warnedCommandConflicts = new Set<string>();
const shadowedUnavailableSkillsByCommands = new WeakMap<UnifiedCommand[], Set<string>>();

export type { UnifiedCommand } from '@cindy/maker-core';

export const PI_RUNTIME_SKILL_RETRY_DELAYS_MS = [100, 250, 500, 1_000, 2_000, 4_000] as const;

export function isSlashCommandUnavailable(command: UnifiedCommand): boolean {
  return command.kind === 'agent-skill'
    && command.scope === 'repo'
    && command.runtimeStatus === 'discovered';
}

export function hasAvailableSlashCommand(commands: readonly UnifiedCommand[]): boolean {
  return commands.some((command) => !isSlashCommandUnavailable(command));
}

export function slashCommandInvocationName(command: UnifiedCommand): string {
  return command.kind === 'agent-skill' && command.runtimeCommandName
    ? command.runtimeCommandName
    : command.name;
}

type SlashCommandTranslate = (
  key: string,
  options?: { defaultValue?: string },
) => string;

function isLocalizableSlashCommand(command: {
  kind?: string;
  source?: string;
}): boolean {
  return (
    command.kind === 'desktop'
    || command.kind === 'agent-builtin'
    || command.source === 'desktop'
    || command.source === 'agent-builtin'
  );
}

/**
 * 自带命令说明走 locale；技能 / 插件 / 未知名回退 IPC 原文。
 * `/plan` 没有 commands.plan key，继续用调用方塞进 description 的 planMode.menuItem。
 */
export function localizeSlashCommandDescription(
  command: {
    name?: string;
    description?: string | null;
    kind?: string;
    source?: string;
  },
  t: SlashCommandTranslate,
): string {
  const fallback = typeof command.description === 'string' ? command.description : '';
  if (!isLocalizableSlashCommand(command)) return fallback;
  const name = typeof command.name === 'string' ? command.name.trim() : '';
  if (!name) return fallback;
  if (name === 'compact' && (command.kind ?? command.source) === 'desktop') {
    return t('ccAgent.sidebar.sessionMenu.compact', { defaultValue: fallback });
  }
  return t(`commandPalette.commands.${name}`, { defaultValue: fallback });
}

/**
 * Palette selection already inserts runtimeCommandName. Apply the same mapping
 * to a matching command that the user typed or pasted directly before send.
 */
export function rewriteAgentSkillInvocationForDispatch(
  message: string,
  command: UnifiedCommand | undefined,
): string {
  if (
    !command ||
    command.kind !== 'agent-skill' ||
    !command.runtimeCommandName ||
    isSlashCommandUnavailable(command)
  ) {
    return message;
  }
  const match = message.match(/^\/(\S+)([\s\S]*)$/);
  if (!match || match[1].toLowerCase() !== command.name.toLowerCase()) return message;
  return `/${command.runtimeCommandName}${match[2]}`;
}

/**
 * Rebase persisted/render-only inline ranges after the leading slash-command
 * token grows or shrinks during runtime alias rewriting.
 */
export function rebaseInlineRangesAfterSlashCommandRewrite<T extends { start: number; end: number }>(
  ranges: readonly T[],
  originalMessage: string,
  rewrittenMessage: string,
): T[] {
  if (originalMessage === rewrittenMessage) return [...ranges];
  const originalCommand = originalMessage.match(/^\/\S+/)?.[0];
  const rewrittenCommand = rewrittenMessage.match(/^\/\S+/)?.[0];
  if (!originalCommand || !rewrittenCommand) return [...ranges];

  const boundary = originalCommand.length;
  const delta = rewrittenCommand.length - boundary;
  if (delta === 0) return [...ranges];
  return ranges.map((range) => ({
    ...range,
    start: range.start >= boundary ? range.start + delta : range.start,
    end: range.end >= boundary ? range.end + delta : range.end,
  }));
}

/** First available command index, or 0 when nothing is available/present. */
export function firstAvailableSlashCommandIndex(commands: readonly UnifiedCommand[]): number {
  const index = commands.findIndex((command) => !isSlashCommandUnavailable(command));
  return index >= 0 ? index : 0;
}

/** Move with wraparound while skipping unavailable discovered project skills. */
export function nextAvailableSlashCommandIndex(
  commands: readonly UnifiedCommand[],
  current: number,
  delta: 1 | -1,
): number {
  if (commands.length === 0) return current;
  let index = current;
  for (let step = 0; step < commands.length; step++) {
    index = (index + delta + commands.length) % commands.length;
    if (!isSlashCommandUnavailable(commands[index])) return index;
  }
  return current;
}

export type SlashCommandRosterStatus = 'loading' | 'refreshing' | 'ready' | 'error';

export interface SlashCommandRosterState {
  contextKey: string;
  status: SlashCommandRosterStatus;
  commands: UnifiedCommand[];
}

/** Stable empty roster for initial and cross-context renders. */
export const EMPTY_SLASH_COMMANDS: UnifiedCommand[] = [];

export function beginSlashCommandRosterLoad(
  current: SlashCommandRosterState,
  contextKey: string,
): SlashCommandRosterState {
  if (
    current.contextKey === contextKey &&
    (current.status === 'ready' || current.status === 'refreshing')
  ) {
    return { ...current, status: 'refreshing' };
  }
  return { contextKey, status: 'loading', commands: EMPTY_SLASH_COMMANDS };
}

export function failSlashCommandRosterLoad(
  current: SlashCommandRosterState,
  contextKey: string,
): SlashCommandRosterState {
  if (current.contextKey === contextKey && current.status === 'refreshing') {
    return { ...current, status: 'ready' };
  }
  return { contextKey, status: 'error', commands: EMPTY_SLASH_COMMANDS };
}

export function isSlashCommandRosterReady(
  state: SlashCommandRosterState,
  contextKey: string,
): boolean {
  return (
    state.contextKey === contextKey &&
    (state.status === 'ready' || state.status === 'refreshing')
  );
}

// device-link 远程会话下 desktop 命令**全量可用**:业务语义在「会话归属设备」的命令
// (/goal /learn /cmd)由控制端 main(commands/builtins.ts)按 ctx.deviceId 经隧道路由
// 到被控端对应 channel(maker:goal:* / learn:* / desktop-cmd:run,均在 REMOTE_INVOKE_ALLOWLIST);
// 纯控制端 UI 命令(/help /clear /workflows /jump-session /issue)本就与会话归属无关。
// 历史上这里有一张 DEVICE_LINK_UNAVAILABLE 黑名单(goal/learn,reviewer #354 / Codex #483
// 时代控制端还没有隧道路由)—— 隧道链路打通后已删除;被控端版本过旧不支持对应 channel 时,
// main 会广播 error: 'remote-unsupported',renderer toast 提示,不再静默剔除命令。

/**
 * 合并命令源 → UnifiedCommand[]。
 * 优先级 (同名时谁覆盖谁) : agent-skill > agent-plugin > desktop > agent-builtin。
 *   - agent-skill (个人/工作区) 排第一
 *   - agent-plugin (AWB plugin_list 导出) 其次, 被同名 skill 盖住
 *   - desktop: app 内置功能 (/help, /clear)
 *   - agent-builtin 兜底: agent 自带 (/compact)
 *
 * 同一类目内按 name 字母序; 不同类目之间按上述优先级排。
 */
export function mergeCommands(
  desktop: UnifiedCommand[],
  agentBuiltin: UnifiedCommand[],
  agentSkill: UnifiedCommand[],
  agentPlugin: UnifiedCommand[] = [],
): UnifiedCommand[] {
  const seen = new Set<string>();
  const result: UnifiedCommand[] = [];
  const shadowedUnavailableSkills = new Set<string>();
  const availableSkills = agentSkill.filter((command) => !isSlashCommandUnavailable(command));
  const unavailableSkills = agentSkill.filter(isSlashCommandUnavailable);
  const pluginCommands = agentPlugin.filter((command) => !isSlashCommandUnavailable(command));
  const tiers: UnifiedCommand[][] = [
    availableSkills.sort((a, b) => a.name.localeCompare(b.name)),
    pluginCommands.sort((a, b) => a.name.localeCompare(b.name)),
    [...desktop].sort((a, b) => a.name.localeCompare(b.name)),
    [...agentBuiltin].sort((a, b) => a.name.localeCompare(b.name)),
    unavailableSkills.sort((a, b) => a.name.localeCompare(b.name)),
  ];
  for (const tier of tiers) {
    for (const cmd of tier) {
      if (seen.has(cmd.name)) {
        if (isSlashCommandUnavailable(cmd)) {
          shadowedUnavailableSkills.add(cmd.name.toLowerCase());
        } else {
          const conflict = JSON.stringify([cmd.name, cmd.kind]);
          if (!warnedCommandConflicts.has(conflict) && warnedCommandConflicts.size < 256) {
            warnedCommandConflicts.add(conflict);
            log.warn(`Slash command "/${cmd.name}" already provided by higher-priority tier; skipping ${cmd.kind}.`);
          }
        }
        continue;
      }
      seen.add(cmd.name);
      result.push(cmd);
    }
  }
  if (shadowedUnavailableSkills.size > 0) {
    shadowedUnavailableSkillsByCommands.set(result, shadowedUnavailableSkills);
  }
  return result;
}

function hasShadowedUnavailableSkill(
  commands: UnifiedCommand[],
  commandName: string,
): boolean {
  return shadowedUnavailableSkillsByCommands.get(commands)?.has(commandName.toLowerCase()) ?? false;
}

export function hasUnavailableProjectSkillPreview(commands: UnifiedCommand[]): boolean {
  return commands.some(isSlashCommandUnavailable)
    || (shadowedUnavailableSkillsByCommands.get(commands)?.size ?? 0) > 0;
}

/** Palette section for `/` list — keeps kind/scope visible to the user. */
export type SlashCommandGroupId = 'skills' | 'plugins' | 'app' | 'agent';

export const SLASH_COMMAND_GROUP_ORDER: readonly SlashCommandGroupId[] = [
  'skills',
  'plugins',
  'app',
  'agent',
];

export interface SlashCommandGroup {
  id: SlashCommandGroupId;
  /** Absolute indices into the filtered command list (for keyboard focus). */
  items: Array<{ command: UnifiedCommand; index: number }>;
}

export function slashCommandGroupId(command: UnifiedCommand): SlashCommandGroupId {
  if (command.kind === 'desktop') return 'app';
  if (command.kind === 'agent-builtin') return 'agent';
  if (command.kind === 'agent-skill' && command.source === 'plugin') return 'plugins';
  return 'skills';
}

function slashCommandGroupRank(command: UnifiedCommand): number {
  const rank = SLASH_COMMAND_GROUP_ORDER.indexOf(slashCommandGroupId(command));
  return rank >= 0 ? rank : SLASH_COMMAND_GROUP_ORDER.length;
}

/**
 * 键盘焦点按下标走，面板却按 skills → plugins → app → agent 重排。
 * `/plan` 插在数组第 0 项、画面落在「应用」组时，一下键就会跳到最上面的技能。
 * 过滤结果先排成画面顺序，两组下标才一致。
 */
export function orderSlashCommandsForPalette(
  commands: readonly UnifiedCommand[],
): UnifiedCommand[] {
  if (commands.length <= 1) return commands as UnifiedCommand[];
  let alreadyOrdered = true;
  for (let i = 1; i < commands.length; i++) {
    if (slashCommandGroupRank(commands[i]) < slashCommandGroupRank(commands[i - 1])) {
      alreadyOrdered = false;
      break;
    }
  }
  if (alreadyOrdered) return commands as UnifiedCommand[];
  return commands
    .map((command, index) => ({ command, index }))
    .sort((a, b) => slashCommandGroupRank(a.command) - slashCommandGroupRank(b.command) || a.index - b.index)
    .map((entry) => entry.command);
}

/**
 * 包含过滤(case-insensitive); 精确匹配优先,其次是前缀匹配,最后是普通包含匹配。
 *
 * `/`、`$` 两类命令都复用这套筛选，输入命令中间的关键词也能命中，
 * 与 `@` 资源面板的搜索体验保持一致。
 * 截断后按面板分组排序，保证键盘上下键与画面同一套顺序。
 */
export function filterSlashCommands(
  commands: UnifiedCommand[],
  query: string,
  limit = 25,
): UnifiedCommand[] {
  const q = query.trim().toLowerCase();
  const filtered = q
    ? commands
        .map((command, index) => {
          const name = command.name.toLowerCase();
          const rank = name === q ? 0 : name.startsWith(q) ? 1 : name.includes(q) ? 2 : -1;
          return { command, index, rank };
        })
        .filter((entry) => entry.rank >= 0)
        .sort((a, b) => a.rank - b.rank || a.index - b.index)
        .map((entry) => entry.command)
    : commands;
  const limited = filtered.length > limit ? filtered.slice(0, limit) : filtered;
  return orderSlashCommandsForPalette(limited);
}

type SkillListResult = { success: boolean; skills?: unknown[] };
const pendingSkillLists = new WeakMap<object, Map<string, Promise<SkillListResult>>>();

/** Share only outstanding reads; edits and activation changes remain live. */
function loadPendingSkills(
  key: string | null,
  forceReload: boolean,
  load: () => Promise<SkillListResult>,
): Promise<SkillListResult> {
  const owner = window.electronAPI;
  let pending = pendingSkillLists.get(owner);
  if (!pending) {
    pending = new Map();
    pendingSkillLists.set(owner, pending);
  }
  if (key !== null && !forceReload) {
    const existing = pending.get(key);
    if (existing) return existing;
  }
  const request = load().catch(() => ({ success: false })).finally(() => {
    // An older request must not evict an in-flight forced refresh.
    if (key !== null && pending.get(key) === request) pending.delete(key);
  });
  if (key !== null) pending.set(key, request);
  return request;
}

/**
 * Group a filtered `/` list for section headers.
 * Order: skills → plugins → app → agent (matches mergeCommands priority for empty query).
 * Within a group, preserve the filtered array order (rank/name).
 */
export function groupSlashCommands(commands: readonly UnifiedCommand[]): SlashCommandGroup[] {
  const buckets: Record<SlashCommandGroupId, SlashCommandGroup['items']> = {
    skills: [],
    plugins: [],
    app: [],
    agent: [],
  };
  commands.forEach((command, index) => {
    buckets[slashCommandGroupId(command)].push({ command, index });
  });
  return SLASH_COMMAND_GROUP_ORDER
    .map((id) => ({ id, items: buckets[id] }))
    .filter((group) => group.items.length > 0);
}

/** Right-side meta for skill rows: personal vs project (not raw scanner source). */
export function slashCommandSkillScopeLabel(
  command: UnifiedCommand,
): 'personal' | 'project' | null {
  if (command.kind !== 'agent-skill') return null;
  if (command.source === 'plugin') return null;
  const scope = (command.scope ?? '').toLowerCase();
  if (scope === 'project' || scope === 'repo' || scope === 'workspace') return 'project';
  // user / global / system / empty → personal (AWB default install surface)
  return 'personal';
}

/**
 * 拉四路 IPC(desktop / builtin / skill / plugin), 合并成 UnifiedCommand[]。
 *
 * - 任何一路失败按空列表处理(已在 main 端做 try/catch + 返回 success:false), 不阻塞 palette。
 * - workingDir 为空时 Claude 仍扫描全局 skills。
 * - SSH remote 由 opts.skipAgentSkills 显式禁用扫描,避免读取控制端本机 skills。
 */
export async function loadAllCommands(
  agentKind: AgentKind,
  workingDir: string | null | undefined,
  opts?: { forceReload?: boolean; skipAgentSkills?: boolean; sessionId?: string },
  deviceId?: string,
): Promise<UnifiedCommand[]> {
  const api = window.electronAPI.maker;
  // 用 unknown[] 收口三源的不同原生形状(隧道返 unknown、本地返各自命令/技能类型),
  // 末尾统一 `as UnifiedCommand[]`(与改造前同款收口)。
  type CmdRes = { success: boolean; commands?: unknown[] };

  // device-link「以被控端为准」:agent-builtin / agent-skill 是被控端**该会话**的能力,远程时经隧道
  // 从被控端读(channel 已 allowlist,workingDir 是被控端路径,扫描在被控端跑正确)。
  // desktop 命令**始终本地** —— 它是控制端 app 的 UI 动作(execute-desktop-command 不可隧道,见 D2)。
  const desktopP: Promise<CmdRes> = api.listDesktopCommands().catch(() => ({ success: false }));
  const builtinP: Promise<CmdRes> = (
    deviceId
      ? (window.electronAPI.deviceLink.invoke(deviceId, 'maker:list-agent-commands', [agentKind]) as Promise<CmdRes>)
      : api.listAgentCommands(agentKind)
  ).catch(() => ({ success: false }));
  const shouldLoadSkills = !opts?.skipAgentSkills;
  const skillParams = {
    ...(workingDir ? { workingDir } : {}),
    ...(opts?.forceReload !== undefined ? { forceReload: opts.forceReload } : {}),
    ...(opts?.sessionId ? { sessionId: opts.sessionId } : {}),
  };
  const skillP: Promise<SkillListResult> = shouldLoadSkills
    ? loadPendingSkills(
        opts?.sessionId ? JSON.stringify([agentKind, deviceId || null, workingDir || null, opts.sessionId]) : null,
        opts?.forceReload === true,
        () => deviceId
          ? (window.electronAPI.deviceLink.invoke(deviceId, 'maker:list-agent-skills', [
              agentKind,
              skillParams,
            ]) as Promise<SkillListResult>)
          : api.listAgentSkills(agentKind, skillParams),
      )
    : Promise.resolve({ success: true, skills: [] });
  // 这里取的是插件导出的技能/命令,不是插件本身装没装。两个引擎都拉这一路。
  // codex 侧不能改走它的 skills/list:`isPaletteVisibleCodexSkill`
  // (maker-core/agents/codex/index.ts)按设计把 plugins/cache 下的技能挡在面板外
  // ——那条正则分不清「用户自己装的插件」和「codex 自带的 computer-use / browser」,
  // 上游选的是整体不露。平台装的插件本来就不该跟着一起藏,所以这里按 engine 直接问
  // Server 要插件目录(与插件详情页同一个数据源),而不是去松上游的过滤。
  // 工作目录按 isAwbBackedWorkdir 判:`ssh://host/dir` 项目的 agent 同样跑在这台
  // Server 上,只判 `awb://` 会让 SSH 项目一条插件命令都看不到。
  const pluginAgent: 'claude-code' | 'codex' | null =
    !isAwbBackedWorkdir(workingDir) || (agentKind !== 'claude-code' && agentKind !== 'codex')
      ? null
      : agentKind;
  const pluginP: Promise<UnifiedCommand[]> = pluginAgent
    ? window.electronAPI.awb
        .listPlugins(pluginAgent)
        .then((res) =>
          (Array.isArray(res.commands) ? res.commands : []).flatMap((item) => {
            const name = String(item?.name ?? '').trim();
            if (!name) return [];
            // 面板行显示的名字就是运行时真名。两个引擎都把插件技能注册成
            // `<plugin>:<skill>`(codex 的 skills/list 也报这个名字),只显示 Server 那份
            // 裸名会让用户看到的名字根本敲不出来——行里写 `ponytail-help`,敲下去两边都不认。
            const runtimeName = item.runtimeCommandName || name;
            return [{
              kind: 'agent-skill' as const,
              name: runtimeName,
              description: item.description,
              source: 'plugin' as const,
              path: item.path,
              scope: 'global' as const,
              runtimeCommandName: runtimeName,
            } satisfies UnifiedCommand];
          }),
        )
        .catch(() => [])
    : Promise.resolve([]);

  const [desktopRes, builtinRes, skillRes, agentPlugin] = await Promise.all([
    desktopP,
    builtinP,
    skillP,
    pluginP,
  ]);

  const desktop = (desktopRes.success && desktopRes.commands ? [...desktopRes.commands] : []) as UnifiedCommand[];
  const agentBuiltin = (builtinRes.success && builtinRes.commands ? builtinRes.commands : []) as UnifiedCommand[];
  const agentSkill = (skillRes.success && skillRes.skills ? skillRes.skills : []) as UnifiedCommand[];
  if (agentKind === 'codex' && opts?.sessionId) {
    // Codex 手动压缩用原生 RPC，由会话视图直接执行。
    desktop.push({ kind: 'desktop', name: 'compact', description: 'Compact the current context.' });
  }
  return mergeCommands(desktop, agentBuiltin, agentSkill, agentPlugin);
}

/**
 * A Pi runtime catalog may finish after the palette/dispatch snapshot was
 * created. Recheck desktop hits before executing them so a newly loaded
 * same-name project skill keeps command ownership.
 */
export async function reconcilePiRuntimeCommandForDispatch(params: {
  agentKind: AgentKind;
  sessionId?: string;
  commandName: string;
  commands: UnifiedCommand[];
  reload: () => Promise<UnifiedCommand[]>;
}): Promise<{ command: UnifiedCommand | undefined; commands: UnifiedCommand[] }> {
  const findCommand = (commands: UnifiedCommand[]) => commands.find(
    (command) => command.name.toLowerCase() === params.commandName.toLowerCase(),
  );
  const current = findCommand(params.commands);
  const shouldReload = !current
    || current.kind === 'desktop'
    || isSlashCommandUnavailable(current);
  if (params.agentKind !== 'pi' || !params.sessionId || !shouldReload) {
    return { command: current, commands: params.commands };
  }
  try {
    const refreshed = await params.reload();
    const refreshedCommand = findCommand(refreshed);
    return refreshedCommand || !current
      ? { command: refreshedCommand, commands: refreshed }
      : { command: current, commands: params.commands };
  } catch {
    return { command: current, commands: params.commands };
  }
}

export async function reconcilePiRuntimeCommandForDispatchWithRetry(params: {
  agentKind: AgentKind;
  sessionId?: string;
  commandName: string;
  commands: UnifiedCommand[];
  reload: () => Promise<UnifiedCommand[]>;
  prepareRuntime?: () => Promise<void>;
  retryDelaysMs?: readonly number[];
  sleep?: (delayMs: number) => Promise<void>;
}): Promise<{ command: UnifiedCommand | undefined; commands: UnifiedCommand[] }> {
  if (params.agentKind !== 'pi' || !params.sessionId) {
    return reconcilePiRuntimeCommandForDispatch(params);
  }
  const retryDelaysMs = params.retryDelaysMs ?? PI_RUNTIME_SKILL_RETRY_DELAYS_MS;
  const sleep = params.sleep ?? ((delayMs: number) => new Promise<void>(
    (resolve) => window.setTimeout(resolve, delayMs),
  ));
  const current = params.commands.find(
    (command) => command.name.toLowerCase() === params.commandName.toLowerCase(),
  );
  const shouldPrepareRuntime = !current
    || current.kind === 'desktop'
    || isSlashCommandUnavailable(current);
  if (
    params.agentKind === 'pi'
    && params.sessionId
    && params.prepareRuntime
    && shouldPrepareRuntime
  ) {
    await params.prepareRuntime();
  }
  let result = await reconcilePiRuntimeCommandForDispatch(params);
  for (const delayMs of retryDelaysMs) {
    const shouldRetry = result.command !== undefined && (
      isSlashCommandUnavailable(result.command)
      || (
        result.command.kind === 'desktop'
        && hasShadowedUnavailableSkill(result.commands, params.commandName)
      )
    );
    if (!shouldRetry) return result;
    await sleep(delayMs);
    result = await reconcilePiRuntimeCommandForDispatch({
      ...params,
      commands: result.commands,
    });
  }
  return result;
}

/**
 * Dispatch context —— 调用方(handleSend)透传 session 上下文给 main。
 * desktop 命令的 execute 拿到这些信息决定怎么响应。
 */
export interface DispatchContext {
  sessionId?: string;
  workingDir?: string;
  /** `/name args...` 中 name 后面的剩余文本; 没有则空串。 */
  args?: string;
  /** device-link 远程会话的归属设备 id(本机会话缺省)。main 侧 /goal /learn /cmd
   *  据此把业务体经隧道路由到被控端执行。 */
  deviceId?: string;
}

/**
 * Dispatch 一条命中的命令 ——
 *   - 'desktop'        → executeDesktopCommand IPC, 不 send 给 agent
 *   - 'agent-builtin'  → 调 sendToAgent 把 `/name args` 当 prompt 前缀发出去
 *   - 'agent-skill'    → 同 agent-builtin
 *
 * 返回 'handled-locally' 表示已处理(调用方应阻止默认 send 行为);
 * 返回 'forward-to-agent' 表示让调用方继续走默认 send 路径。
 */
export type DispatchResult = 'handled-locally' | 'forward-to-agent';

export async function dispatchCommand(
  cmd: UnifiedCommand,
  ctx: DispatchContext,
): Promise<DispatchResult> {
  if (cmd.kind === 'desktop') {
    try {
      await window.electronAPI.maker.executeDesktopCommand(cmd.name, {
        ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
        ...(ctx.workingDir ? { workingDir: ctx.workingDir } : {}),
        ...(ctx.args ? { args: ctx.args } : {}),
        ...(ctx.deviceId ? { deviceId: ctx.deviceId } : {}),
      });
    } catch (err) {
      log.warn(
        `executeDesktopCommand /${cmd.name} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return 'handled-locally';
  }
  // agent-builtin / agent-skill —— 让调用方把原文 send 出去, 自己不动
  return 'forward-to-agent';
}
