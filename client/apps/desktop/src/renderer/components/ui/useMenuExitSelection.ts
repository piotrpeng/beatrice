import { useRef } from 'react';

/** Hand off focus to the selected editor after Radix removes the exiting menu. */
export function useMenuExitSelection<T>(scope: string | null, onSelect: (value: T) => void) {
  const pending = useRef<{ scope: string | null; value: T } | null>(null);
  return {
    queueSelection(value: T) {
      pending.current = { scope, value };
    },
    onCloseAutoFocus(event: Event) {
      const selection = pending.current;
      pending.current = null;
      if (!selection || scope === null || selection.scope !== scope) return;
      event.preventDefault();
      onSelect(selection.value);
    },
  };
}
