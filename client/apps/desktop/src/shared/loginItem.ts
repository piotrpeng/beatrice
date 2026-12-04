/** OS-owned login startup setting; only the local desktop may change it. */
// Modified by the Kwork project.
export interface LoginItemState {
  available: boolean;
  /** Only installed (packaged) builds own a stable executable path to register. */
  unavailableReason?: 'development';
  enabled: boolean;
  requiresApproval?: boolean;
}

export const LOGIN_ITEM_GET_CHANNEL = 'login-item:get';
export const LOGIN_ITEM_SET_CHANNEL = 'login-item:set';
