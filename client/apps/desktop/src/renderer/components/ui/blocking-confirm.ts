import { createContext, useContext, useState } from 'react';

export const BlockingConfirmContext = createContext(false);

/** Leave lower, already open dialogs mounted. Delay new dialogs so they
 * cannot take the active dialog's Radix focus scope and keyboard events. */
export function useConfirmOpen(requestedOpen: boolean): boolean {
  const blocking = useContext(BlockingConfirmContext);
  const [shown, setShown] = useState(() => requestedOpen && !blocking);
  const next = requestedOpen && (shown || !blocking);
  if (next !== shown) setShown(next);
  return next;
}
