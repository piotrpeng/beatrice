// Modified by the Kwork project.
import { isDataOwnerPushStamp, type DataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import { normalizeWorkerCreationSelection, type WorkerCreationSelection } from '../../shared/workerCreationSelection.js';
import {
  isOrcaWorkerPermissionMode,
  type OrcaWorkerPermissionMode,
} from '../../shared/orca-worker-permission-mode.js';

interface WorkerCreationPrefsSyncDeps<TEvent> {
  assertTrustedSender: (event: TEvent) => void;
  getCurrentOwner: () => DataOwnerPushStamp | undefined;
  isBoundaryPending: () => boolean;
  setWorkerPermissionMode: (mode: OrcaWorkerPermissionMode) => void;
  setCreationSelection?: (selection: WorkerCreationSelection | null) => void;
}

/**
 * Renderer → Main 的 Worker 创建偏好同步边界。
 *
 * sender guard 必须先于 payload 解析与缓存写入：即使 payload 看起来合法，未登记的
 * Renderer / WebView 也不能修改进程级 Worker 默认权限。
 */
export function createWorkerCreationPrefsSyncHandler<TEvent>(
  deps: WorkerCreationPrefsSyncDeps<TEvent>,
): (event: TEvent, payload: unknown) => void {
  return (event, payload) => {
    deps.assertTrustedSender(event);
    if (deps.isBoundaryPending() || !isDataOwnerPushStamp(payload)) return;
    const owner = deps.getCurrentOwner();
    if (!owner || owner.dataOwnerId !== payload.dataOwnerId
      || owner.ownerGeneration !== payload.ownerGeneration) return;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
    const prefs = payload as { workerPermissionMode?: unknown; lastSelection?: unknown };
    if (isOrcaWorkerPermissionMode(prefs.workerPermissionMode)) {
      deps.setWorkerPermissionMode(prefs.workerPermissionMode);
    }
    if (Object.prototype.hasOwnProperty.call(prefs, 'lastSelection')) {
      deps.setCreationSelection?.(normalizeWorkerCreationSelection(prefs.lastSelection));
    }
  };
}
