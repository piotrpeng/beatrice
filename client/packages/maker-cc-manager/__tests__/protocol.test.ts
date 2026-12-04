// Modified by the Kwork project.
import { describe, expect, it } from 'vitest';

import {
  KWORK_HELPER_BUNDLE_PATH,
  KWORK_PROXY_BUNDLE_PATH,
  CALLBACK_MCP_SERVERS,
  CC_MGR_BUNDLE_VERSION,
  MIN_COMPATIBLE_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  METHODS,
  NOTIFICATIONS,
  isProxyableMcpServerName,
  isProxyBundleInvocation,
  isRpcMessage,
  isRpcRequest,
  isRpcResponse,
  isRpcNotification,
  makeRpcError,
  mcpProxyDesktopTimeoutMs,
  mcpProxyForwardTimeoutMs,
} from '../src/protocol.js';

describe('protocol constants', () => {
  it('PROTOCOL_VERSION is a positive integer', () => {
    expect(Number.isInteger(PROTOCOL_VERSION)).toBe(true);
    expect(PROTOCOL_VERSION).toBeGreaterThan(0);
  });

  it('is at v6 with subagent/model-access as the newest capability', () => {
    expect(PROTOCOL_VERSION).toBe(6);
  });

  // 旧 daemon(< 5)忽略 captureFileChanges 就永远不回传 preimage,桌面画不出
  // "已更改 N 个文件"卡片,且没有任何报错 —— 只能靠协议版本把它挡在外面。v6 的
  // subagent/model-access 是可降级的加法(UNKNOWN_METHOD → unknown,不拦截),
  // 不需要跟着抬高这个下限,所以下限钉在 5,不是 PROTOCOL_VERSION。
  it('requires MIN_COMPATIBLE_PROTOCOL_VERSION>=5 so old daemons cannot silently skip file-change capture', () => {
    expect(MIN_COMPATIBLE_PROTOCOL_VERSION).toBe(5);
    expect(MIN_COMPATIBLE_PROTOCOL_VERSION).toBeLessThanOrEqual(PROTOCOL_VERSION);
  });

  /**
   * 这条不是"验版本号写对没",而是**改动 wire 契约时的提醒闸**:desktop 用
   * CC_MGR_BUNDLE_VERSION(不是 bundle sha)判断远端 daemon 要不要升级。往
   * CALLBACK_MCP_SERVERS 加 server、改 server 名、加 RPC 方法却忘了 bump,
   * 结果是旧 daemon 照常跑、不认新名字 —— 节点上起的是只会失败的空壳,而且
   * 没有任何报错指向版本。
   *
   * 所以这个断言**故意写死**:改了契约就会红,提醒你连同版本号一起改。
   * 改完记得把这里的期望值也跟上(0.0.23 那次就漏了,红了一段时间没人管)。
   */
  it('bumps the daemon bundle when the wire contract changes', () => {
    expect(CC_MGR_BUNDLE_VERSION).toBe('0.0.34');
  });

  /**
   * 回连名单里的每一个 server,节点侧空壳都要认(parseServerArg 按同一份名单
   * 校验)、daemon 都要注入回连坐标。名单是三方(desktop / daemon / bundle)的
   * 唯一事实源,这里钉住它的内容,漏加漏删都会红。
   */
  it('回连名单包含全部需要桌面执行的能力', () => {
    expect([...CALLBACK_MCP_SERVERS].sort()).toEqual([
      'kwork_browser',
      'kwork_computer',
      'kwork_docs',
      'kwork_helper',
      'kwork_host',
      'kwork_issue',
      'kwork_mcp',
      'kwork_orca',
      'kwork_scheduler',
      'orca_worker_bridge',
    ]);
    // 记忆在节点上由 kwork-memory bundle 直接读写, 不回连桌面
    expect(CALLBACK_MCP_SERVERS).not.toContain('kwork_memory');
  });

  it('listTools 回连短超时,callTool 仍给长超时,且 bundle 略长于 daemon', () => {
    expect(mcpProxyDesktopTimeoutMs('listTools')).toBe(5_000);
    expect(mcpProxyDesktopTimeoutMs('callTool')).toBe(570_000);
    expect(mcpProxyForwardTimeoutMs('listTools')).toBe(8_000);
    expect(mcpProxyForwardTimeoutMs('callTool')).toBe(585_000);
    expect(mcpProxyForwardTimeoutMs('listTools')).toBeGreaterThan(mcpProxyDesktopTimeoutMs('listTools'));
    expect(mcpProxyForwardTimeoutMs('callTool')).toBeGreaterThan(mcpProxyDesktopTimeoutMs('callTool'));
  });

  it('METHODS has expected method names', () => {
    expect(METHODS.PROTOCOL_HELLO).toBe('protocol/hello');
    expect(METHODS.QUERY_START).toBe('query/start');
    expect(METHODS.QUERY_SEND).toBe('query/send');
    expect(METHODS.QUERY_GET_CONTEXT_USAGE).toBe('query/getContextUsage');
    expect(METHODS.QUERY_INTERRUPT).toBe('query/interrupt');
    expect(METHODS.QUERY_REWIND_FILES).toBe('query/rewindFiles');
    expect(METHODS.SESSION_ATTACH).toBe('session/attach');
    expect(METHODS.MCP_PROXY).toBe('mcpProxy/call');
    expect(METHODS.SESSION_LIST).toBe('session/list');
  });

  it('NOTIFICATIONS has expected notification names', () => {
    expect(NOTIFICATIONS.QUERY_EVENT).toBe('query/event');
    expect(NOTIFICATIONS.QUERY_CONTEXT_USAGE).toBe('query/contextUsage');
    expect(NOTIFICATIONS.SESSION_CLOSED).toBe('session/closed');
    expect(NOTIFICATIONS.CLIENT_REPLACED).toBe('client/replaced');
  });
});

describe('isProxyableMcpServerName', () => {
  it('内置能力名与自定义 MCP id 形状都放行', () => {
    for (const name of CALLBACK_MCP_SERVERS) {
      expect(isProxyableMcpServerName(name)).toBe(true);
    }
    expect(isProxyableMcpServerName('blender')).toBe(true);
    expect(isProxyableMcpServerName('my-cool_tool-2')).toBe(true);
  });

  it('拒绝空字符串、超长、非法字符', () => {
    expect(isProxyableMcpServerName('')).toBe(false);
    expect(isProxyableMcpServerName('a'.repeat(41))).toBe(false);
    expect(isProxyableMcpServerName('Blender')).toBe(false); // 大写不合法
    expect(isProxyableMcpServerName('blender mcp')).toBe(false); // 空格不合法
    expect(isProxyableMcpServerName('../etc/passwd')).toBe(false);
  });
});

describe('isProxyBundleInvocation', () => {
  it('认代理 bundle(任意 --server 值)与 helper bundle', () => {
    expect(
      isProxyBundleInvocation({
        command: 'node',
        args: [KWORK_PROXY_BUNDLE_PATH, '--server', 'kwork_browser'],
      }),
    ).toBe(true);
    expect(
      isProxyBundleInvocation({
        command: 'node',
        args: [KWORK_PROXY_BUNDLE_PATH, '--server', 'blender'],
      }),
    ).toBe(true);
    expect(isProxyBundleInvocation({ command: 'node', args: [KWORK_HELPER_BUNDLE_PATH] })).toBe(
      true,
    );
  });

  it('不认 kwork_ssh 或其它无关 stdio 配置', () => {
    expect(
      isProxyBundleInvocation({ command: 'node', args: ['/opt/awb/cc-mgr/kwork-ssh.cjs'] }),
    ).toBe(false);
    expect(isProxyBundleInvocation({ type: 'http', url: 'https://example.com/mcp' })).toBe(false);
    expect(isProxyBundleInvocation({ command: 'uvx', args: ['blender-mcp'] })).toBe(false);
    expect(isProxyBundleInvocation(null)).toBe(false);
    expect(isProxyBundleInvocation(undefined)).toBe(false);
    expect(isProxyBundleInvocation({ command: 'node', args: [] })).toBe(false);
    expect(isProxyBundleInvocation({ command: 'node' })).toBe(false);
  });
});

describe('isRpcMessage', () => {
  it('accepts a valid request', () => {
    expect(
      isRpcMessage({
        type: 'request',
        id: 1,
        method: 'x',
        params: {},
      }),
    ).toBe(true);
  });

  it('accepts a valid response', () => {
    expect(isRpcMessage({ type: 'response', id: 1, result: { ok: true } })).toBe(true);
    expect(isRpcMessage({ type: 'response', id: 1, error: { code: 'INTERNAL', message: 'x' } })).toBe(
      true,
    );
  });

  it('accepts a valid notification', () => {
    expect(isRpcMessage({ type: 'notification', method: 'evt', params: {} })).toBe(true);
  });

  it('rejects non-objects', () => {
    expect(isRpcMessage(null)).toBe(false);
    expect(isRpcMessage(42)).toBe(false);
    expect(isRpcMessage('hi')).toBe(false);
    expect(isRpcMessage([])).toBe(false);
  });

  it('rejects request without numeric id', () => {
    expect(isRpcMessage({ type: 'request', id: 'one', method: 'x', params: {} })).toBe(false);
  });

  it('rejects request without method', () => {
    expect(isRpcMessage({ type: 'request', id: 1, params: {} })).toBe(false);
  });

  it('rejects response without id', () => {
    expect(isRpcMessage({ type: 'response', result: {} })).toBe(false);
  });

  it('rejects notification without method', () => {
    expect(isRpcMessage({ type: 'notification', params: {} })).toBe(false);
  });

  it('rejects unknown type', () => {
    expect(isRpcMessage({ type: 'whatever', id: 1 })).toBe(false);
  });
});

describe('isRpcRequest / isRpcResponse / isRpcNotification narrowing', () => {
  it('isRpcRequest only matches requests', () => {
    expect(
      isRpcRequest({ type: 'request', id: 1, method: 'x', params: {} }),
    ).toBe(true);
    expect(isRpcRequest({ type: 'response', id: 1, result: {} })).toBe(false);
    expect(isRpcRequest({ type: 'notification', method: 'x', params: {} })).toBe(false);
  });

  it('isRpcResponse only matches responses', () => {
    expect(isRpcResponse({ type: 'response', id: 1, result: {} })).toBe(true);
    expect(isRpcResponse({ type: 'request', id: 1, method: 'x', params: {} })).toBe(false);
  });

  it('isRpcNotification only matches notifications', () => {
    expect(isRpcNotification({ type: 'notification', method: 'x', params: {} })).toBe(true);
    expect(isRpcNotification({ type: 'request', id: 1, method: 'x', params: {} })).toBe(false);
  });
});

describe('makeRpcError', () => {
  it('builds an error with code and message', () => {
    const err = makeRpcError('INTERNAL', 'boom');
    expect(err).toEqual({ code: 'INTERNAL', message: 'boom' });
  });

  it('includes data when provided', () => {
    const err = makeRpcError('SDK_ERROR', 'failed', { detail: 'foo' });
    expect(err).toEqual({ code: 'SDK_ERROR', message: 'failed', data: { detail: 'foo' } });
  });

  it('omits data when undefined', () => {
    const err = makeRpcError('INTERNAL', 'boom', undefined);
    expect(err).not.toHaveProperty('data');
  });
});
