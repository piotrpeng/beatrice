/**
 * 任务描述（常驻编辑器，或只读渲染）的选区批注：工具条「加入评论」，批注进任务底部新评论的草稿，发送后开一条新讨论。
 */
import { useMemo, type ReactNode, type RefObject } from 'react';

import { useIssueCatalog } from '../issues/catalog';
import { TeamMarkdown } from '../issues/mentions';
import type { TeamIssue } from '../issues/types';
import { DESCRIPTION_SOURCE_PREFIX } from './annotations';
import { draftKeys } from './drafts';
import { useCommentAnnotations } from './useCommentAnnotations';
import { AttachmentImageSizes } from './attachmentImage';

const NO_ATTACHMENTS: NonNullable<TeamIssue['attachments']> = [];

export function AnnotatableDescription({ issue, children }: { issue: TeamIssue; /** 给了就渲染它（常驻的描述编辑器），不给渲染只读的 Markdown */ children?: ReactNode }) {
  const catalog = useIssueCatalog();
  const sourceId = `${DESCRIPTION_SOURCE_PREFIX}${issue.id}`;
  const sources = useMemo(
    () => [{ id: sourceId, name: catalog.actorName(issue.creator_type, issue.creator_id), revision: issue.revision }],
    [sourceId, catalog, issue.creator_type, issue.creator_id, issue.revision],
  );
  const annotate = useCommentAnnotations({ draftKey: draftKeys.new(issue.space_id, issue.id), sources, forComment: true });
  return (
    <div ref={annotate.cardRef as RefObject<HTMLDivElement>} {...annotate.captureProps}>
      {/* 任务列表复选框：16px、和正文行高对齐，用产品的强调色（和 Solo 确认框里的复选框同一种写法） */}
      <div
        data-comment-content={sourceId}
        className="[&_input[type=checkbox]]:mr-1.5 [&_input[type=checkbox]]:size-4 [&_input[type=checkbox]]:align-[-3px] [&_input[type=checkbox]]:accent-[var(--text-primary)]"
      >
        <AttachmentImageSizes attachments={issue.attachments ?? NO_ATTACHMENTS}>
          {children ?? <TeamMarkdown content={issue.description} attachments={issue.attachments} />}
        </AttachmentImageSizes>
      </div>
      {/* 浮层是 portal，但 React 事件仍会冒泡到外面的容器 */}
      <div onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
        {annotate.popup}
      </div>
    </div>
  );
}
