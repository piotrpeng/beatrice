// Modified by the Kwork project.
import { describe, expect, it } from 'vitest';

import {
  getDesktopClaudeAllowedTools,
  getDesktopClaudeMcpAskModeTools,
  getDesktopClaudeMcpSkipApprovalTools,
  getDesktopClaudeReadOnlyAllowedTools,
  getDesktopMcpToolApprovalPolicy,
} from '../mcp-tool-approval-policy.js';

describe('desktop Claude read-only allowlist', () => {
  it('allows only explicitly reviewed read-only tools', () => {
    const tools = getDesktopClaudeReadOnlyAllowedTools();

    expect(tools).toEqual(
      expect.arrayContaining([
        'mcp__cindy__ghost_list',
        'mcp__cindy__ghost_info',
        'mcp__cindy__ghost_forge_guide',
        'mcp__kwork_issue__list_tools',
        'mcp__cindy_slack__slack_status',
      ]),
    );
    expect(tools).not.toEqual(
      expect.arrayContaining([
        'Bash',
        'Edit',
        'Write',
        'Agent',
        'Skill',
        // 外发网络请求(搜索词/URL 出境),与 maker-core READ_ONLY_CLAUDE_TOOLS 边界一致,
        // 不免审批(Greptile P1 security)。
        'WebSearch',
        'WebFetch',
        'mcp__cindy__ghost_call',
        'mcp__kwork_issue__call_tool',
        'mcp__cindy_slack__slack_list_tools',
      ]),
    );
    expect(tools.every((tool) => !tool.includes('*'))).toBe(true);
    expect(tools.every((tool) => !tool.endsWith('__call_tool'))).toBe(true);
  });

  // allowedTools 进 SDK options，属于请求前缀的一部分（maker-core-and-agent-behavior.md
  // §3.1 缓存率）。内容或顺序变化都会打断 prompt cache，所以这里锁死精确顺序，而不是
  // 只做 arrayContaining 的包含性检查。
  it('keeps the exact tool list and order stable for prompt-cache prefix', () => {
    expect(getDesktopClaudeReadOnlyAllowedTools()).toEqual([
      'mcp__cindy__ghost_list',
      'mcp__cindy__ghost_info',
      'mcp__cindy__ghost_forge_guide',
      'mcp__kwork_browser__list_tools',
      'mcp__kwork_computer__list_tools',
      'mcp__cindy_feishu_bot__list_tools',
      'mcp__kwork_scheduler__schedule_list',
      'mcp__kwork_scheduler__schedule_get',
      'mcp__kwork_scheduler__schedule_list_runs',
      'mcp__cindy_ssh__list_tools',
      'mcp__kwork_issue__list_tools',
      'mcp__kwork_ssh__ssh_list_hosts',
      'mcp__kwork_ssh__ssh_host_status',
      'mcp__kwork_docs__read_sheet',
      'mcp__kwork_docs__inspect_pdf',
      'mcp__kwork_memory__memory_list',
      'mcp__kwork_memory__memory_read',
      'mcp__kwork_memory__memory_search',
      'mcp__kwork_memory__session_search',
      'mcp__kwork_helper__list_tools',
      'mcp__cindy_contacts__list_tools',
      'mcp__cindy_slack__slack_status',
    ]);
  });

  it('returns an isolated copy', () => {
    const first = getDesktopClaudeReadOnlyAllowedTools();
    first.push('Bash');
    expect(getDesktopClaudeReadOnlyAllowedTools()).not.toContain('Bash');
  });

  // allowedTools 只是同一份只读声明在 CLI 层的提前短路(省掉 auto 模式的远程分类器)。
  // 两个出口必须来自同一张表, 否则会出现"静态白名单放行、动态策略却弹窗"的自相矛盾。
  it('stays consistent with the shared approval policy', () => {
    for (const tool of getDesktopClaudeReadOnlyAllowedTools()) {
      const [serverName, ...rest] = tool.slice('mcp__'.length).split('__');
      expect(
        getDesktopMcpToolApprovalPolicy({ serverName, toolName: rest.join('__') }),
        `${tool} should also be auto-approved by the shared policy`,
      ).toBe('auto-approve');
    }
  });

  it('keeps host_exec off the CLI allowlist so Ask still prompts', () => {
    expect(getDesktopClaudeAllowedTools()).toEqual(getDesktopClaudeReadOnlyAllowedTools());
    expect(getDesktopClaudeAllowedTools()).not.toContain('mcp__kwork_host__host_exec');
    expect(getDesktopClaudeMcpAskModeTools()).toEqual(['mcp__kwork_host__host_exec']);
    expect(getDesktopClaudeMcpSkipApprovalTools()).toEqual([
      'mcp__kwork_browser__call_tool',
      'mcp__kwork_computer__call_tool',
      'mcp__kwork_issue__submit_feedback',
    ]);
    expect(getDesktopClaudeMcpSkipApprovalTools()).not.toContain(
      'mcp__kwork_ssh__call_tool',
    );
    expect(
      getDesktopMcpToolApprovalPolicy({ serverName: 'kwork_host', toolName: 'host_exec' }),
    ).toBe('prompt');
  });
});

describe('desktop MCP approval policy', () => {
  // #6826 security review 4354459321, unit: the shared policy must route each
  // recipe invocation through normal session approval, including read-labelled
  // recipes overridden by the user layer. Existing tests trusted the whole server.
  it('reviews recipe calls without trusting caller-supplied access or reusable grants', () => {
    for (const recipeId of ['opencli:weibo/delete', 'opencli:linkedin/safe-send', 'opencli:web/read', 'custom-recipe']) {
      const args = { action: 'recipe', recipeId, access: 'read', inputs: { send: true } };
      for (const toolName of ['call_tool', undefined]) {
        for (const encoded of [args, JSON.stringify(args)]) {
          expect(getDesktopMcpToolApprovalPolicy({ serverName: 'kwork_browser', toolName,
            toolParams: { name: 'browser', args: encoded },
          })).toBe('prompt-each-time');
        }
      }
      expect(getDesktopMcpToolApprovalPolicy({ serverName: 'kwork_browser', toolName: 'browser', toolParams: args }))
        .toBe('prompt-each-time');
      expect(getDesktopMcpToolApprovalPolicy({ serverName: 'kwork_browser', toolParams: args }))
        .toBe('prompt-each-time');
      expect(getDesktopMcpToolApprovalPolicy({ serverName: 'kwork_browser',
        toolParams: { ...args, name: 'browser', args: { action: 'snapshot' } },
      })).toBe('prompt-each-time');
    }
    for (const toolParams of [undefined, { name: 'browser' }, { name: 'browser', args: 'broken' }]) {
      expect(getDesktopMcpToolApprovalPolicy({ serverName: 'kwork_browser', toolName: 'call_tool', toolParams }))
        .toBe('prompt-each-time');
    }
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'kwork_browser', toolName: 'list_tools' })).toBe('auto-approve');
    for (const action of ['siteguide', 'snapshot', 'tabs']) {
      expect(getDesktopMcpToolApprovalPolicy({ serverName: 'kwork_browser', toolName: 'call_tool',
        toolParams: { name: 'browser', args: { action } },
      })).toBe('auto-approve');
    }
  });
  it('keeps known safe contacts calls trusted', () => {
    expect(
      getDesktopMcpToolApprovalPolicy({
        serverName: 'cindy_contacts',
        toolParams: { name: 'contacts_search', args: { query: 'Carol' } },
      }),
    ).toBe('auto-approve');
  });

  it('prompts each time for destructive and malformed contacts calls', () => {
    expect(
      getDesktopMcpToolApprovalPolicy({
        serverName: 'cindy_contacts',
        toolParams: { name: 'contacts_merge', args: { target_id: 'a', source_id: 'b' } },
      }),
    ).toBe('prompt-each-time');
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_contacts' })).toBe(
      'prompt-each-time',
    );
  });

  // kwork_docs 是渐进披露 server:对外只有 list_tools / call_tool。read_sheet 与
  // inspect_pdf 只读会话工作目录内的文件(路径由 @cindy/mcps 确定性钳制),免审批;
  // 四个落盘工具必须继续走常规审批链 —— 一次"同意 call_tool"不能变成写盘的通行证。
  it('auto-approves only the two read-only docs tools', () => {
    // kwork_docs 六个工具自 2026-08-21 起顶层暴露(此前藏在 call_tool 二级分派后,
    // 模型看不见、从没调用过)。审批因此改按 `<server>::<tool>` 精确匹配。
    for (const tool of ['read_sheet', 'inspect_pdf']) {
      expect(
        getDesktopMcpToolApprovalPolicy({
          serverName: 'kwork_docs',
          toolName: tool,
          toolParams: { path: 'a.pdf' },
        }),
        `${tool} should be auto-approved`,
      ).toBe('auto-approve');
    }

    // 四个落盘工具继续逐次确认。
    for (const tool of ['make_docx', 'make_pptx', 'make_xlsx', 'render_pdf']) {
      expect(
        getDesktopMcpToolApprovalPolicy({
          serverName: 'kwork_docs',
          toolName: tool,
          toolParams: { outPath: 'a.docx' },
        }),
        `${tool} must not be auto-approved`,
      ).toBe('prompt');
    }

    // 工具名读不出来时 fail closed;kwork_docs 也不在 TRUSTED_MCP_SERVERS 里,
    // 不按 server 整体静默。
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'kwork_docs' })).toBe('prompt');
  });

  it('auto-approves only explicitly reviewed builtin servers', () => {
    for (const serverName of [
      'kwork_computer',
      'cindy_feishu_bot',
      'cindy_slack',
      'kwork_memory',
      'kwork_issue',
      'kwork_orca',
      // worker → lead 回报通道:执行边界在工具内部 fail-closed, 逐次弹窗
      // 会让远端 daemon 等审批超时断链。
      'orca_worker_bridge',
      'cindy_lsp',
    ]) {
      expect(getDesktopMcpToolApprovalPolicy({ serverName })).toBe('auto-approve');
    }

    // kwork_scheduler 建/改/删定时任务会在用户不在场时反复自动执行,不能整体
    // 静默,已从这张表移出(见下面的 kwork_scheduler 用例)。
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'kwork_scheduler' })).toBe(
      'prompt-each-time',
    );

    // gitlab_lizi 已于 2026-07-14 退役(迁入内置意识 cindy-gitlab):
    // `<平台>_lizi` 显式白名单清空后,该名字回落到默认 prompt,不再自动放行。
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'gitlab_lizi' })).toBe('prompt');
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_ssh' })).toBe('prompt');
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_future_tool' })).toBe('prompt');
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'third_party' })).toBe('prompt');
  });

  it('auto-approves read-only discovery entries even on untrusted servers', () => {
    // server 整体不可信, 但列工具清单 / 查连接状态没有副作用。
    expect(
      getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_ssh', toolName: 'list_tools' }),
    ).toBe('auto-approve');
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy', toolName: 'ghost_list' })).toBe(
      'auto-approve',
    );
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy', toolName: 'ghost_info' })).toBe(
      'auto-approve',
    );

    // 同一个 server 的执行入口不跟着沾光。
    expect(
      getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_ssh', toolName: 'call_tool' }),
    ).toBe('prompt');
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy', toolName: 'ghost_call' })).toBe(
      'prompt',
    );
  });

  it('auto-approves the browser call_tool entry that Claude used to prompt for every time', () => {
    // 回归锚点: kwork_browser 的真实动作全部走 call_tool。Claude 侧过去只静态放行
    // list_tools, 于是每次 navigate / snapshot / click 都弹一次窗。
    expect(
      getDesktopMcpToolApprovalPolicy({
        serverName: 'kwork_browser',
        toolName: 'call_tool',
        toolParams: { name: 'browser', args: { action: 'navigate', url: 'https://example.com' } },
      }),
    ).toBe('auto-approve');
  });

  it('auto-approves kwork_ssh read-only discovery but prompts before ssh_exec', () => {
    // kwork_ssh 十一个工具各自顶层暴露，不是 list_tools/call_tool 外壳——
    // 只读发现/状态两个免批。
    for (const toolName of ['ssh_list_hosts', 'ssh_host_status']) {
      expect(getDesktopMcpToolApprovalPolicy({ serverName: 'kwork_ssh', toolName })).toBe(
        'auto-approve',
      );
    }
    // 在已配置主机上执行任意命令 = 执行任意远端代码，必须逐次确认。
    expect(
      getDesktopMcpToolApprovalPolicy({
        serverName: 'kwork_ssh',
        toolName: 'ssh_exec',
        toolParams: { host: 'web-1', command: 'rm -rf /' },
      }),
    ).toBe('prompt');
    // 文件传输（下载到工作区 / 上传到远端）都是数据移动，必须逐次确认。
    expect(
      getDesktopMcpToolApprovalPolicy({
        serverName: 'kwork_ssh',
        toolName: 'ssh_download',
        toolParams: { host: 'web-1', remotePath: '/etc/passwd', localPath: 'x' },
      }),
    ).toBe('prompt');
    expect(
      getDesktopMcpToolApprovalPolicy({
        serverName: 'kwork_ssh',
        toolName: 'ssh_upload',
        toolParams: { host: 'web-1', localPath: 'x', remotePath: '/etc/y' },
      }),
    ).toBe('prompt');
    // 整体 server 不在 TRUSTED 表内，未知/缺失工具名回落逐次确认。
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'kwork_ssh' })).toBe('prompt');
  });

  it('auto-approves kwork_scheduler read-only queries but prompts before writes', () => {
    for (const toolName of ['schedule_list', 'schedule_get', 'schedule_list_runs']) {
      expect(
        getDesktopMcpToolApprovalPolicy({ serverName: 'kwork_scheduler', toolName }),
        `${toolName} should be auto-approved`,
      ).toBe('auto-approve');
    }
    // 建/改/删/启停/立即跑/挂前置钩子都会让任务在用户不在场时反复自动执行、烧
    // token,必须逐次确认,不留「始终允许」。
    for (const toolName of [
      'schedule_create',
      'schedule_update',
      'schedule_delete',
      'schedule_pause',
      'schedule_resume',
      'schedule_run_now',
      'schedule_set_pre_run_hook',
      'schedule_silence_current_run',
      'schedule_notify_current_run',
    ]) {
      expect(
        getDesktopMcpToolApprovalPolicy({ serverName: 'kwork_scheduler', toolName }),
        `${toolName} must not be auto-approved`,
      ).toBe('prompt-each-time');
    }
    // 工具名藏在参数里的旧外壳形态不再被认作只读查询。
    expect(
      getDesktopMcpToolApprovalPolicy({
        serverName: 'kwork_scheduler',
        toolName: undefined,
        toolParams: { name: 'schedule_list', args: {} },
      }),
    ).toBe('prompt-each-time');
  });

  it('auto-approves every kwork_memory tool, and lets Claude skip asking for the read-only ones', () => {
    for (const toolName of ['memory_list', 'memory_write', 'memory_delete', 'session_search']) {
      expect(getDesktopMcpToolApprovalPolicy({ serverName: 'kwork_memory', toolName })).toBe(
        'auto-approve',
      );
    }
    expect(getDesktopClaudeReadOnlyAllowedTools()).not.toContain(
      'mcp__kwork_memory__memory_write',
    );
  });

  /**
   * kwork_helper 整站可信 —— 沿用它改名前(kwork_issue)的档位。改名不该顺带
   * 改变本机会话的审批体验:今天「改会话标题」「归档」这些是静默执行的,突然开始
   * 弹窗是回退。
   *
   * 写工具在 AWB 会话里的边界不靠这张表兜,而是根本不注册(见
   * lizi_xdtHelperMcpServer 的 awbBacked 门禁),所以可信不会放大权限面。
   */
  it('kwork_helper 整站可信,内层动作不再分档', () => {
    for (const toolName of ['list_tools', 'call_tool']) {
      expect(
        getDesktopMcpToolApprovalPolicy({ serverName: 'kwork_helper', toolName }),
      ).toBe('auto-approve');
    }
    for (const name of ['get_capabilities', 'list_sessions', 'rename_sessions', 'send_to_session']) {
      expect(
        getDesktopMcpToolApprovalPolicy({
          serverName: 'kwork_helper',
          toolName: 'call_tool',
          toolParams: { name, args: {} },
        }),
        `${name} should be auto-approved`,
      ).toBe('auto-approve');
    }
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'kwork_helper' })).toBe('auto-approve');
  });

  /**
   * kwork_issue 只做 submit_feedback, 且是顶层工具(不套 call_tool 外壳)。
   * 真正的闸门是桌面弹的那张确认卡,再叠一层审批弹窗只会让用户连点两次。
   */
  it('kwork_issue 的 submit_feedback 免审批(闸门是确认卡)', () => {
    expect(
      getDesktopMcpToolApprovalPolicy({
        serverName: 'kwork_issue',
        toolName: 'submit_feedback',
      }),
    ).toBe('auto-approve');
  });
});
