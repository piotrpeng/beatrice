// Modified by the Kwork project.
import type { AgentKind, Effort } from '@cindy/maker-core';
import {
  effectiveSourceIdForModel,
  effortRank,
  findCatalogModel,
  type CatalogModel,
  type ProviderView,
} from '@cindy/model-providers';

import { bareModelId } from '../awb/reconcileSessionModel.js';
import { isAwbBackedSession } from '../../shared/awbProfile.js';
import { AWB_PROVIDER_ID, toAwbCatalogAgent } from '../../shared/awbRemoteCatalog.js';
import { parseScheduledModelBaseline, type ScheduledModelBaseline } from '../../shared/scheduledModelBaseline.js';
import { throwIpcError } from '../utils/ipcValidate.js';

/** A saved automation choice, applied only while its target's send lock is held. */
export interface ScheduledModelSelection {
  agentKind: AgentKind;
  model: string;
  providerId: string | null;
  effort: Effort | null;
  fastMode: boolean;
}

export interface ScheduledModelSelectionLease {
  release: () => void;
  selection: ScheduledModelSelection;
  restore?: () => Promise<void>;
}

/**
 * Whether writing the owner's choice back to the row is the whole restore. AWB / ssh://
 * sessions on the same Harness: the row is the preference and the Server process is
 * rebuilt by the next dispatch's model reconcile. A Harness handoff or a local hot
 * setModel touches the runtime, so it waits for the next send.
 */
export function restoresWithoutRuntimeChange(
  target: { agentKind: AgentKind; workingDir?: string | null; remoteHostId?: string | null },
  baseline: { agentKind: AgentKind },
): boolean {
  return target.agentKind === baseline.agentKind &&
    isAwbBackedSession(target.workingDir, target.remoteHostId);
}

/** All calls run under the existing session send lock. The saved preference survives restart. */
export function createScheduledModelScope(deps: {
  read: (sessionId: string) => Promise<{
    profile: Omit<ScheduledModelSelection, 'effort'> & {
      effort: ScheduledModelSelection['effort'] | '';
    };
    baseline: string | null;
  } | null>;
  write: (sessionId: string, baseline: ScheduledModelBaseline | null) => Promise<void>;
  isBusy: (sessionId: string) => boolean;
  apply: (sessionId: string, profile: ScheduledModelSelection) => Promise<void>;
  createId: () => string;
  ownerEpoch?: () => unknown;
}) {
  const assertOwner = (owner: unknown) => {
    if (owner !== deps.ownerEpoch?.()) throw new Error('Account changed during scheduled model selection');
  };
  return {
    async begin(sessionId: string): Promise<string | undefined> {
      const owner = deps.ownerEpoch?.();
      const row = await deps.read(sessionId);
      assertOwner(owner);
      if (!row) return undefined;
      const existing = parseScheduledModelBaseline(row.baseline);
      if (existing) return existing.scopeId;
      const scopeId = deps.createId();
      await deps.write(sessionId, { ...row.profile, effort: row.profile.effort || null, scopeId });
      return scopeId;
    },
    async restore(sessionId: string, expectedScopeId?: string): Promise<void> {
      if (deps.isBusy(sessionId)) return;
      const owner = deps.ownerEpoch?.();
      const row = await deps.read(sessionId);
      assertOwner(owner);
      const baseline = parseScheduledModelBaseline(row?.baseline);
      if (!baseline || (expectedScopeId && baseline.scopeId !== expectedScopeId)) return;
      // Keep the saved choice on failure so the next input retries before dispatch.
      await deps.apply(sessionId, baseline);
      assertOwner(owner);
      await deps.write(sessionId, null);
    },
  };
}

export class ScheduledModelSelectionBusyError extends Error {}

interface ScheduledModelTarget {
  agentKind: AgentKind;
  status: string;
  workingDir?: string | null;
  remoteHostId?: string | null;
  orcaRole?: string | null;
}

/**
 * Enforce the existing runtime boundary at save time as well as dispatch. Same rule as
 * performSessionAgentSwitch: AWB workspaces and ssh:// projects run both engines on the
 * Kwork Server and may switch; only true SSH remote sessions and Orca roles keep theirs.
 */
export function assertScheduledHarnessSupported(
  target: ScheduledModelTarget | null,
  agentKind: AgentKind | undefined,
): void {
  if (target?.status !== 'active' || !agentKind || target.agentKind === agentKind) return;
  if (target.remoteHostId && !isAwbBackedSession(target.workingDir, target.remoteHostId)) {
    throwIpcError('SSH_HARNESS_SWITCH_UNSUPPORTED', 'SSH automation targets must keep their current Harness');
  }
  if (target.orcaRole) {
    throw new Error('Orca automation targets must keep their current Harness');
  }
}

/** Keep a supported tier; otherwise the route default, else the nearest supported tier. */
function resolveCompatibleEffort(model: CatalogModel, requested: Effort | null): Effort | null {
  if (model.efforts.length === 0) return null;
  if (requested && model.efforts.includes(requested)) return requested;
  if (model.defaultEffort && model.efforts.includes(model.defaultEffort)) return model.defaultEffort;
  if (!requested) return model.efforts[0] ?? null;
  const requestedRank = effortRank(requested);
  return (
    [...model.efforts].sort(
      (a, b) => Math.abs(effortRank(a) - requestedRank) - Math.abs(effortRank(b) - requestedRank),
    )[0] ?? null
  );
}

/** Saved selections may outlive catalog effort/Fast support; resolve the actual route first. */
export function resolveScheduledModelSelection(
  selection: ScheduledModelSelection,
  providers: ProviderView[],
): ScheduledModelSelection {
  const providerId = selection.providerId ??
    effectiveSourceIdForModel(providers, null, selection.model, selection.agentKind);
  const provider = providers.find((candidate) => candidate.id === providerId);
  const model = findCatalogModel(provider, selection.model, selection.agentKind, { exact: true });
  if (!provider?.connected || !model) {
    throwIpcError('MODEL_SELECTION_UNAVAILABLE', `Scheduled model "${selection.model}" is unavailable from provider "${providerId ?? 'default'}"`);
  }
  return {
    ...selection,
    providerId,
    effort: resolveCompatibleEffort(model, selection.effort),
    fastMode: selection.fastMode && model.supportsFastMode === true,
  };
}

/**
 * AWB-backed route: the Server catalog is the only source of truth, and main only keeps
 * its model ids (`awb/modelCatalogSnapshot`). The provider is the synthetic `awb-server`
 * unless the task saved its own; effort and Fast stay as saved and the Server enforces them.
 * Catalog not read yet (null / empty) → no judgement, same boundary as ADR-0015.
 */
export function resolveAwbScheduledModelSelection(
  selection: ScheduledModelSelection,
  catalogModelIds: readonly string[] | null,
): ScheduledModelSelection {
  if (!toAwbCatalogAgent(selection.agentKind)) {
    throw new Error(`Scheduled Harness "${selection.agentKind}" is not available on Kwork Server`);
  }
  const bare = bareModelId(selection.model);
  if (catalogModelIds?.length && !catalogModelIds.some((id) => id === selection.model || id === bare)) {
    throwIpcError('MODEL_SELECTION_UNAVAILABLE', `Scheduled model "${selection.model}" is unavailable from provider "${AWB_PROVIDER_ID}"`);
  }
  return { ...selection, providerId: selection.providerId ?? AWB_PROVIDER_ID };
}

/** Reuse the ordinary history handoff; never stage an automation intent on a busy task. */
export async function applyScheduledModelSelection(
  selection: ScheduledModelSelection,
  deps: {
    getTarget: () => Promise<ScheduledModelTarget | null>;
    isBusy: () => boolean;
    resolveSelection: (
      selection: ScheduledModelSelection,
      target: ScheduledModelTarget | null,
    ) => Promise<ScheduledModelSelection>;
    switchHarness: (selection: ScheduledModelSelection) => Promise<{ engineReady: boolean; retryPending?: boolean }>;
  },
): Promise<ScheduledModelSelection> {
  const target = await deps.getTarget();
  // The runner owns missing/archived target recovery, including persistent-task rebinding.
  // An archived row still tells which backend the recovered run lands on.
  if (!target || target.status === 'archived' || target.status === 'deleted') {
    return deps.resolveSelection(selection, target);
  }
  if (deps.isBusy()) throw new ScheduledModelSelectionBusyError('Scheduled model selection waits for the current turn');
  assertScheduledHarnessSupported(target, selection.agentKind);
  const resolved = await deps.resolveSelection(selection, target);
  if (target.agentKind !== resolved.agentKind) {
    // The switch commits model / provider / effort / Fast for the new engine. Same-engine
    // model, effort and provider changes go through the runner's bound-session path.
    const result = await deps.switchHarness(resolved);
    if (!result.engineReady || result.retryPending) throwIpcError('HARNESS_SWITCH_NOT_READY', 'Scheduled Harness switch did not become ready');
  }
  return resolved;
}
