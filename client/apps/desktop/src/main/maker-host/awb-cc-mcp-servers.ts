import Store from 'electron-store';

// daemon query 在桌面退出后仍常驻；重新 attach 必须恢复它启动时的供给。
let store: Store<{ sessions: Record<string, string[]> }> | undefined;

function getStore() {
  return store ??= new Store<{ sessions: Record<string, string[]> }>({
    name: 'awb-cc-mcp-servers',
    defaults: { sessions: {} },
  });
}

export function readAwbCcMcpServers(sessionId: string): string[] | undefined {
  return getStore().get('sessions')[sessionId];
}

export function writeAwbCcMcpServers(sessionId: string, servers: string[]): void {
  getStore().set('sessions', { ...getStore().get('sessions'), [sessionId]: servers });
}
