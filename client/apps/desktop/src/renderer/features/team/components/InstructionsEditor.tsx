/**
 * 小队 / 数字员工的指令输入框（照 Multica squad-detail-page 的 ContentEditor、instructions-editor）：
 * 和任务描述同一个所见即所得编辑器，存的仍是 Markdown 原文；这里不挂 @ 候选（指令里不引用人）。
 * 只在用户动手编辑时才回调 `onChange`，所以线上已有的纯文本指令打开后不改就原样留着，不会被编辑器重写一遍。
 * 编辑器只在挂载时读 `value`：`value` 变成不是自己刚吐出去的内容（AI 起草、复制、恢复草稿、别处改了）时重新挂载换上；
 * 自己吐出去又存回来的不动，光标和撤销栈都在。`readOnly` 时整块不可点、不可聚焦。
 */
import { lazy, Suspense, useRef } from 'react';

import { cn } from '@/lib/utils';

const CommentEditor = lazy(() => import('../comments/CommentEditor').then((m) => ({ default: m.CommentEditor })));

export function InstructionsEditor({ value, onChange, label, placeholder, readOnly, resetKey, className }: {
  value: string;
  onChange: (markdown: string) => void;
  label: string;
  placeholder: string;
  readOnly?: boolean;
  resetKey?: string | number;
  /** 外框的最小高度等 */
  className?: string;
}) {
  const seen = useRef({ value, emitted: value, version: 0 });
  if (value !== seen.current.value) {
    if (value !== seen.current.emitted) seen.current.version += 1;
    seen.current.value = value;
  }
  const emit = (md: string) => {
    if (readOnly) return;
    seen.current.emitted = md;
    onChange(md);
  };
  return (
    <div inert={readOnly} aria-disabled={readOnly || undefined}
      className={cn('overflow-y-auto rounded-xl border border-[var(--settings-input-border)] bg-[var(--settings-input-bg)] px-4 py-3 focus-within:border-[var(--settings-source-meta)]',
        readOnly && 'opacity-70', className)}>
      <Suspense fallback={<div className="min-h-[160px]" />}>
        <CommentEditor key={`${resetKey ?? ''}:${seen.current.version}`} lists initial={value} label={label} placeholder={placeholder}
          className="min-h-full text-15 leading-[1.6]" onChange={emit} onTrigger={() => {}} onKeyDown={() => false} />
      </Suspense>
    </div>
  );
}
