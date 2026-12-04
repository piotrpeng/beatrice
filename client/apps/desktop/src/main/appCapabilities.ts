/**
 * Central capability boundary for services owned by the Kwork account plane.
 *
 * Public CDN/endpoint manifests, updates and anonymous TapDB deliberately do
 * not use this gate. Account services must check it at their main-process
 * boundary even when the renderer also hides their entry point.
 */
// Modified by the Kwork project.
import {
  getActiveAppSession,
  isAppSessionBoundaryPending,
  type AppSessionMode,
} from './appSessionState.js';
import { throwIpcError } from './utils/ipcValidate.js';

export interface AppCapabilities {
  canUseKworkAccountServices: boolean;
  canUseKworkGateway: boolean;
  canUseDeviceLink: boolean;
  canUseSkillHubCloud: boolean;
  canUseKworkOAuthBroker: boolean;
  canUseKworkHeartbeat: boolean;
}

export function deriveAppCapabilities(
  mode: AppSessionMode,
  boundaryPending = false,
): AppCapabilities {
  const cloud = mode === 'cloud' && !boundaryPending;
  return {
    canUseKworkAccountServices: cloud,
    canUseKworkGateway: cloud,
    canUseDeviceLink: cloud,
    canUseSkillHubCloud: cloud,
    canUseKworkOAuthBroker: cloud,
    canUseKworkHeartbeat: cloud,
  };
}

export function getAppCapabilities(): AppCapabilities {
  return deriveAppCapabilities(
    getActiveAppSession().mode,
    isAppSessionBoundaryPending(),
  );
}

export function requireAppCapability(
  capability: keyof AppCapabilities,
  message = 'This feature requires a Kwork account.',
): void {
  if (getAppCapabilities()[capability]) return;
  if (isAppSessionBoundaryPending()) {
    throwIpcError(
      'PRECONDITION_FAILED',
      'App session is switching; retry after the owner boundary settles.',
    );
  }
  throwIpcError('PERMISSION_DENIED', message);
}
