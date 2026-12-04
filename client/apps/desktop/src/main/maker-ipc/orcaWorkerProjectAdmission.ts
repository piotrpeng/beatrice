import {
  AWB_REMOTE_HOST_ID,
  buildSshProjectWorkingDir,
  isAwbBackedSession,
  parseAwbWorkdirParts,
  parseSshProjectWorkingDir,
} from '../../shared/awbProfile.js';
import { dropDotSegments } from '../../shared/workdirPath.js';
import { normalizeWorkingDirForProjectSettings } from '../../shared/workingDir.js';
import { validateAwbHandoffWorkingDir, type AwbWorkspaceProbe } from './awbHandoffWorkingDir.js';
import { assertCollabProjectEnabled } from './collabProjectPolicy.js';
import { validateHandoffWorkingDir } from './handoffWorkingDir.js';

export interface OrcaWorkerProjectAdmissionLead {
  id: string;
  remoteHostId: string | null;
  workingDir: string | null;
  agentKind?: string;
}

export interface OrcaWorkerProjectAdmissionDeps {
  createAwbWorkspaceProbe(): Promise<AwbWorkspaceProbe>;
  /** SSH project filesystem probe, not the agent's AWB scratch workspace. */
  sshStat?(workdir: string, relPath: string): Promise<{ type: 'file' | 'directory' }>;
  isPluginEnabled(pluginId: 'collab', workingDir?: string): boolean;
  isSessionCollabEnabled?(sessionId: string): boolean | undefined;
  isManagedDialogueWorkspace(workingDir: string): boolean;
}

/** Validate the target before creating Worker resources; ordinary non-Git directories are valid. */
export function createOrcaWorkerProjectAdmission(deps: OrcaWorkerProjectAdmissionDeps) {
  return async (directory: string, lead: OrcaWorkerProjectAdmissionLead): Promise<string> => {
    const raw = typeof directory === 'string' ? directory.trim() : '';
    let normalized: string;
    let remoteHostId: string | null = null;
    if (raw.startsWith('ssh://')) {
      const target = parseSshProjectWorkingDir(raw);
      if (!target) throw new Error('Worker project requires a valid SSH project directory');
      normalized = buildSshProjectWorkingDir(target.host, target.dir);
      const stat = deps.sshStat ?? (await import('../awb/sshFsBridge.js')).sshStat;
      if ((await stat(normalized, '')).type !== 'directory') {
        throw new Error(`working_dir 不是目录:${normalized}`);
      }
      // Both AWB and SSH projects run their agent on the Server; policy must not read local overrides.
      remoteHostId = AWB_REMOTE_HOST_ID;
    } else if (raw.startsWith('awb://') || (
      raw.startsWith('/') && isAwbBackedSession(lead.workingDir, lead.remoteHostId)
    )) {
      const checked = await validateAwbHandoffWorkingDir(raw, await deps.createAwbWorkspaceProbe());
      if (!checked.ok) throw new Error(checked.message);
      const { workspace, rel } = parseAwbWorkdirParts(checked.dir);
      // Never collapse '..' before the Server probe: that would hide traversal through symlinks.
      // Reject it even if a faulty injected probe reports success. Only harmless '.' is normalized.
      if (workspace === '.' || workspace === '..' || rel.split('/').includes('..')) {
        throw new Error('Worker project path must not escape its AWB workspace');
      }
      const normalizedRel = dropDotSegments(rel);
      normalized = `awb://${workspace}${normalizedRel ? `/${normalizedRel}` : ''}`;
      remoteHostId = AWB_REMOTE_HOST_ID;
    } else {
      const checked = await validateHandoffWorkingDir(raw);
      if (!checked.ok) throw new Error(checked.message);
      normalized = checked.dir;
    }

    assertCollabProjectEnabled({
      workingDir: normalizeWorkingDirForProjectSettings(normalized) ?? normalized,
      remoteHostId,
      agentKind: lead.agentKind,
    }, (...args) => (remoteHostId ? deps.isSessionCollabEnabled?.(lead.id) : undefined)
      ?? deps.isPluginEnabled(...args), deps.isManagedDialogueWorkspace);
    return normalized;
  };
}
