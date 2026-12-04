import { useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

import { DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger } from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';

/** Radix handles pointer intent and sibling menus. The embedded controls keep their own keyboard behavior. */
export function InteractiveSubmenu({
  trigger,
  label,
  className,
  children,
  open: controlledOpen,
  onOpenChange,
  onKeyDown,
  focusSearch = false,
}: {
  trigger: ReactNode;
  label?: string;
  className?: string;
  children: ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onKeyDown?: (event: KeyboardEvent<HTMLDivElement>) => void;
  focusSearch?: boolean;
}) {
  const [localOpen, setLocalOpen] = useState(false);
  const triggerRef = useRef<HTMLDivElement>(null);
  const setOpen = (open: boolean) => {
    if (controlledOpen === undefined) setLocalOpen(open);
    onOpenChange?.(open);
  };

  return (
    <DropdownMenuSub open={controlledOpen ?? localOpen} onOpenChange={setOpen}>
      <DropdownMenuSubTrigger asChild ref={triggerRef} aria-label={label} className="w-full p-0">
        {trigger}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent
        aria-label={label}
        className={cn('z-[10001]', className)}
        collisionPadding={8}
        hoverHighlight={false}
        onClick={(event) => event.stopPropagation()}
        onFocus={(event) => {
          if (focusSearch && event.target === event.currentTarget) {
            event.currentTarget.querySelector('input')?.focus();
          }
        }}
        onEscapeKeyDown={(event) => {
          event.preventDefault();
          setOpen(false);
          triggerRef.current?.focus();
        }}
        onKeyDown={(event) => {
          const { currentTarget: panel, target } = event;
          if (!(target instanceof HTMLElement) || !panel.contains(target)) return;
          if (event.key === 'Tab') {
            // Radix disables Tab in menus. Keep Tab navigation inside the embedded form or list.
            const controls = Array.from(panel.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled)'));
            if (controls.length === 0) return;
            const index = controls.indexOf(target);
            const next = event.shiftKey ? (index > 0 ? index - 1 : controls.length - 1) : (index + 1) % controls.length;
            event.preventDefault();
            controls[next]?.focus();
            return;
          }
          onKeyDown?.(event);
        }}
      >
        <div
          className="contents"
          onKeyDown={(event) => {
            const target = event.target;
            if (!(target instanceof HTMLInputElement)) return;
            if (event.nativeEvent.isComposing || event.keyCode === 229 ||
                (event.key === 'ArrowLeft' && (target.type !== 'text' || (target.selectionStart ?? 0) > 0))) {
              event.stopPropagation();
              return;
            }
            if (event.key.length === 1) {
              onKeyDown?.(event);
              event.stopPropagation();
            }
          }}
        >
          {children}
        </div>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}
