// Modified by the Kwork project.
import { useCallback, useEffect, useRef } from 'react';

import { isInteractiveFocusedElement } from './composerBlankPointerFocus';

export interface ComposerFocusEditor {
  readonly isDestroyed: boolean;
  readonly isEditable: boolean;
  readonly isFocused: boolean;
  readonly view: { readonly dom: HTMLElement };
  readonly commands: { focus: () => unknown };
}

interface PendingComposerFocusRestore {
  readonly editor: ComposerFocusEditor;
  readonly focusAnchor: Element | null;
}

export function hasFocusMovedToInteractiveElement(
  focusAnchor: Element | null,
  editorDom: HTMLElement,
): boolean {
  const activeElement = editorDom.ownerDocument.activeElement;
  if (
    !activeElement ||
    activeElement === editorDom.ownerDocument.body ||
    activeElement === editorDom.ownerDocument.documentElement
  ) {
    return false;
  }
  if (activeElement === focusAnchor) return false;
  if (editorDom.contains(activeElement)) return false;
  return isInteractiveFocusedElement(activeElement);
}

export function hasNonCollapsedSelectionOutsideComposer(editorDom: HTMLElement): boolean {
  const selection = editorDom.ownerDocument.getSelection?.() ?? null;
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return false;
  const { anchorNode, focusNode } = selection;
  if (!anchorNode || !focusNode) return false;
  return !editorDom.contains(anchorNode) || !editorDom.contains(focusNode);
}

export function useComposerSendFocusRestore(
  editor: ComposerFocusEditor | null,
  composerTypingLocked: boolean,
): () => void {
  const pendingRestoreRef = useRef<PendingComposerFocusRestore | null>(null);

  useEffect(() => {
    if (!editor) return;
    const editorDom = editor.view.dom;
    const ownerDocument = editorDom.ownerDocument;
    const cancelRestoreForOutsidePointer = (event: PointerEvent) => {
      const pendingRestore = pendingRestoreRef.current;
      if (!pendingRestore || pendingRestore.editor !== editor) return;
      const target = event.target;
      if (target instanceof Node && editorDom.contains(target)) return;
      pendingRestoreRef.current = null;
    };

    ownerDocument.addEventListener('pointerdown', cancelRestoreForOutsidePointer, true);
    return () => {
      ownerDocument.removeEventListener('pointerdown', cancelRestoreForOutsidePointer, true);
    };
  }, [editor]);

  useEffect(() => {
    if (!editor || composerTypingLocked) return;

    const pendingRestore = pendingRestoreRef.current;
    if (!pendingRestore) return;
    if (pendingRestore.editor !== editor) {
      pendingRestoreRef.current = null;
      return;
    }

    const frame = window.requestAnimationFrame(() => {
      if (pendingRestoreRef.current !== pendingRestore) return;
      if (editor.isDestroyed) {
        pendingRestoreRef.current = null;
        return;
      }
      // A second lock can begin before this frame runs. Keep the pending intent
      // so the next unlocked effect can try again instead of dropping it.
      if (!editor.isEditable) return;
      if (editor.isFocused) {
        pendingRestoreRef.current = null;
        return;
      }
      if (
        hasFocusMovedToInteractiveElement(pendingRestore.focusAnchor, editor.view.dom) ||
        hasNonCollapsedSelectionOutsideComposer(editor.view.dom)
      ) {
        pendingRestoreRef.current = null;
        return;
      }

      pendingRestoreRef.current = null;
      editor.commands.focus();
    });

    return () => window.cancelAnimationFrame(frame);
  }, [composerTypingLocked, editor]);

  return useCallback(() => {
    if (editor && !editor.isDestroyed && editor.isFocused) {
      pendingRestoreRef.current = {
        editor,
        focusAnchor: editor.view.dom.ownerDocument.activeElement,
      };
      return;
    }
    // 发送锁已经把焦点抢走之后,dispatchSend 还会再 capture 一次。此时编辑器不再
    // focused,但「锁之前用户确实在输入框里」这个意图必须留着,否则解锁后不会还原
    // 焦点。只有换了编辑器 / 编辑器已销毁才丢弃。
    const pendingRestore = pendingRestoreRef.current;
    if (pendingRestore && editor && pendingRestore.editor === editor && !editor.isDestroyed) {
      return;
    }
    pendingRestoreRef.current = null;
  }, [editor]);
}
