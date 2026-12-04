/**
 * 讨论底部的回复框（照 Multica ReplyInput + useLazyEditor）：回复框常驻，但没人碰它时只画一个外观一样的静态壳
 * （头像旁一行占位字 + 回形针 + 发送的样子，不画外框），点进去 / 聚焦敲字 / 点评论上的「回复」图标 / 加批注 / 已有草稿时才挂真正的评论框。
 * 长讨论里每条串都挂一个编辑器开销大；壳里的发送只是摆样子（aria-hidden + inert），不暴露成名叫「发送」的按钮。
 * 在壳上直接敲字：这一个字符带进挂好的评论框，不丢。壳里的回形针是真的：点它直接弹出选文件，选完挂上评论框，文件在评论框光标处放占位上传、传完嵌进正文。
 */
import { Paperclip } from 'lucide-react';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { SendButton } from '@/components/new-chat/SendButton';

import { TeamTip } from '../../components/TeamTip';
import { draftKeys, useCommentDraft } from '../../comments/drafts';
import type { TeamComment, TeamIssue, TeamRun } from '../types';
import { CommentComposer } from './CommentComposer';

const noop = () => {};

export function LazyReplyComposer({
  issue,
  runs,
  parentId,
  thread,
  focusToken,
  canReplyTo,
  onSent,
}: {
  issue: TeamIssue;
  runs: TeamRun[];
  parentId: string;
  thread: readonly TeamComment[];
  /** 变大就唤醒并把光标送进去（点评论上的「回复」图标、加批注） */
  focusToken: number;
  canReplyTo?: (commentId: string) => boolean;
  onSent?: (comment: TeamComment) => void;
}) {
  const { t } = useTranslation('teamIssues');
  const draft = useCommentDraft(draftKeys.reply(issue.space_id, issue.id, parentId));
  const hasDraft = Boolean(draft.content.trim() || draft.annotations.length || draft.attachments.length);
  // 醒过就不再收回壳（发送后的触发结果还在评论框里）
  const [woken, setWoken] = useState<{ focus: boolean; typed?: string; files?: File[] } | null>(null);
  if (!woken && (hasDraft || focusToken)) setWoken({ focus: focusToken > 0 });
  if (woken) {
    return (
      <CommentComposer
        issue={issue}
        runs={runs}
        parentId={parentId}
        thread={thread}
        typed={woken.typed}
        pickedFiles={woken.files}
        // 自己点进来的也要聚焦：挂载和聚焦在同一次点击的提交里完成，之后敲的字直接进编辑器
        focusToken={focusToken + (woken.focus ? 1 : 0)}
        canReplyTo={canReplyTo}
        onSent={onSent}
      />
    );
  }
  return <Shell label={t('comment.replyPlaceholder')} attachLabel={t('attachment.add')} wake={setWoken} />;
}

function Shell({
  label,
  attachLabel,
  wake,
}: {
  label: string;
  attachLabel: string;
  wake: (w: { focus: boolean; typed?: string; files?: File[] }) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <div
      data-reply-shell
      className="relative cursor-text rounded-md"
      onClick={() => wake({ focus: true })}
    >
      <div
        role="button"
        tabIndex={0}
        aria-label={label}
        // 和挂上后的空回复框同高：一行字（15px / 1.6）加上下 4px，没有外框，按钮贴在这一行右边
        className="py-1 pr-20 text-15 leading-[1.6] text-[var(--text-tertiary)] focus-visible:outline-none"
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            wake({ focus: true });
          } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
            e.preventDefault();
            wake({ focus: true, typed: e.key });
          }
        }}
      >
        {label}
      </div>
      <div className="absolute bottom-0.5 right-0 flex items-center gap-2 px-2">
        <input
          ref={input}
          type="file"
          multiple
          hidden
          aria-label={attachLabel}
          onClick={(e) => e.stopPropagation()}
          onChange={(e) => {
            const files = Array.from(e.target.files ?? []);
            if (files.length) wake({ focus: true, files });
          }}
        />
        <TeamTip text={attachLabel}>
          <button
            type="button"
            aria-label={attachLabel}
            className="flex h-7 items-center gap-1 rounded-md px-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
            onClick={(e) => {
              e.stopPropagation();
              input.current?.click();
            }}
          >
            <Paperclip className="h-3.5 w-3.5" />
          </button>
        </TeamTip>
        <span className="flex-1" />
        <div aria-hidden inert>
          <SendButton disabled onClick={noop} />
        </div>
      </div>
    </div>
  );
}
