/**
 * loadAllCommands 的 deviceId 透传单测(device-link「以被控端为准」)。
 * 远程会话:agent-builtin / agent-skill 走隧道从被控端读;desktop 命令列表始终本地
 * (控制端 UI,见 D2),且**全量可用** —— /goal /learn /cmd 的业务体由 main 按
 * ctx.deviceId 隧道路由到被控端,不再有静态黑名单剔除。
 */
// Modified by the Kwork project.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadAllCommands } from '@/lib/slashCommands';

beforeEach(() => {
  vi.unstubAllGlobals();
});

function c(name: string, kind: string) {
  return { name, kind } as unknown as import('@cindy/maker-core').UnifiedCommand;
}

function stubElectron() {
  // desktop 含 goal:device-link 远程会话下同样保留(main 按 ctx.deviceId 隧道路由到被控端)。
  const listDesktopCommands = vi.fn(async () => ({
    success: true,
    commands: [c('help', 'desktop'), c('goal', 'desktop')],
  }));
  const listAgentCommands = vi.fn(async () => ({ success: true, commands: [c('compact', 'agent-builtin')] }));
  const listAgentSkills = vi.fn(async () => ({ success: true, skills: [c('localskill', 'agent-skill')] }));
  // 插件导出的技能名与列出的别名不同名:面板行必须用后者(见 loadAllCommands)。
  const listPlugins = vi.fn(async () => ({
    plugins: [],
    commands: [{ name: 'ponytail-help', runtimeCommandName: 'ponytail:ponytail-help' }],
  }));
  const invoke = vi.fn(async (_deviceId: string, channel: string) => {
    if (channel === 'maker:list-agent-commands') return { success: true, commands: [c('host-cmd', 'agent-builtin')] };
    if (channel === 'maker:list-agent-skills') return { success: true, skills: [c('host-skill', 'agent-skill')] };
    return { success: false };
  });
  vi.stubGlobal('window', {
    electronAPI: {
      maker: { listDesktopCommands, listAgentCommands, listAgentSkills },
      deviceLink: { invoke },
      awb: { listPlugins },
    },
  });
  return { listDesktopCommands, listAgentCommands, listAgentSkills, listPlugins, invoke };
}

describe('Codex /compact command', () => {
  it.each(['awb://workspace', 'ssh://host/project'])(
    'offers manual compaction in a Codex session in %s',
    async (workingDir) => {
      const { listAgentCommands } = stubElectron();
      listAgentCommands.mockResolvedValueOnce({ success: true, commands: [] });
      const commands = await loadAllCommands('codex', workingDir, { sessionId: 'codex-session' });
      expect(commands.find((command) => command.name === 'compact')).toMatchObject({
        kind: 'desktop',
      });
    },
  );

  it('keeps a same-name user skill ahead of the Codex command', async () => {
    const { listAgentSkills } = stubElectron();
    const skill = c('compact', 'agent-skill');
    listAgentSkills.mockResolvedValueOnce({ success: true, skills: [skill] });
    const commands = await loadAllCommands('codex', '/w', { sessionId: 'codex-session' });
    expect(commands.filter((command) => command.name === 'compact')).toEqual([skill]);
  });

  it('leaves the Claude command in its own engine and excludes the Codex command from new drafts', async () => {
    const { listAgentCommands } = stubElectron();
    listAgentCommands.mockResolvedValueOnce({ success: true, commands: [] });
    const draft = await loadAllCommands('codex', '/w');
    expect(draft.some((command) => command.name === 'compact')).toBe(false);

    const claude = await loadAllCommands('claude-code', '/w', { sessionId: 'claude-session' });
    expect(claude.find((command) => command.name === 'compact')).toMatchObject({
      kind: 'agent-builtin',
    });
  });
});

describe('loadAllCommands deviceId', () => {
  // Unit: task view and composer can ask for the same roster before either
  // request finishes. Existing routing tests only make sequential calls.
  // A refresh must still return a fresh roster, and a later read must see edits.
  it('shares in-flight skill reads while a forced refresh supersedes the older flight', async () => {
    const s = stubElectron();
    let finishOld!: (value: Awaited<ReturnType<typeof s.listAgentSkills>>) => void;
    let finishFresh!: typeof finishOld;
    s.listAgentSkills.mockImplementationOnce(() => new Promise((resolve) => { finishOld = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { finishFresh = resolve; }));
    const first = loadAllCommands('claude-code', '/w', { sessionId: 'shared-read' });
    const second = loadAllCommands('claude-code', '/w', { sessionId: 'shared-read' });
    expect(s.listAgentSkills).toHaveBeenCalledTimes(1);
    const refresh = loadAllCommands('claude-code', '/w', { sessionId: 'shared-read', forceReload: true });
    expect(s.listAgentSkills).toHaveBeenCalledTimes(2);
    finishOld({ success: true, skills: [c('old', 'agent-skill')] });
    expect((await first).some((x) => x.name === 'old')).toBe(true);
    expect((await second).some((x) => x.name === 'old')).toBe(true);
    const duringRefresh = loadAllCommands('claude-code', '/w', { sessionId: 'shared-read' });
    expect(s.listAgentSkills).toHaveBeenCalledTimes(2);
    finishFresh({ success: true, skills: [c('fresh', 'agent-skill')] });
    for (const result of await Promise.all([refresh, duringRefresh])) {
      expect(result.some((x) => x.name === 'fresh')).toBe(true);
      expect(result.some((x) => x.name === 'old')).toBe(false);
    }
    expect((await loadAllCommands('claude-code', '/w', { sessionId: 'shared-read' }))
      .some((x) => x.name === 'localskill')).toBe(true);
    expect(s.listAgentSkills).toHaveBeenCalledTimes(3);
  });

  it('does not share skill reads across a task, folder, agent or device boundary', async () => {
    const s = stubElectron();
    const results = await Promise.all([
      loadAllCommands('claude-code', '/w', { sessionId: 'one' }),
      loadAllCommands('claude-code', '/w', { sessionId: 'two' }),
      loadAllCommands('claude-code', '/other', { sessionId: 'one' }),
      loadAllCommands('codex', '/w', { sessionId: 'one' }),
      loadAllCommands('claude-code', '/w', { sessionId: 'one' }, 'remote-one'),
      loadAllCommands('claude-code', '/w', { sessionId: 'one' }, 'remote-two'),
    ]);
    expect(s.listAgentSkills).toHaveBeenCalledTimes(4);
    expect(s.invoke.mock.calls.filter((call) => call[1] === 'maker:list-agent-skills')).toHaveLength(2);
    expect(results.slice(0, 4).every((commands) => commands.some((x) => x.name === 'localskill'))).toBe(true);
    expect(results.slice(4).every((commands) => commands.some((x) => x.name === 'host-skill'))).toBe(true);
  });

  // Unit: a rejected shared IPC must not poison subsequent reads after recovery.
  it('retries after a shared skill read fails', async () => {
    const s = stubElectron();
    s.listAgentSkills.mockRejectedValueOnce(new Error('temporarily disconnected'));
    const results = await Promise.all([
      loadAllCommands('claude-code', '/w', { sessionId: 'retry-read' }),
      loadAllCommands('claude-code', '/w', { sessionId: 'retry-read' }),
    ]);
    expect(s.listAgentSkills).toHaveBeenCalledTimes(1);
    expect(results.every((commands) => commands.some((x) => x.name === 'help'))).toBe(true);
    expect(results.every((commands) => !commands.some((x) => x.name === 'localskill'))).toBe(true);
    expect((await loadAllCommands('claude-code', '/w', { sessionId: 'retry-read' }))
      .some((x) => x.name === 'localskill')).toBe(true);
    expect(s.listAgentSkills).toHaveBeenCalledTimes(2);
  });

  it('本地会话(无 deviceId):三源全本地,不碰隧道', async () => {
    const s = stubElectron();
    const cmds = await loadAllCommands('claude-code', '/w', { sessionId: 'local-session' });
    expect(s.invoke).not.toHaveBeenCalled();
    expect(s.listAgentCommands).toHaveBeenCalledWith('claude-code');
    expect(s.listAgentSkills).toHaveBeenCalledWith('claude-code', {
      workingDir: '/w',
      sessionId: 'local-session',
    });
    // 本地会话:goal 命令保留(可对本地 session 设目标)。
    expect(cmds.map((x) => x.name).sort()).toEqual(['compact', 'goal', 'help', 'localskill']);
  });

  it('本地 Claude 新对话 workingDir=null 时仍加载全局 skills', async () => {
    const s = stubElectron();
    const cmds = await loadAllCommands('claude-code', null);

    expect(s.invoke).not.toHaveBeenCalled();
    expect(s.listAgentSkills).toHaveBeenCalledWith('claude-code', {});
    expect(cmds.some((x) => x.name === 'localskill')).toBe(true);
  });

  it('SSH remote 用 skipAgentSkills 显式关闭控制端本机 skill 扫描', async () => {
    const s = stubElectron();
    const cmds = await loadAllCommands('claude-code', null, { skipAgentSkills: true });

    expect(s.listAgentSkills).not.toHaveBeenCalled();
    expect(s.invoke).not.toHaveBeenCalledWith(
      expect.anything(),
      'maker:list-agent-skills',
      expect.anything(),
    );
    expect(cmds.some((x) => x.kind === 'agent-skill')).toBe(false);
  });

  it('本地 Codex 新对话 workingDir=null 时仍加载全局 skills', async () => {
    const s = stubElectron();
    const cmds = await loadAllCommands('codex', null);

    expect(s.listAgentSkills).toHaveBeenCalledWith('codex', {});
    expect(cmds.some((x) => x.name === 'localskill')).toBe(true);
  });

  it('远程会话:agent-builtin / agent-skill 走隧道,desktop 仍本地', async () => {
    const s = stubElectron();
    const cmds = await loadAllCommands(
      'claude-code',
      '/host/path',
      { sessionId: 'remote-session' },
      'dev-1',
    );
    // desktop 始终本地
    expect(s.listDesktopCommands).toHaveBeenCalled();
    // agent-builtin / agent-skill 不走本地、走隧道
    expect(s.listAgentCommands).not.toHaveBeenCalled();
    expect(s.listAgentSkills).not.toHaveBeenCalled();
    expect(s.invoke).toHaveBeenCalledWith('dev-1', 'maker:list-agent-commands', ['claude-code']);
    expect(s.invoke).toHaveBeenCalledWith('dev-1', 'maker:list-agent-skills', [
      'claude-code',
      { workingDir: '/host/path', sessionId: 'remote-session' },
    ]);
    // 结果 = 本地 desktop(help + goal,远程会话不再剔除)+ 被控端 builtin(host-cmd)+ 被控端 skill(host-skill)
    expect(cmds.map((x) => x.name).sort()).toEqual(['goal', 'help', 'host-cmd', 'host-skill']);
    // device-link 下 /goal 保留:业务体经隧道到被控端 goal-host,palette 正常展示。
    expect(cmds.some((x) => x.name === 'goal')).toBe(true);
  });

  it('device-link Claude 新对话 workingDir=null 时从被控端加载全局 skills', async () => {
    const s = stubElectron();
    const cmds = await loadAllCommands('claude-code', null, undefined, 'dev-1');

    expect(s.listAgentSkills).not.toHaveBeenCalled();
    expect(s.invoke).toHaveBeenCalledWith('dev-1', 'maker:list-agent-skills', [
      'claude-code',
      {},
    ]);
    expect(cmds.some((x) => x.name === 'host-skill')).toBe(true);
  });

  it('AWB workdir 单独拉 plugin_list，不走 skill_list', async () => {
    const s = stubElectron();
    const cmds = await loadAllCommands('claude-code', 'awb://demo', { sessionId: 'awb-session' });
    expect(s.listPlugins).toHaveBeenCalled();
    expect(s.listAgentSkills).toHaveBeenCalled();
    // 面板行写运行时真名 `ponytail:ponytail-help`,不是 Server 那份裸别名——写裸名的话
    // 用户照着一敲两个引擎都不认。
    const plugin = cmds.find((x) => x.kind === 'agent-skill' && x.source === 'plugin');
    expect(plugin?.name).toBe('ponytail:ponytail-help');
    expect(plugin?.kind).toBe('agent-skill');
    expect(cmds.some((x) => x.name === 'ponytail-help')).toBe(false);
    expect(cmds.some((x) => x.name === 'localskill')).toBe(true);
  });

  it('ssh:// 项目同样拉 plugin_list —— agent 跑在同一台 Server 上', async () => {
    const s = stubElectron();
    const cmds = await loadAllCommands('claude-code', 'ssh://web-1/srv/app', {
      sessionId: 'ssh-session',
    });
    expect(s.listPlugins).toHaveBeenCalled();
    expect(cmds.some((x) => x.name === 'ponytail:ponytail-help')).toBe(true);
  });

  it('非 Server workdir 不请求 plugin_list', async () => {
    const s = stubElectron();
    await loadAllCommands('claude-code', '/w', { sessionId: 'local-session' });
    expect(s.listPlugins).not.toHaveBeenCalled();
  });

  it('codex 会话同样拉 plugin_list，且按 codex 引擎问 Server', async () => {
    for (const workdir of ['awb://demo', 'ssh://web-1/srv/app']) {
      const s = stubElectron();
      const cmds = await loadAllCommands('codex', workdir, { sessionId: 'codex-session' });
      // codex 的插件技能进不了 agent-skill 那一路(上游按 plugins/cache 路径整体过滤),
      // 所以这一路是它们在面板里唯一的来源,必须按 codex 引擎拉。
      expect(s.listPlugins).toHaveBeenCalledWith('codex');
      expect(cmds.some((x) => x.kind === 'agent-skill' && x.name === 'ponytail:ponytail-help' && x.source === 'plugin')).toBe(true);
    }
  });
});
