/**
 * 延迟挂载弹层（照 Multica common/deferred-popup）：表格行、子任务行、看板卡片每行有好几个选择器，
 * 每个都带一整棵 Popover 和自己的数据订阅，而几乎没人点开。先画一个长得一模一样的假触发器，
 * 第一次点击（或回车 / 空格）时才换成真选择器并直接打开。
 *
 * 只给不受控的用法：调用方传了 `open` / `onOpenChange` / `defaultOpen` 就该一开始挂真的（`eager`）。
 */
import { cloneElement, isValidElement, useState, type ReactElement, type ReactNode } from 'react';

export function DeferredPopup({
  trigger,
  ariaLabel,
  eager = false,
  children,
}: {
  /** 触发器元素，和真选择器渲染的是同一个 */
  trigger: ReactNode;
  /** 真触发器上 Popover 会加的 aria-label */
  ariaLabel?: string;
  /** 不延迟，直接挂真的 */
  eager?: boolean;
  /** 挂真选择器；`open` 为 true 时让它挂上就打开 */
  children: (open: boolean) => ReactNode;
}) {
  // 一旦挂上真的就不再换回假的：eager 来自 defaultOpen 这类「只在刚挂上那一刻为真」的参数
  const [mode, setMode] = useState<'idle' | 'click' | 'eager'>(eager ? 'eager' : 'idle');
  if (eager && mode === 'idle') setMode('eager');
  if (mode === 'eager') return <>{children(false)}</>;
  if (mode === 'click') return <>{children(true)}</>;
  if (!isValidElement(trigger)) return <>{children(false)}</>;
  const element = trigger as ReactElement<{ 'aria-label'?: string }>;
  return cloneElement(element, {
    onClick: (e: React.MouseEvent) => {
      // 吞掉这一下：外层的行点击不该跟着触发，刚挂上的弹层也不该把它当「点在外面」而立刻关掉
      e.preventDefault();
      e.stopPropagation();
      setMode('click');
    },
    'aria-label': element.props['aria-label'] ?? ariaLabel,
    'aria-haspopup': 'dialog',
    'aria-expanded': false,
    'data-state': 'closed',
    'data-deferred-popup': '',
  } as Record<string, unknown>);
}
