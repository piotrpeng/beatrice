/** 真执行 smoke 先建立产品会话，让节点在执行入口确认用量归属。 */
export async function createExecutionSession(serverUrl, token, cwd, engine) {
  const workspace = cwd.split('/workspaces/')[1]?.split('/')[0] || 'default';
  const response = await fetch(serverUrl.replace(/\/+$/, '') + '/rpc', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session_create',
      params: { workspace, engine, title: 'smoke-' + Date.now() } }),
    signal: AbortSignal.timeout(20_000),
  });
  const body = await response.json();
  if (!response.ok || body.error || !body.result?.id) {
    throw new Error('SMOKE_FAIL session_create: ' + JSON.stringify(body));
  }
  return body.result.id;
}
