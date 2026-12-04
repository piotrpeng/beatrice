/**
 * 选区批注（照 Multica use-comment-annotations）：
 * - 在 card（一条讨论 / 任务描述）里选中文字 → 选区工具条「加入回复」（描述是「加入评论」）
 * - 点了才弹批注框：Enter 确认（空内容不能确认），Shift+Enter 换行，Esc / 点框外取消本次未确认的修改
 * - 确认后进草稿，原文右侧出现编号标记；点编号继续编辑，批注框里的删除图标连同标记一起移除
 * - 每条回复最多 20 条批注，每次引用最多 4000 字
 *
 * 用法：card 根元素挂 `ref={cardRef} {...captureProps}`，可批注的正文挂 `data-comment-content={id}`，再渲染 `popup`。
 */
import { ArrowUp, MessageSquarePlus, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';

import {
  annotationRange,
  captureCommentSelection,
  findAnnotationSource,
  MAX_ANNOTATION_QUOTE_LENGTH,
  MAX_REPLY_ANNOTATIONS,
  type CapturedSelection,
  type ReplyAnnotation,
} from './annotations';
import { TeamTip } from '../components/TeamTip';
import { cancelAnnotationSubmit, commentDrafts, registerAnnotationEditor, requestAnnotationSubmit, useDraftAnnotations } from './drafts';
import { SelectionFloat } from './SelectionFloat';

type Anchor = { id: string; range: Range; root: HTMLElement };

export interface AnnotationSource {
  id: string;
  name: string;
  revision?: number;
}

const highlightsSupported = () =>
  typeof Highlight !== 'undefined' && typeof CSS !== 'undefined' && !!(CSS as unknown as { highlights?: unknown }).highlights;

export function useCommentAnnotations({
  draftKey,
  sources,
  enabled = true,
  onAdded,
  onSendRequested,
  onSubmitDraft,
  forComment = false,
}: {
  draftKey: string;
  sources: AnnotationSource[];
  enabled?: boolean;
  onAdded?: () => void;
  onSendRequested?: () => void;
  onSubmitDraft?: () => void;
  /** 任务描述：工具条叫「加入评论」，进新评论草稿 */
  forComment?: boolean;
}) {
  const { t } = useTranslation('teamIssues');
  const cardRef = useRef<HTMLElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const [selection, setSelection] = useState<CapturedSelection | null>(null);
  const [editor, setEditor] = useState<{ annotation: ReplyAnnotation; existing: boolean } | null>(null);
  const restored = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [anchors, setAnchors] = useState<Anchor[]>([]);
  const annotations = useDraftAnnotations(draftKey);
  const annotationsRef = useRef(annotations);
  annotationsRef.current = annotations;
  const sourcesRef = useRef(sources);
  sourcesRef.current = sources;
  const onAddedRef = useRef(onAdded);
  onAddedRef.current = onAdded;
  const editing = editor?.annotation;
  const anchorKey = annotations.map((a) => a.id).join(',');
  const highlightName = `team-annotation-${useId().replace(/[^a-zA-Z0-9-]/g, '')}`;

  const close = useCallback(() => {
    commentDrafts.setPendingAnnotation(draftKey, undefined);
    restored.current = false;
    setSelection(null);
    setEditor(null);
    setError(null);
  }, [draftKey]);

  useEffect(() => {
    if (!enabled || !cardRef.current) return;
    const pending = commentDrafts.get(draftKey).pendingAnnotation;
    if (!pending) return;
    const source = findAnnotationSource(cardRef.current, pending.annotation.sourceCommentId);
    const range = source && annotationRange(source, pending.annotation);
    if (source && range) {
      restored.current = true;
      setSelection({ ...pending.annotation, range, root: source });
      setEditor(pending);
    }
  }, [draftKey, enabled]);

  const capture = () => {
    if (!enabled || !cardRef.current) return;
    const captured = captureCommentSelection(cardRef.current, window.getSelection());
    if (captured && sourcesRef.current.some((s) => s.id === captured.sourceCommentId)) {
      commentDrafts.setPendingAnnotation(draftKey, undefined);
      restored.current = false;
      setSelection(captured);
      setEditor(null);
      setError(null);
    }
  };

  // 下一次按下（不是完成拖选的那次）、Esc、焦点移走都关掉
  useEffect(() => {
    if (!selection) return;
    const inside = (target: EventTarget | null) =>
      target instanceof Element && target.closest('[data-reply-annotation-overlay]')?.getAttribute('data-reply-annotation-overlay') === draftKey;
    const onPointerDown = (e: PointerEvent) => {
      if (!inside(e.target)) close();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing) close();
    };
    const onFocusIn = (e: FocusEvent) => {
      if (!(e.target instanceof Element) || selection.root.contains(e.target) || inside(e.target)) return;
      close();
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('focusin', onFocusIn);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('focusin', onFocusIn);
    };
  }, [selection, draftKey, close]);

  // 已保存批注的原文位置（原文重渲染时重算）+ 高亮
  useEffect(() => {
    const card = cardRef.current;
    if (!anchorKey || !enabled || !card) {
      setAnchors((cur) => (cur.length ? [] : cur));
      return;
    }
    const update = () => {
      const next = annotationsRef.current.flatMap((a) => {
        const root = findAnnotationSource(card, a.sourceCommentId);
        const range = root && annotationRange(root, a);
        return root && range ? [{ id: a.id, range, root }] : [];
      });
      setAnchors(next);
      if (highlightsSupported()) CSS.highlights.set(highlightName, new Highlight(...next.map((a) => a.range)));
    };
    update();
    const observer = new MutationObserver((records) => {
      // 打字回复不用重扫长评论
      if (
        records.some((r) => {
          const target = r.target instanceof Element ? r.target : r.target.parentElement;
          return (
            target?.closest('[data-comment-content]') ||
            [...r.addedNodes, ...r.removedNodes].some(
              (n) => n instanceof Element && (n.matches('[data-comment-content]') || n.querySelector('[data-comment-content]')),
            )
          );
        })
      ) {
        update();
      }
    });
    observer.observe(card, { childList: true, subtree: true, characterData: true });
    return () => {
      observer.disconnect();
      if (highlightsSupported()) CSS.highlights.delete(highlightName);
    };
  }, [anchorKey, enabled, highlightName]);

  // 待确认的引用也高亮，但不算一条批注
  useEffect(() => {
    if (!selection || !editing || !highlightsSupported()) return;
    const name = `${highlightName}-selection`;
    CSS.highlights.set(name, new Highlight(selection.range));
    return () => {
      CSS.highlights.delete(name);
    };
  }, [selection, editing, highlightName]);

  const editAnnotation = useCallback((id: string): boolean => {
    const annotation = annotationsRef.current.find((a) => a.id === id);
    const root = cardRef.current && annotation && findAnnotationSource(cardRef.current, annotation.sourceCommentId);
    const range = root && annotation && annotationRange(root, annotation);
    if (!root || !range || !annotation) return false;
    (range.startContainer.parentElement ?? root).scrollIntoView?.({ block: 'center' });
    setSelection({ ...annotation, range, root });
    restored.current = false;
    setEditor({ annotation, existing: true });
    setError(null);
    return true;
  }, []);

  useEffect(() => registerAnnotationEditor(draftKey, editAnnotation), [draftKey, editAnnotation]);
  useEffect(() => () => cancelAnnotationSubmit(draftKey), [draftKey]);

  const limitError = useCallback((quote: string) =>
    quote.length > MAX_ANNOTATION_QUOTE_LENGTH
      ? t('annotation.quoteLimit', { count: MAX_ANNOTATION_QUOTE_LENGTH })
      : t('annotation.countLimit', { count: MAX_REPLY_ANNOTATIONS }), [t]);

  const add = useCallback((captured: CapturedSelection) => {
    const source = sourcesRef.current.find((s) => s.id === captured.sourceCommentId);
    if (!source) return setError(t('annotation.selectionFailed'));
    const { quote, start, prefix, suffix, sourceCommentId } = captured;
    const duplicate = annotationsRef.current.find(
      (a) => a.sourceCommentId === sourceCommentId && a.start === start && a.quote === quote && a.prefix === prefix && a.suffix === suffix,
    );
    if (quote.length > MAX_ANNOTATION_QUOTE_LENGTH || (!duplicate && annotationsRef.current.length >= MAX_REPLY_ANNOTATIONS)) {
      return setError(limitError(quote));
    }
    restored.current = false;
    setEditor({
      annotation: duplicate ?? {
        id: crypto.randomUUID(),
        sourceCommentId,
        sourceActorName: source.name,
        sourceRevision: source.revision,
        quote,
        start,
        prefix,
        suffix,
        note: '',
      },
      existing: !!duplicate,
    });
    setError(null);
    window.getSelection()?.removeAllRanges();
  }, [limitError, t]);

  const prepareAnnotation = useCallback((selected: Selection): (() => void) | null => {
    if (!enabled || !cardRef.current) return null;
    const captured = captureCommentSelection(cardRef.current, selected);
    if (!captured || !sourcesRef.current.some((source) => source.id === captured.sourceCommentId)) return null;
    return () => {
      setSelection(captured);
      add(captured);
    };
  }, [add, enabled]);

  const confirmNote = (sendDraft = false) => {
    if (!editor || !editor.annotation.note.trim()) return;
    if (editor.existing) commentDrafts.updateAnnotation(draftKey, editor.annotation.id, editor.annotation.note);
    else if (!commentDrafts.addAnnotation(draftKey, editor.annotation)) return setError(limitError(''));
    close();
    if (sendDraft) {
      onSendRequested?.();
      if (onSubmitDraft) onSubmitDraft();
      else requestAnnotationSubmit(draftKey);
    } else if (!editor.existing) onAddedRef.current?.();
  };

  const markerRanges = useMemo(() => {
    const groups = new Map<HTMLElement, Range[]>();
    for (const a of anchors) groups.set(a.root, [...(groups.get(a.root) ?? []), a.range]);
    return groups;
  }, [anchors]);
  const number = (id: string) => annotations.findIndex((a) => a.id === id) + 1;
  const confirmLabel = editor?.existing ? t('annotation.save') : t('annotation.confirmAdd');

  const popup = (
    <>
      {(annotations.length > 0 || editing) && (
        <style>{`::highlight(${highlightName}), ::highlight(${highlightName}-selection) { background: color-mix(in srgb, var(--accent-cta-bg) 22%, transparent); }`}</style>
      )}
      {enabled &&
        anchors.map((a) =>
          number(a.id) > 0 ? (
            <SelectionFloat key={a.id} range={a.range} source={a.root} owner={draftKey} markerRanges={markerRanges.get(a.root)}>
              <button
                type="button"
                data-annotation-marker={number(a.id)}
                aria-expanded={editing?.id === a.id}
                aria-label={t('annotation.edit', { number: number(a.id) })}
                className="flex h-6 w-6 items-center justify-center rounded-full bg-[var(--surface-chip)] text-xs tabular-nums text-[var(--text-primary)] shadow-sm aria-expanded:ring-2 aria-expanded:ring-[var(--accent-cta-bg)]"
                onClick={() => editAnnotation(a.id)}
              >
                {number(a.id)}
              </button>
            </SelectionFloat>
          ) : null,
        )}
      {enabled && selection && (
        <SelectionFloat
          range={selection.range}
          source={selection.root}
          owner={draftKey}
          onPositioned={() => inputRef.current?.focus({ preventScroll: true })}
        >
          <div className="rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] p-1 shadow-[var(--shadow-menu)]">
            {editing ? (
              <div className="flex w-64 max-w-[calc(100vw-26px)] flex-col gap-1">
                <textarea
                  ref={inputRef}
                  autoFocus={!restored.current}
                  value={editing.note}
                  rows={Math.min(4, Math.max(1, editing.note.split('\n').length))}
                  aria-label={t('annotation.noteLabel')}
                  placeholder={t('annotation.notePlaceholder')}
                  className="w-full resize-none rounded bg-transparent px-2 py-1.5 text-sm outline-none placeholder:text-[var(--text-placeholder)]"
                  onChange={(e) => {
                    const pending = { ...editor!, annotation: { ...editing, note: e.target.value } };
                    setEditor(pending);
                    commentDrafts.setPendingAnnotation(draftKey, pending);
                    setError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                    if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
                      e.preventDefault();
                      e.stopPropagation();
                      if (!e.repeat) confirmNote(e.metaKey || e.ctrlKey);
                    } else if (e.key === 'Escape') {
                      e.preventDefault();
                      e.stopPropagation();
                      close();
                    }
                  }}
                />
                <div className="flex items-center justify-end gap-1 px-1 pb-1">
                  {editor?.existing && (
                    <TeamTip text={t('annotation.remove', { number: number(editing.id) })}>
                      <button
                        type="button"
                        aria-label={t('annotation.remove', { number: number(editing.id) })}
                        className="mr-auto rounded p-1 text-[var(--text-tertiary)] hover:text-[var(--error-fg)]"
                        onClick={() => {
                          commentDrafts.removeAnnotation(draftKey, editing.id);
                          close();
                        }}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </TeamTip>
                  )}
                  <button
                    type="button"
                    disabled={!editing.note.trim()}
                    aria-keyshortcuts="Enter"
                    className="h-7 rounded-md bg-[var(--accent-cta-bg)] px-2 text-xs text-[var(--accent-pure-cta-fg)] disabled:opacity-50"
                    onClick={() => confirmNote()}
                  >
                    {confirmLabel}
                  </button>
                  <TeamTip text={t('annotation.sendDraft')}>
                    <button type="button" aria-label={t('annotation.sendDraft')} aria-keyshortcuts="Control+Enter Meta+Enter"
                      disabled={!editing.note.trim()} onClick={() => confirmNote(true)}
                      className="flex size-7 items-center justify-center rounded-md bg-[var(--surface-chip)] text-[var(--text-primary)] hover:bg-[var(--surface-hover)] disabled:opacity-50">
                      <ArrowUp size={14} />
                    </button>
                  </TeamTip>
                </div>
              </div>
            ) : (
              <button
                type="button"
                className="flex h-7 items-center gap-1 rounded-md px-2 text-xs hover:bg-[var(--surface-hover)]"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => add(selection)}
              >
                <MessageSquarePlus className="h-3.5 w-3.5" />
                {forComment ? t('annotation.addComment') : t('annotation.add')}
              </button>
            )}
          </div>
          {error && (
            <p role="alert" className={cn('mt-1 max-w-72 rounded-lg bg-[var(--surface-elevated)] p-2 text-xs text-[var(--error-fg)] shadow-[var(--shadow-menu)]')}>
              {error}
            </p>
          )}
        </SelectionFloat>
      )}
    </>
  );

  return {
    cardRef,
    editAnnotation,
    prepareAnnotation,
    popup,
    captureProps: {
      'data-annotation-thread': draftKey,
      onPointerUp: (e: React.PointerEvent) => {
        if (e.target instanceof Element && e.target.closest('[data-comment-content]') && !e.target.closest('button')) capture();
      },
      onKeyUp: (e: React.KeyboardEvent) => {
        if (e.shiftKey && e.key.startsWith('Arrow')) capture();
      },
    },
  };
}
