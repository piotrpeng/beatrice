// Modified by the Kwork project.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REMOTE_CLAUDE_CONFIG_SEGMENTS = ['.xdt-server', 'v1', 'claude-home'] as const;

/** AWB-hosted daemons keep these on process.env (`--no-strip-env`). SSH strips them. */
const AWB_INHERITED_OAUTH_KEYS = [
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_SCOPES',
  'CLAUDE_CODE_SUBSCRIPTION_TYPE',
  'CLAUDE_CODE_RATE_LIMIT_TIER',
] as const;

/**
 * Same gate as maker-core applyOAuthSpawnEntrypointGate.
 *
 * cc only fires oauth_token_refresh when CLAUDE_CODE_SDK_HAS_OAUTH_REFRESH=1
 * AND CLAUDE_CODE_ENTRYPOINT is claude-desktop / local-agent / claude-vscode.
 * SDK default is sdk-ts (not on the list) — the callback then fails silently.
 * AWB copies the Node token onto the session env after desktop already ran
 * the gate, so this must run again here.
 */
function applyOAuthSpawnEntrypointGate(env: Record<string, string>): void {
  if (!env.CLAUDE_CODE_OAUTH_TOKEN) return;
  env.CLAUDE_CODE_ENTRYPOINT = 'claude-vscode';
  if (env.CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL === undefined) {
    env.CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL = '1';
  }
}

/** Resolve the Cindy-managed Claude config directory on the remote POSIX host. */
export function resolveRemoteClaudeConfigDir(remoteHomeDir: string = os.homedir()): string {
  // cc-manager only runs on bash-capable SSH hosts. Normalize separators so
  // Windows unit tests can inject a POSIX home without changing production
  // path semantics.
  const normalizedHome = remoteHomeDir.replaceAll('\\', '/').replace(/\/+$/, '');
  if (!normalizedHome) {
    throw new Error('remote home directory is empty');
  }
  return path.posix.join(normalizedHome, ...REMOTE_CLAUDE_CONFIG_SEGMENTS);
}

/**
 * Override controller-supplied path values before they reach the remote SDK.
 *
 * CLAUDE_CONFIG_DIR is intentionally daemon-owned: a controller path is not
 * meaningful on another machine and may otherwise become a repository-local
 * relative directory on POSIX.
 */
export function prepareRemoteClaudeEnv(
  env: Readonly<Record<string, string>>,
  remoteHomeDir: string = os.homedir(),
): Record<string, string> {
  const next: Record<string, string> = {
    ...env,
    CLAUDE_CONFIG_DIR: resolveRemoteClaudeConfigDir(remoteHomeDir),
  };
  // Desktop AWB strips OAuth keys before query/start. Copy the Node-injected
  // access token onto the session env so SDK wires getOAuthToken (401 retry).
  for (const key of AWB_INHERITED_OAUTH_KEYS) {
    const inherited = process.env[key];
    if (!next[key] && inherited) next[key] = inherited;
  }
  applyOAuthSpawnEntrypointGate(next);
  return next;
}

/** Create the daemon-owned directory with private permissions before SDK use. */
export function ensureRemoteClaudeConfigDir(remoteHomeDir: string = os.homedir()): string {
  const configDir = resolveRemoteClaudeConfigDir(remoteHomeDir);
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(configDir, 0o700);
  return configDir;
}
