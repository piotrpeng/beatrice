/**
 * 评论框上方的批注计数（照 Multica reply-annotations）：悬停 / 点击 / 键盘打开浮层，
 * 浮层里看引用和意见、删除，点引用回到原文继续编辑；原文找不到时提示「原文已更改」。
 */
import { MessageSquare, X } from 'lucide-react';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';

import type { ReplyAnnotation } from './annotations';
import { commentDrafts, editAnnotationAtSource } from './drafts';

export function ReplyAnnotations({
  draftKey, annotations, disabled, revealSource,
}: {
  draftKey: string;
  annotations: ReplyAnnotation[];
  disabled?: boolean;
  revealSource?: (annotation: ReplyAnnotation) => void;
}) {
  const { t } = useTranslation('teamIssues');
  const [open, setOpen] = useState(false);
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const label = t('annotation.count', { count: annotations.length });
  const hover = (next: boolean) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setOpen(next), next ? 150 : 200);
  };
  if (!annotations.length) return null;
  return (
    <div className="px-2 pt-2">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            className="flex h-7 items-center gap-1 rounded-md border border-[var(--border-default)] px-2 text-xs hover:bg-[var(--surface-hover)]"
            onMouseEnter={() => hover(true)}
            onMouseLeave={() => hover(false)}
          >
            <MessageSquare className="h-3.5 w-3.5" />
            {label}
          </button>
        </PopoverTrigger>
        <PopoverContent
          side="top"
          align="start"
          aria-label={label}
          className="z-[10001] w-80 max-w-[calc(100vw-16px)] p-2"
          onOpenAutoFocus={(e) => e.preventDefault()}
          onMouseEnter={() => hover(true)}
          onMouseLeave={() => hover(false)}
        >
          <div className="flex max-h-64 flex-col gap-2 overflow-y-auto">
            {annotations.map((a, index) => (
              <div key={a.id} className="flex items-start gap-1" data-annotation-item={index + 1}>
                <span aria-hidden className="mt-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[var(--surface-chip)] text-xs tabular-nums">
                  {index + 1}
                </span>
                <div className="min-w-0 flex-1">
                  <button
                    type="button"
                    disabled={disabled}
                    aria-label={t('annotation.edit', { number: index + 1 })}
                    className="w-full rounded p-1 text-left text-sm hover:bg-[var(--surface-hover)]"
                    onClick={() => {
                      const found = editAnnotationAtSource(draftKey, a.id);
                      if (found || revealSource) {
                        setOpen(false);
                        setUnavailable(null);
                        if (!found) revealSource?.(a);
                      } else {
                        setUnavailable(a.id);
                      }
                    }}
                  >
                    <blockquote className="max-h-28 overflow-y-auto whitespace-pre-wrap break-words border-l-2 border-[var(--border-default)] pl-2 text-[var(--text-secondary)]">
                      {a.quote}
                    </blockquote>
                    {a.note && <p className="mt-1 whitespace-pre-wrap break-words">{a.note}</p>}
                  </button>
                  {unavailable === a.id && (
                    <p role="status" className="p-1 text-xs text-[var(--text-tertiary)]">
                      {t('annotation.sourceChanged')}
                    </p>
                  )}
                </div>
                <button
                  type="button"
                  disabled={disabled}
                  aria-label={t('annotation.remove', { number: index + 1 })}
                  className="rounded p-1 text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)]"
                  onClick={() => commentDrafts.removeAnnotation(draftKey, a.id)}
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>
        </PopoverContent>
      </Popover>
    </div>
  );
}
