import { AsyncLocalStorage } from 'node:async_hooks';

// A batch never transfers its authority to another tab through fallback lookup.
export const exactBrowserTarget = new AsyncLocalStorage<string | undefined>();
