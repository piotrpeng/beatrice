/**
 * 右键菜单：右键弹出的就是这一项「…」里那份菜单项（照 Multica）。项目里没有 context-menu 组件，做法同收件箱：
 * 受控打开一份普通下拉菜单，锚在鼠标位置的隐形点上。
 *
 *   const ctx = useContextMenu();
 *   <div onContextMenu={ctx.onContextMenu}>…</div>
 *   {ctx.menu(items)}
 *
 * 输入框、可编辑区、右键在选中的文字上时不拦，留给系统的复制 / 粘贴菜单；里层已经弹了自己菜单的（链接、图片）也不拦。
 */
import { useState, type ComponentProps, type MouseEvent, type ReactNode } from 'react';

import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';

export interface MenuPoint {
  x: number;
  y: number;
}

/** 这次右键该交给系统菜单（编辑 / 复制），还是里层已经处理过 */
export function leaveToNative(e: MouseEvent): boolean {
  if (e.defaultPrevented) return true;
  const target = e.target as Element | null;
  if (target?.closest?.('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return true;
  const sel = typeof window !== 'undefined' ? window.getSelection() : null;
  return Boolean(sel && !sel.isCollapsed && sel.toString().trim() && target && sel.containsNode(target, true));
}

/**
 * 锚在某个点上的隐形触发点（下拉菜单 / 弹出层从这里展开）。要放在 `*Trigger asChild` 里：
 * ref 和其余属性必须落到 span 上，Radix 量不到它就不定位，菜单会停在窗口外面。
 */
export function PointAnchor({ at, ...props }: { at: MenuPoint } & ComponentProps<'span'>) {
  return <span aria-hidden {...props} className="pointer-events-none fixed size-px" style={{ left: at.x, top: at.y }} />;
}

export function useContextMenu() {
  const [at, setAt] = useState<MenuPoint | null>(null);
  return {
    at,
    onContextMenu: (e: MouseEvent) => {
      if (leaveToNative(e)) return;
      e.preventDefault();
      setAt({ x: e.clientX, y: e.clientY });
    },
    /** 菜单开着才渲染：里面的 hook（取数据）只在打开时跑 */
    menu: (items: ReactNode, props?: ComponentProps<typeof DropdownMenuContent>) =>
      at && (
        <DropdownMenu open onOpenChange={(open) => !open && setAt(null)}>
          <DropdownMenuTrigger asChild>
            <PointAnchor at={at} />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="start"
            className="min-w-40"
            data-testid="team-context-menu"
            // 菜单是传送到 body 的，React 事件仍会冒到行上：点菜单项别顺带打开这一行，在菜单上右键也别再弹
            onClick={(e) => e.stopPropagation()}
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
            }}
            onCloseAutoFocus={(e) => e.preventDefault()}
            {...props}
          >
            {items}
          </DropdownMenuContent>
        </DropdownMenu>
      ),
  };
}

export type ContextMenuState = ReturnType<typeof useContextMenu>;
