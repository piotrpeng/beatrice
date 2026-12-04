import { AwbHttpClient, AwbHttpError } from './httpClient.js';
import { createAwbNodeClient } from './controlPlane.js';
import { readAwbSessionCredentials } from './store.js';

export function requireAwbClient(): AwbHttpClient {
  const p = readAwbSessionCredentials();
  if (!p) {
    throw new AwbHttpError('AWB session not configured', 'not_configured', 0);
  }
  return createAwbNodeClient();
}

export async function awbEnsureWorkspace(name: string): Promise<Record<string, unknown>> {
  const c = requireAwbClient();
  const listed = await c.rpc<{ workspaces: Array<{ name: string }> }>('workspace_list');
  const hit = listed.workspaces?.find((w) => w.name === name);
  if (hit) return hit as unknown as Record<string, unknown>;
  return c.rpc('workspace_create', { name });
}
