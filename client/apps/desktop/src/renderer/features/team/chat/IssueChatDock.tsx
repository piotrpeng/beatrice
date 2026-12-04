/**
 * 任务详情右侧的「私聊」分栏：带着这个任务和数字员工私下对话。Multica 是任务页右下角的浮动对话面板，
 * 这里放得下时停靠成最右一栏（左边缘可拖宽），不盖住正文；放不下（任务详情留不出 480px）时浮在右侧成抽屉
 * （宽 min(560px, 100% − 48px)，左侧阴影，不挤占任务详情）。停靠还是抽屉由任务详情页量好宽度传进来。
 * 两种形态同一种面板：实底（开壁纸也不透）+ 左边一条分隔线。
 * - 打开时接着这个任务最近一次的对话；没有就是新对话：默认员工是任务负责人（负责人是数字员工时），
 *   否则上次用过的员工，输入框右下的员工 pill 能换
 * - 第一条消息开头带上任务引用（`[UX-16 标题](mention://issue/<id>)`），员工执行时据此用 issue_get 取描述和评论；
 *   这类对话在对话页列表里标题前有任务小图标
 * - 头部：左边「新对话」，中间对话标题（单行省略），右边「在对话页打开」「关闭」；员工只在输入框的 pill 里
 */
import { useTranslation } from 'react-i18next';

import { useHorizontalResize } from '@/hooks/useHorizontalResize';
import { cn } from '@/lib/utils';

import type { TeamIssue } from '../issues/types';
import { DockChatPanel } from './DockChatPanel';

/** 停靠时的默认宽度，也是判断放不放得下用的宽度 */
export const DOCK_WIDTH = 420;

/** 停靠和抽屉同一种面板：Solo 右侧栏的实底（开壁纸也不透），左边一条分隔线 */
const PANEL = 'flex flex-col border-l border-[var(--border-default)] bg-[var(--surface)]';

export function IssueChatDock({
  issue,
  drawer,
  maxWidth,
  onClose,
}: {
  issue: TeamIssue;
  /** 放不下停靠栏：浮在右侧成抽屉 */
  drawer: boolean;
  /** 停靠时最宽多少（给任务详情留出最小宽度） */
  maxWidth: number;
  onClose: () => void;
}) {
  const { t } = useTranslation('teamChat');
  const { width, isDragging, handleDragStart, resetWidth } = useHorizontalResize({
    storageKey: 'team.issueChatDockWidth',
    defaultWidth: DOCK_WIDTH,
    minWidth: 360,
    maxWidth: 760,
    invert: true,
  });
  const body = (
    <DockChatPanel
      // 接着这个任务最近一次的对话；没有就新对话，默认员工是任务负责人（负责人是数字员工时）
      pickChat={(chats) =>
        chats.filter((c) => c.issue_id === issue.id && c.status === 'active').sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0]?.id ?? null
      }
      preferredEmployee={issue.assignee_type === 'employee' ? issue.assignee_id : null}
      issueRef={{ id: issue.id, identifier: issue.identifier, title: issue.title, status: issue.status, status_category: issue.status_category }}
      onClose={onClose}
    />
  );

  if (drawer) {
    return (
      <aside
        aria-label={t('dock.title')}
        className={cn(PANEL, 'absolute inset-y-0 right-0 z-30 w-[min(560px,calc(100%-48px))] shadow-[-12px_0_32px_-8px_rgba(0,0,0,0.18)]')}
        data-issue-chat-dock="drawer"
      >
        {body}
      </aside>
    );
  }
  return (
    <aside
      aria-label={t('dock.title')}
      className={cn(
        PANEL,
        'relative h-full shrink-0',
        isDragging && 'cursor-col-resize select-none',
      )}
      style={{ width: Math.min(width, maxWidth) }}
      data-issue-chat-dock="docked"
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={t('dock.resize')}
        className="group/handle absolute left-0 top-0 z-10 h-full w-[4px] cursor-col-resize"
        onPointerDown={handleDragStart}
        onDoubleClick={resetWidth}
      >
        <div className="absolute left-0 top-0 h-full w-px bg-transparent transition-colors group-hover/handle:bg-[var(--settings-section-desc)]" />
      </div>
      {body}
    </aside>
  );
}
