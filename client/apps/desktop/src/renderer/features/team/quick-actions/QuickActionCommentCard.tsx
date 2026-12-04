/**
 * 时间线里由快捷操作发出的评论（``quick_action_id`` 有值）：折叠成一行卡片，点开看完整请求。
 *
 *   {comment.quick_action_id ? <QuickActionCommentCard comment={comment} authorName={name} /> : <普通评论 />}
 *
 * 一行里是：⚡ 作者 · 发给的目标（评论首行的提及）· 请求摘要 · 时间。
 */
import { ChevronRight, Zap } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';

import { TeamMarkdown } from '../issues/mentions';
import type { QuickActionComment } from './model';

const MENTION_LINE = /^\[@([^\]]*)\]\(mention:\/\/(?:employee|squad)\/[^)]+\)\s*\n*/;

/** 拆出首行的目标提及（快捷操作渲染时固定写在最前面）和请求正文。 */
export function splitQuickActionContent(content: string): { target: string; prompt: string } {
  const m = MENTION_LINE.exec(content);
  return m ? { target: m[1], prompt: content.slice(m[0].length) } : { target: '', prompt: content };
}

export function QuickActionCommentCard({
  comment,
  authorName,
  defaultOpen = false,
}: {
  comment: QuickActionComment;
  authorName: string;
  defaultOpen?: boolean;
}) {
  const { t, i18n } = useTranslation('teamQuickActions');
  const [open, setOpen] = useState(defaultOpen);
  const { target, prompt } = splitQuickActionContent(comment.content);
  const summary = prompt.replace(/\s+/g, ' ').trim();
  return (
    <div className="rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)]">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex h-9 w-full min-w-0 items-center gap-2 px-3 text-left text-13"
      >
        <Zap className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" />
        <span className="shrink-0 font-medium">{authorName}</span>
        <span className="shrink-0 text-[var(--text-tertiary)]">
          {target ? t('card.usedFor', { name: target }) : t('card.used')}
        </span>
        {!open && <span className="min-w-0 flex-1 truncate text-[var(--text-secondary)]">{summary}</span>}
        {open && <span className="flex-1" />}
        <span className="shrink-0 text-xs text-[var(--text-tertiary)]">
          {new Date(comment.created_at).toLocaleString(i18n.language, { dateStyle: 'short', timeStyle: 'short' })}
        </span>
        <ChevronRight className={cn('h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)] transition-transform', open && 'rotate-90')} />
      </button>
      {open && (
        <div className="border-t border-[var(--border-default)] px-3 py-2">
          <TeamMarkdown content={comment.content} />
        </div>
      )}
    </div>
  );
}
