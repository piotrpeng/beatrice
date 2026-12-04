/**
 * Agent Workbench product-mode flags (Phase 4 C1/C2/C7 + workspace policy).
 *
 * When enabled, the Kwork fork behaves as a Workbench client:
 *   C1 — prefer local app session (no Kwork cloud login hard dependency)
 *   C7 — hide IM bot tab and cloud billing surface from settings chrome
 *   (billing tab itself stays reachable: it shows the operator's AWB usage)
 *   Workspace — require remote host (AWB/SSH); dialogue binds AWB `default`;
 *   hide local empty-folder dialogue + device-link create entries
 *
 * Enable via env (process / Vite):
 *   AWB_PRODUCT_MODE=1|true|on
 *   CINDY_AWB_PRODUCT=1|true|on
 *
 * Or force-disable: AWB_PRODUCT_MODE=0|false|off
 */

import {
  AWB_DEFAULT_WORKDIR,
  isAwbDefaultWorkdir,
  isDialogueWorkdir,
  isAwbRemoteHostId,
} from './awbProfile';

export type AwbProductMode = {
  /** Master switch */
  enabled: boolean;
  /** C1: auto-enter local mode when signed-out (skip cloud gate) */
  preferLocalMode: boolean;
  /** No engine is hidden from the primary agent switcher — Claude and Codex both ship on Server. */
  hiddenVendors: readonly [];
  /** C2: default draft/session agent */
  defaultAgentKind: 'cc';
  /** C7: hide settings tabs that pull users into cloud SaaS / IM */
  hideSettingsTabs: ReadonlyArray<'im-bot' | 'billing' | 'voice-input' | 'import' | 'agent-island'>;
  /**
   * Product workspace policy: forbid creating/sending local project sessions
   * (non-dialogue working dir + empty `remoteHostId`). Existing local rows stay readable.
   */
  requireRemoteWorkspace: boolean;
  /**
   * Hide primary "new dialogue" entry points that create a local empty folder.
   * Product mode keeps the dialogue entry visible and binds AWB `default`.
   */
  hideDialogueEntry: boolean;
  /** Hide device-link targets on new-project / add-remote paths. */
  hideDeviceLinkEntry: boolean;
};

const TRUTHY = new Set(['1', 'true', 'on', 'yes']);
const FALSY = new Set(['0', 'false', 'off', 'no']);

function readEnvRaw(): string | undefined {
  // Node / Electron main
  try {
    if (typeof process !== 'undefined' && process.env) {
      const v = process.env.AWB_PRODUCT_MODE ?? process.env.CINDY_AWB_PRODUCT;
      if (v !== undefined) return v;
    }
  } catch {
    /* ignore */
  }
  // Vite renderer (import.meta.env)
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const im = (import.meta as any)?.env;
    if (im) {
      const v = im.AWB_PRODUCT_MODE ?? im.VITE_AWB_PRODUCT_MODE ?? im.CINDY_AWB_PRODUCT;
      if (v !== undefined && v !== '') return String(v);
    }
  } catch {
    /* ignore */
  }
  return undefined;
}

/**
 * Default ON for this workbench fork repo (agent-workbench-cindy).
 * Explicit env still wins.
 */
export function isAwbProductModeEnabled(): boolean {
  const raw = readEnvRaw();
  if (raw !== undefined) {
    const n = raw.trim().toLowerCase();
    if (FALSY.has(n)) return false;
    if (TRUTHY.has(n)) return true;
  }
  // Workbench fork default: product mode on unless explicitly disabled.
  return true;
}

export function getAwbProductMode(): AwbProductMode {
  const enabled = isAwbProductModeEnabled();
  if (!enabled) {
    return {
      enabled: false,
      preferLocalMode: false,
      hiddenVendors: [],
      defaultAgentKind: 'cc',
      hideSettingsTabs: [],
      requireRemoteWorkspace: false,
      hideDialogueEntry: false,
      hideDeviceLinkEntry: false,
    };
  }
  return {
    enabled: true,
    preferLocalMode: true,
    hiddenVendors: [],
    defaultAgentKind: 'cc',
    hideSettingsTabs: ['im-bot', 'voice-input', 'billing', 'agent-island'],
    requireRemoteWorkspace: true,
    hideDialogueEntry: false,
    hideDeviceLinkEntry: true,
  };
}

export function awbHiddenSettingsTabs(): ReadonlyArray<string> {
  return getAwbProductMode().hideSettingsTabs;
}

export function awbHiddenVendors(): readonly [] {
  return getAwbProductMode().hiddenVendors;
}

/** True when product mode forbids local project workspaces. */
export function awbRequireRemoteWorkspace(): boolean {
  return getAwbProductMode().requireRemoteWorkspace;
}

export function awbHideDialogueEntry(): boolean {
  return getAwbProductMode().hideDialogueEntry;
}

export function awbHideDeviceLinkEntry(): boolean {
  return getAwbProductMode().hideDeviceLinkEntry;
}

/** Product-mode display languages hidden from Settings → Language. */
export function awbHiddenLocales(): ReadonlyArray<'ja' | 'ko'> {
  return isAwbProductModeEnabled() ? ['ja', 'ko'] : [];
}

/**
 * Product gate for session create: local project rows are rejected.
 * Local empty-folder dialogue is also rejected; AWB `default` dialogue is allowed.
 */
export function isLocalProjectWorkspaceBlocked(input: {
  workingDir?: string | null;
  /** 会话 id:判断本机老对话的管理目录 `…/YYYY-MM-DD/<sessionId>` 时需要。 */
  sessionId?: string | null;
  remoteHostId?: string | null;
}): boolean {
  if (!awbRequireRemoteWorkspace()) return false;
  if (isDialogueWorkdir(input.workingDir, input.sessionId)) return false;
  const host = typeof input.remoteHostId === 'string' ? input.remoteHostId.trim() : '';
  return !host;
}

export function isAwbDefaultDialogueWorkspace(input: {
  workingDir?: string | null;
  remoteHostId?: string | null;
}): boolean {
  return isAwbRemoteHostId(input.remoteHostId) && isAwbDefaultWorkdir(input.workingDir);
}

/**
 * Product-mode dialogue cwd: Server `default` workspace when no device-link target.
 * Non-product / device-link keep the old empty-folder dialogue.
 */
export function resolveProductDialogueWorkingDir(deviceId?: string | null): string | null {
  if (awbRequireRemoteWorkspace() && !deviceId) return AWB_DEFAULT_WORKDIR;
  return null;
}

export function isDialogueWorkspaceBlocked(input: {
  workingDir?: string | null;
  sessionId?: string | null;
  remoteHostId?: string | null;
}): boolean {
  if (!isDialogueWorkdir(input.workingDir, input.sessionId)) return false;
  if (!awbRequireRemoteWorkspace()) return false;
  return !isAwbDefaultDialogueWorkspace({
    workingDir: input.workingDir,
    remoteHostId: input.remoteHostId,
  });
}
