import { useEffect } from 'react';

const isTyping = (el: EventTarget | null) =>
  el instanceof HTMLElement && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));

/**
 * 不带修饰键的单字母快捷键（照 Multica 的 C 新建）：焦点在输入框里、或有弹窗 / 菜单开着时不抢。
 * Team 和 Solo 侧栏的「新建」共用。run 传 null 时不挂。
 */
export function useBareKeyShortcut(key: string, run: (() => void) | null) {
  useEffect(() => {
    if (!run) return undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== key || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.repeat || e.isComposing) return;
      if (isTyping(e.target) || document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"]')) return;
      e.preventDefault();
      run();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [key, run]);
}
