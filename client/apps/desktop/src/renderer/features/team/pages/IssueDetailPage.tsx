/**
 * 任务详情（照 Multica issue-detail）：
 * - 头部：面包屑（[来处 ›] 项目 › 编号）、私聊、「N 个数字员工工作中」（悬停看每个人，issues/detail/AgentActivityChip）、置顶。从收件箱 / 我的任务点进来（路由 state.from）时
 *   面包屑前多一个「收件箱」/「我的任务」，点了后退回去（那边从地址恢复选中和页签）
 * - 主栏：标题（多行自动增高）、属性栏收起时的紧凑属性条（状态、优先级、负责人、最近一次运行）、
 *   最近一次运行失败的红条、描述（issues/detail/IssueDescription：自动保存、冲突对比、表情回应、附件）、子任务（按阶段）、
 *   时间线、吸在底部的评论框。标题照 Multica 失焦保存，别人同时改了标题时出「服务端版本 / 我的版本」对比（RevisionConflict）
 * - 右栏（Multica 顺序，分区间留白不画线，头统一用 SidebarSectionHeader）：属性、快捷操作、唤醒、父任务、重复、合并请求、产物、执行日志（含费用合计与运行记录弹窗）、详情（创建者与时间）
 * - 「私聊」打开后，最右边再停靠一栏和数字员工的私下对话（chat/IssueChatDock），属性栏收进头部「属性」按钮，
 *   成「任务详情 + 对话」两栏；放不下「任务详情 480 + 对话 420」时对话改成浮在右侧的抽屉，任务详情不被挤
 * - 头部最右是「…」，和列表行右键同一份任务菜单（IssueActionsMenu），删除任务只在这里面；放不下时（页面窄于 720）置顶也只留在「…」里，
 *   任务编号和「私聊」一直看得见
 * - 订阅（照 Multica）：「动态」标题右边是订阅 / 取消订阅按钮和订阅者头像（inbox/SubscribeButton）
 * - 「…」左边的「在新窗口打开」图标把这条任务弹成独立窗口（地址带 teamIssueWindow=1，TeamIssueWindowLayout 只留这一页）；预览和弹出窗口里不显示
 * - 照 Multica：Ctrl/Cmd+F 在正文栏里查找（issues/detail/IssueFind）；正文栏右缘快捷跳转小地图（ThreadMinimap：概览、子任务、讨论）；
 *   离开再回到这个任务时滚回上次的位置（components/scrollRestore）；右栏左缘可拖宽，宽度记在本机
 * - 从评论创建的子任务：标题下一行来源条（issues/detail/SourceContext），点开看来源快照
 * - 定位评论：收件箱传 `highlightCommentId`，地址带 `?comment=<id>`（来源快照「跳转到来源评论」），时间线加载好后滚过去高亮
 *   （issues/detail/commentFocus），这时不滚回上次的位置；评论菜单「从这条评论创建子任务」打开带来源预览的新建对话框
 * - `IssueDetailBody` 的 `peek` 版是任务列表里的侧边预览（issues/peek）：照 Multica variant="peek"，没有属性栏（标题下一排属性代替）、
 *   小地图、滚动恢复和「私聊」，置顶只在「…」里，头部左边是预览的上下切换、右边是「打开完整页面」和关闭
 */
import { useQuery } from '@tanstack/react-query';
import { AppWindow, Archive, Check, MessageCircle, MoreHorizontal, Pin, PinOff } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';

import { useAppShortcutDisplay } from '@/hooks/useAppShortcut';
import { isTeamIssueWindow } from '@/lib/secondaryWindow';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { useAuth } from '@/contexts/AuthContext';
import { Collapse } from '@/components/ui/collapse';
import { Button } from '@/components/ui/button';

import { TeamTip } from '../components/TeamTip';
import { decodeTeamError } from '../api';
import { setAskDockOpen } from '../chat/floatingChatStore';
import { DOCK_WIDTH, IssueChatDock } from '../chat/IssueChatDock';
import { useComposerPrefs } from '../comments/composerPrefs';
import { useBackLink, type BackLink } from '../components/backLink';
import { TeamBreadcrumb } from '../components/TeamBreadcrumb';
import { LoadFailed } from '../components/LoadStates';
import { IssueInboxSnoozeButton } from '../inbox/IssueInboxSnoozeButton';
import { IssueInboxRestoreButton } from '../inbox/IssueInboxRestoreButton';
import { useScrollParent } from '../components/motion';
import { useScrollRestore } from '../components/scrollRestore';
import { teamQueryClient } from '../query/client';
import { issueDetailOptions } from '../query/issueDetail';
import { TeamPage, WhenAsideHidden } from '../components/TeamPage';
import { useMarkIssueInboxReadWhileViewing } from '../inbox/useMarkIssueInboxReadWhileViewing';
import { useMarkIssueReadWhileViewing } from '../issues/useMarkIssueReadWhileViewing';
import { SubscribeButton } from '../inbox/SubscribeButton';
import { PreviewSequenceProvider } from '../issues/attachments';
import { collectIssuePreviewSequence } from '../issues/markdownMedia';
import { useIssueCatalog } from '../issues/catalog';
import { catalogProject } from '../projects/model';
import { CreateIssueDialog } from '../issues/CreateIssueDialog';
import { useIssueCreatedToast } from '../issues/createdToast';
import { CommentComposer } from '../issues/detail/CommentComposer';
import { CommentFocusContext, commentLandingTarget, useCommentLanding } from '../issues/detail/commentFocus';
import { revealThread } from '../issues/detail/reveal';
import { DeliverablesSection } from '../issues/detail/DeliverablesSection';
import { DuplicatesSection } from '../issues/detail/DuplicatesSection';
import { AgentActivityChip } from '../issues/detail/AgentActivityChip';
import { ExecutionLog, FailedRunBanner, latestFailedRun } from '../issues/detail/ExecutionLog';
import { ArchivedLine } from '../issues/detail/ArchivedLine';
import { IssueDetailContent, IssueDiscussion } from '../issues/detail/IssueDetailContent';
import { AddBlockerDialog, BlockersSection, BlockedOnLine, UnblockDialog } from '../issues/detail/BlockedOn';
import { ParentLine } from '../issues/detail/ParentLine';
import { StatusIcon } from '../issues/icons';
import { IssueAsideSkeleton, IssueBodySkeleton, TimelineSkeleton, type IssueOpeningSummary } from '../issues/detail/IssueDetailSkeleton';
import { IssueDescription } from '../issues/detail/IssueDescription';
import { SidebarSectionHeader } from '../issues/detail/SidebarSectionHeader';
import { FindMirror, FindQueryProvider, IssueFindBar, useIssueFind } from '../issues/detail/IssueFind';
import { JumpToLatest } from '../issues/detail/JumpToLatest';
import { AssigneeField, IssueProperties, ParentSection, PropertyStrip } from '../issues/detail/IssueProperties';
import { IssueSidebarLayout } from '../issues/detail/IssueSidebarLayout';
import { RevisionConflictCompare, saveTextField } from '../issues/detail/RevisionConflict';
import { SourceContextBadge } from '../issues/detail/SourceContext';
import { expandSubIssues, SubIssues } from '../issues/detail/SubIssues';
import { ThreadMinimap, type MinimapThread } from '../issues/detail/ThreadMinimap';
import { mergeRepeatedRunErrors, Timeline } from '../issues/detail/Timeline';
import { useIssueDetail } from '../issues/detail/useIssueDetail';
import { jumpToRun, jumpToTimelineComment } from '../issues/detail/timelineNav';
import { ActorAvatar } from '../avatar/ActorAvatar';
import { type HandoffChoice } from '../issues/pickers';
import { IssueActionsMenu, useIssuePin } from '../issues/IssueActionsMenu';
import { useIssueWriter } from '../issues/runConfirm';
import { MemberHoverCard, memberPath } from '../members/MemberBits';
import type { TeamComment, TeamIssue } from '../issues/types';
import { promptsUnblock } from '../issues/unblock';
import { SKIP_ROUTE_MEMORY, teamPath, useTeamSpaceId } from '../nav';
import { QuickActionsSection } from '../quick-actions/QuickActionsSection';
import { StatusPicker } from '../issues/pickers';
import { rememberRecent } from '../search/recent';
import { PullRequestsSection } from '../vcs/PullRequestsSection';
import { WakeupHeaderChip } from '../wakeups/WakeupHeaderChip';
import { WAKEUPS_SECTION_ID, WakeupsSection } from '../wakeups/WakeupsSection';

/** 短日期（月 日，不是今年的带年）；完整时间放在悬停浮层里 */
function shortDate(iso: string, locale: string): string {
  const d = new Date(iso);
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleDateString(locale, { month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) });
}

/** 右栏「详情」区（照 Multica）：创建者（头像 + 名字）、创建时间、更新时间；可折叠 */
function DetailsSection({ issue, locale }: { issue: TeamIssue; locale: string }) {
  const { t } = useTranslation('teamIssues');
  const catalog = useIssueCatalog();
  const [open, setOpen] = useState(true);
  const creator = catalog.actorName(issue.creator_type, issue.creator_id) || '—';
  const requesterId = issue.creator_type === 'employee' ? issue.requester_id : null;
  const requester = requesterId ? catalog.actorName('member', requesterId) : '';
  const requestedOnBehalfOf = requester ? t('field.requestedOnBehalfOf', { name: requester }) : '';
  const when = (iso: string) => (
    <TeamTip text={new Date(iso).toLocaleString(locale)}>
      <span className="text-[var(--text-secondary)]">{shortDate(iso, locale)}</span>
    </TeamTip>
  );
  const row = (label: string, value: ReactNode, multiline = false) => (
    <div className={cn('col-span-2 -mx-2 grid min-h-8 grid-cols-subgrid rounded-md px-2', multiline ? 'items-start py-1.5' : 'items-center')}>
      <span className="min-w-0 text-xs text-[var(--text-secondary)]">{label}</span>
      <div className={cn('flex min-w-0 gap-1.5 truncate text-xs', multiline ? 'items-start' : 'items-center')}>{value}</div>
    </div>
  );
  return (
    <section aria-label={t('detail.details')} data-testid="issue-details">
      <SidebarSectionHeader title={t('detail.details')} open={open} onToggle={() => setOpen((v) => !v)} />
      <Collapse open={open}>
        <div className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5 pl-2">
          {row(
            t('field.creator'),
            <>
              <ActorAvatar name={creator} type={issue.creator_type} id={issue.creator_id} hoverCard />
              <div className="flex min-w-0 flex-1 flex-col">
                <span className="truncate">{creator}</span>
                {requesterId && requestedOnBehalfOf && (
                  <MemberHoverCard userId={requesterId}>
                    <Link
                      to={memberPath(issue.space_id, requesterId)}
                      title={requestedOnBehalfOf}
                      className="block truncate text-11 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    >
                      {requestedOnBehalfOf}
                    </Link>
                  </MemberHoverCard>
                )}
              </div>
            </>,
            !!requestedOnBehalfOf,
          )}
          {row(t('field.createdAt'), when(issue.created_at))}
          {row(t('field.updatedAt'), when(issue.updated_at))}
        </div>
      </Collapse>
    </section>
  );
}

/** 任务详情最少留多宽，才和「私聊」并排停靠；不够就让对话浮成抽屉 */
const DETAIL_MIN_WIDTH = 480;
/** 任务详情页面窄于它时，头部不再平铺置顶 / 删除（「…」里有） */
const HEADER_TIGHT_WIDTH = 720;
/** 标题框的字体、行高；查找时底下垫的镜像要一模一样 */
const TITLE_CLASS = 'text-xl font-semibold';
const ISSUE_ASIDE_COLLAPSE_KEY = 'team.issueAsideCollapsed';

/** 确认后先显示新值、失败再退回的简单字段（label / goal / 自定义属性等需要服务端解析的不在内） */
const OPTIMISTIC_KEYS = new Set(['status', 'priority', 'assignee_type', 'assignee_id', 'project_id', 'start_date', 'due_date', 'stage']);

/**
 * 「私聊」怎么摆：外层（任务详情 + 对话）放得下「任务详情 480 + 对话 420」就并排停靠，对话最宽到给任务详情留够 480；
 * 放不下就浮成抽屉。任务详情本身窄于 720 时头部收紧。
 */
export function issueChatLayout(boxWidth: number, pageWidth: number) {
  return {
    docked: boxWidth >= DETAIL_MIN_WIDTH + DOCK_WIDTH,
    dockMaxWidth: boxWidth - DETAIL_MIN_WIDTH,
    tight: pageWidth < HEADER_TIGHT_WIDTH,
  };
}

/** 量外层（任务详情 + 对话栏）和任务详情本身的宽度 */
function useWidths() {
  const [box, setBox] = useState<HTMLDivElement | null>(null);
  const [widths, setWidths] = useState({ box: Number.POSITIVE_INFINITY, page: Number.POSITIVE_INFINITY });
  useEffect(() => {
    const page = box?.firstElementChild;
    if (!box || !page || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      setWidths((w) => {
        const next = { ...w };
        for (const e of entries) {
          if (e.target === box) next.box = e.contentRect.width;
          else if (e.target === page) next.page = e.contentRect.width;
        }
        return next.box === w.box && next.page === w.page ? w : next;
      });
    });
    ro.observe(box);
    ro.observe(page);
    return () => ro.disconnect();
  }, [box]);
  return { ref: setBox, ...widths };
}

/**
 * 标题输入框（照 Multica TitleEditor）：非受控的 textarea，打字不走 React 状态，失焦才保存；
 * 要把框里的字换成别的（服务端新标题、放弃本地改动）时换 key 重建。
 */
function IssueTitleField({ issue, onMerge }: { issue: TeamIssue; onMerge: (next: TeamIssue) => void }) {
  const { t } = useTranslation('teamIssues');
  const input = useRef<HTMLTextAreaElement>(null);
  /** 框里的初始文字；gen 变了框重建 */
  const [view, setView] = useState({ text: issue.title, gen: 0 });
  /** 标题冲突时留住的本地版本（对比视图开着） */
  const [titleConflict, setTitleConflict] = useState<string | null>(null);
  /** 开始改标题时服务端的标题；改着的时候实时推来的新标题不覆盖输入框 */
  const titleBase = useRef<string | null>(null);
  /** 框里显示成 `text`：已经是这段字就不重建 */
  const show = (text: string) =>
    setView((v) => (input.current && input.current.value === text ? { ...v, text } : { text, gen: v.gen + 1 }));
  useEffect(() => {
    if (titleBase.current === null && titleConflict === null) show(issue.title);
  }, [issue.title, issue.revision, titleConflict]); // eslint-disable-line react-hooks/exhaustive-deps
  /** 存标题：`base` 是开始改时的服务端标题；别人这期间改过标题就留住本地版本出对比（base 留着，再失焦仍按它判） */
  const saveTitle = async (next: string, base: string) => {
    try {
      const r = await saveTextField(issue, 'title', next, base);
      onMerge(r.issue);
      if (r.conflict) return setTitleConflict(next);
      titleBase.current = null;
      setTitleConflict(null);
      show(r.issue.title);
    } catch (e) {
      toast.error(decodeTeamError(e).message);
    }
  };
  const blurTitle = () => {
    const base = titleBase.current ?? issue.title;
    const next = (input.current?.value ?? '').trim();
    if (next && (next !== base || titleConflict !== null)) return void saveTitle(next, base);
    // 没改（或清空了）：回到服务端最新标题，对比开着时回到本地版本
    if (titleConflict === null) titleBase.current = null;
    show(titleConflict ?? issue.title);
  };
  return (
    <>
      {/* 标题随内容自动增高、整段换行（Enter 保存，不插换行）；查找时底下垫一层镜像画高亮 */}
      <div className="relative">
        <FindMirror text={titleConflict ?? view.text} className={TITLE_CLASS} />
        <textarea
          key={view.gen}
          ref={input}
          aria-label={t('field.title')}
          rows={1}
          className={cn('relative w-full resize-none bg-transparent outline-none [field-sizing:content]', TITLE_CLASS)}
          defaultValue={view.text}
          onInput={(e) => {
            const el = e.currentTarget;
            if (el.value.includes('\n')) el.value = el.value.replace(/\n/g, ' ');
          }}
          onFocus={() => {
            titleBase.current ??= issue.title;
          }}
          onBlur={blurTitle}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
              e.preventDefault();
              (e.target as HTMLTextAreaElement).blur();
            }
          }}
        />
      </div>
      {titleConflict !== null && (
        <RevisionConflictCompare
          className="mt-2"
          field="title"
          serverValue={issue.title}
          localValue={titleConflict}
          onUseServer={() => {
            titleBase.current = null;
            setTitleConflict(null);
            show(issue.title);
          }}
          onKeepLocal={() => void saveTitle(titleConflict, issue.title)}
        />
      )}
    </>
  );
}

/** 侧边预览里用：`leading` 放在面包屑前（上一条 / 下一条），`trailing` 放在头部最右（打开完整页面、关闭），删掉任务后调 `onDeleted` */
export interface IssuePeekChrome {
  leading: ReactNode;
  trailing: ReactNode;
  onDeleted: () => void;
}

export function IssueDetailBody({
  issueId,
  summary,
  extraActions,
  onDone,
  onDeleted,
  back,
  highlightCommentId,
  highlightRunId,
  landingAttempt,
  peek,
  readsInbox = true,
}: {
  issueId: string;
  summary?: IssueOpeningSummary;
  extraActions?: ReactNode;
  /** 收件箱嵌入时给：头部「标记为已完成」（没完成时先改成已完成）/「归档」（已完成时），点完调它把这条通知归档 */
  onDone?: () => void;
  onDeleted?: () => void;
  back?: BackLink;
  highlightCommentId?: string;
  highlightRunId?: string;
  landingAttempt?: number;
  peek?: IssuePeekChrome;
  /** 打开时把这条任务的收件箱通知标已读；收件箱里嵌的那份传 false（它自己读选中的那条） */
  readsInbox?: boolean;
}) {
  const { t, i18n } = useTranslation('teamIssues');
  const { dataOwnerId, user } = useAuth();
  const viewerId = dataOwnerId ?? user?.id ?? null;
  const spaceId = useTeamSpaceId();
  const navigate = useNavigate();
  const archiveKey = useAppShortcutDisplay('team-archive-inbox');
  useMarkIssueInboxReadWhileViewing(spaceId, issueId, readsInbox);
  useMarkIssueReadWhileViewing(issueId);
  const backLink = useBackLink(peek ? undefined : back);
  const catalog = useIssueCatalog();
  const write = useIssueWriter();
  const [params] = useSearchParams();
  const requestedComment = highlightCommentId ?? params.get('comment');
  const pinnedRun = highlightRunId ? null : params.get('run');
  const requestedRun = highlightRunId ?? pinnedRun;
  const [searchSelection, setSearchSelection] = useState<{ issueId: string; commentId: string } | null>(null);
  const searchTarget = searchSelection?.issueId === issueId ? searchSelection.commentId : null;
  const selectSearchComment = useCallback((commentId: string | null) => {
    setSearchSelection((previous) => previous?.issueId === issueId && previous.commentId === commentId
      ? previous : commentId ? { issueId, commentId } : null);
  }, [issueId]);
  const detail = useIssueDetail(issueId, searchTarget ?? requestedComment);
  const composerPrefs = useComposerPrefs();
  const { issue, setIssue } = detail;
  const { pinned, loaded: pinsLoaded, toggle: togglePin } = useIssuePin(spaceId, issueId);
  // 父任务：读它自己的详情缓存（打开过父任务页就是现成的），查不到就当没有
  const parent = useQuery({ ...issueDetailOptions(issue?.parent_id ?? ''), enabled: Boolean(issue?.parent_id) }, teamQueryClient).data ?? null;
  const [chatOpen, setChatOpen] = useState(false);
  // 「私聊」开着时右下角浮动对话让开（两个面板会叠在一起），快捷键也改成关它
  useEffect(() => {
    if (!chatOpen) return;
    setAskDockOpen(true);
    return () => setAskDockOpen(false);
  }, [chatOpen]);
  /** 正在填「等谁 / 做什么」：改成受阻的那次改动（只改等谁时是空改动） */
  const [addingBlocker, setAddingBlocker] = useState(false);
  const [blocking, setBlocking] = useState<{ patch: Record<string, unknown>; handoff?: HandoffChoice } | null>(null);
  const widths = useWidths();
  const [scroller, setScroller] = useScrollParent<HTMLDivElement>();
  const [findRoot, setFindRoot] = useState<HTMLDivElement | null>(null);
  const find = useIssueFind(findRoot, scroller, issueId, selectSearchComment, detail.entries, detail.runs);
  const postedComment = pinnedRun ? detail.entries.findLast((entry) =>
    entry.type === 'comment' && !entry.deleted_at && entry.source_run_id === pinnedRun)?.id : undefined;
  const focusTarget = commentLandingTarget(requestedComment ?? postedComment, detail.entries);
  const hasLandingComment = detail.entries.some((e) => e.id === focusTarget);
  const highlighted = useCommentLanding(focusTarget, Boolean(issue) && hasLandingComment && !find.open, landingAttempt, scroller);
  const navigationTarget = searchTarget ?? (!find.open ? focusTarget : null);
  const hasNavigationTarget = detail.entries.some((e) => e.id === navigationTarget);
  useEffect(() => {
    if (!navigationTarget || !hasNavigationTarget || !scroller) return;
    let frame = requestAnimationFrame(() => {
      const mounted = [...scroller.querySelectorAll<HTMLElement>('[data-comment-id]')]
        .some((node) => node.dataset.commentId === navigationTarget);
      if (mounted) return;
      const timelineBox = scroller.querySelector('[data-timeline-find]')?.getBoundingClientRect();
      const view = scroller.getBoundingClientRect();
      // 长描述把列表整个推到视口外时，先滚进列表，Virtuoso 得到可测量的那一行再定位。
      if (timelineBox && timelineBox.top >= view.bottom) scroller.scrollTop += timelineBox.top - view.top;
      frame = requestAnimationFrame(() => jumpToTimelineComment(issueId, navigationTarget));
    });
    return () => cancelAnimationFrame(frame);
  }, [issueId, navigationTarget, hasNavigationTarget, scroller, landingAttempt]);
  const landingRun = !hasLandingComment && detail.runs.some((run) => run.id === requestedRun) ? requestedRun : null;
  useEffect(() => {
    if (!landingRun || !detail.timelineLoaded || !scroller) return;
    let frame = requestAnimationFrame(() => {
      const timeline = scroller.querySelector('[data-timeline-find]')?.getBoundingClientRect();
      const view = scroller.getBoundingClientRect();
      if (timeline && timeline.top >= view.bottom) scroller.scrollTop += timeline.top - view.top;
      frame = requestAnimationFrame(() => jumpToRun(issueId, landingRun));
    });
    return () => cancelAnimationFrame(frame);
  }, [issueId, landingRun, detail.timelineLoaded, scroller, landingAttempt]);
  // 要定位评论时不滚回上次的位置（照 Multica：新的定位优先）；预览总从顶上开始（照 Multica：一瞥，不是要回来的地方），也不给完整页留位置
  useScrollRestore(`issue:${issueId}`, peek ? null : scroller, Boolean(issue) && detail.timelineLoaded, Boolean(focusTarget || landingRun));
  /** 正在从这条评论创建子任务 */
  const [subIssueFrom, setSubIssueFrom] = useState<string | null>(null);
  const createdToast = useIssueCreatedToast(spaceId);
  const commentFocus = useMemo(
    () => ({ target: searchTarget ?? focusTarget, highlighted, onCreateSubIssue: setSubIssueFrom }),
    [focusTarget, searchTarget, highlighted],
  );
  /** 小地图的讨论：和时间线同样合并掉重复的运行报错，按时间排 */
  const threads = useMemo(() => {
    const roots: MinimapThread[] = [];
    const byRoot = new Map<string, MinimapThread>();
    const comments = mergeRepeatedRunErrors(detail.entries).entries.filter((e) => e.type === 'comment') as TeamComment[];
    for (const c of comments) {
      if (c.id !== c.thread_root_id) continue;
      const th = { root: c, replies: [] };
      roots.push(th);
      byRoot.set(c.id, th);
    }
    for (const c of comments) if (c.id !== c.thread_root_id) byRoot.get(c.thread_root_id)?.replies.push(c);
    return roots;
  }, [detail.entries]);
  /** 翻附件的顺序：任务描述的附件，再是每条评论的附件（照 Multica：一个任务页是一串） */
  const attachmentSequence = useMemo(
    () => collectIssuePreviewSequence(
      { content: issue?.description, attachments: issue?.attachments },
      detail.entries.filter((entry) => entry.type === 'comment'),
      detail.attachments ?? [],
    ),
    [detail.attachments, issue?.attachments, issue?.description, detail.entries],
  );

  useEffect(() => {
    if (issue)
      rememberRecent(spaceId, { type: 'issue', id: issue.id, identifier: issue.identifier, title: issue.title, status_category: issue.status_category });
  }, [spaceId, issue?.id, issue?.title, issue?.status_category]); // eslint-disable-line react-hooks/exhaustive-deps

  // 任务还没取回来 / 不存在：只给「任务」一级，能点回列表
  const listCrumb = <TeamBreadcrumb back={backLink} segments={[{ label: t('page.issues'), to: teamPath(spaceId, 'issues') }]} />;
  if (detail.notFound) {
    return (
      <TeamPage title={listCrumb}>
        <p className="p-6 text-sm text-[var(--text-tertiary)]">{t('detail.notFound')}</p>
      </TeamPage>
    );
  }
  if (!issue) {
    return (
      <TeamPage
        title={peek ? t('page.issues') : listCrumb}
        embedded={Boolean(peek)}
        aside={peek ? undefined : <IssueAsideSkeleton />}
        asideCollapseKey={ISSUE_ASIDE_COLLAPSE_KEY}
      >
        {detail.loadFailed ? <LoadFailed onRetry={detail.loadIssue} /> : <IssueBodySkeleton heading={
          viewerId && summary?.viewerId === viewerId && summary.id === issueId && summary.space_id === spaceId ? <>
            <h1 className="min-w-0 break-words text-xl font-semibold">{summary.title}</h1>
            <p className="mt-2 flex items-center gap-1.5 text-sm text-muted-foreground">
              <StatusIcon status={catalog.status(summary.status)} category={summary.status_category} />
              {catalog.status(summary.status)?.name || summary.status_name || summary.status}
            </p>
          </> : undefined
        } />}
      </TeamPage>
    );
  }

  /** 改属性：确认窗 → PATCH。简单字段确认后先显示新值，失败回滚并 toast（照 Multica useUpdateIssue 的乐观更新）；冲突 / 失败也重取对账 */
  const change = async (patch: Record<string, unknown>, handoff?: HandoffChoice) => {
    const keys = Object.keys(patch);
    const optimistic = keys.every((k) => OPTIMISTIC_KEYS.has(k));
    const before = issue;
    const showNew = () =>
      setIssue((cur) => {
        if (!cur || cur.id !== before.id) return cur;
        const next = { ...patch } as Partial<TeamIssue>;
        if (typeof patch.status === 'string') {
          const st = catalog.status(patch.status);
          next.status_category = st?.category ?? cur.status_category;
          next.status_name = st?.name ?? cur.status_name;
        }
        return { ...cur, ...next };
      });
    /** 只退回这次改的字段，不动期间别处合进来的新数据 */
    const rollback = () =>
      setIssue((cur) => {
        if (!cur || cur.id !== before.id) return cur;
        const back = Object.fromEntries(keys.map((k) => [k, before[k as keyof TeamIssue]])) as Partial<TeamIssue>;
        if ('status' in patch) Object.assign(back, { status_category: before.status_category, status_name: before.status_name });
        return { ...cur, ...back };
      });
    try {
      const saved = await write(before, patch, handoff, optimistic ? showNew : undefined);
      if (saved) setIssue((cur) => ({ ...(cur ?? before), ...saved }));
      return saved;
    } catch (e) {
      if (optimistic) rollback();
      const err = decodeTeamError(e);
      toast.error(err.code === 'team_issue_revision_conflict' ? t('detail.conflict') : err.message);
      detail.loadIssue();
      return null;
    }
  };

  /** 属性栏 / 属性条的改动：改成受阻先弹「等谁 / 做什么」（可跳过） */
  const changeProps = (patch: Record<string, unknown>, handoff?: HandoffChoice) => {
    if (promptsUnblock(issue.status, patch.status)) return setBlocking({ patch, handoff });
    return change(patch, handoff);
  };

  const mergeIssue = (next: TeamIssue) => setIssue((cur) => (cur ? { ...cur, ...next } : next));

  const project = catalogProject(catalog, issue.project_id);
  const { docked: chatDocked, dockMaxWidth, tight: narrowHeader } = issueChatLayout(widths.box, widths.page);
  const tight = narrowHeader || Boolean(peek);
  const category = catalog.status(issue.status)?.category ?? issue.status_category;
  const doneKey = catalog.statuses.find((s) => s.category === 'done')?.key;

  const breadcrumb = (
    <TeamBreadcrumb
      leading={peek?.leading}
      back={backLink}
      // 窄了只截项目名，任务编号永远完整
      segments={project ? [{ label: project.title, to: teamPath(spaceId, `projects/${project.id}`), truncate: project.title }] : []}
      leaf={<span className="shrink-0 whitespace-nowrap">{issue.identifier}</span>}
    />
  );

  const pinAction = () => void togglePin().catch((e) => toast.error(decodeTeamError(e).message));
  const sidebarUser = catalog.me?.user_id ?? '';
  const wakeupProps = {
    issueId: issue.id,
    closed: category === 'done' || category === 'closed',
    defaultEmployeeId: issue.assignee_type === 'employee' ? issue.assignee_id ?? undefined : undefined,
  };
  const aside = (
    <IssueSidebarLayout key={sidebarUser} userId={sidebarUser} reveal={params.has('deliverable') ? 'deliverables' : undefined}
      sections={[
        { id: 'properties', label: t('detail.properties'), content: (
          <IssueProperties issue={issue} runFailed={Boolean(latestFailedRun(detail.runs))}
            onChange={changeProps} onEditUnblock={() => setBlocking({ patch: {} })} />
        ) },
        { id: 'quickActions', label: t('sidebar.quickActions'), content: <QuickActionsSection spaceId={spaceId} issueId={issue.id} /> },
        { id: 'wakeups', label: t('sidebar.wakeups'), content: (
          <WakeupsSection {...wakeupProps} />
        ) },
        { id: 'waiting', label: t('blocked.waiting'), content: (
          <BlockersSection issue={issue}
            onAdd={() => setAddingBlocker(true)}
            onRemove={(id) => {
              const remaining = issue.unblock?.issues?.filter((item) => item.issue_id !== id).map((item) => item.issue_id) ?? [];
              void change({ unblock: remaining.length ? { issue_ids: remaining } : null, expected_revision: issue.revision });
            }} />
        ) },
        { id: 'parent', label: t('field.parent'), content: <ParentSection issue={issue} parent={parent} onChange={changeProps} /> },
        { id: 'duplicates', label: t('relations.duplicates'), content: <DuplicatesSection issue={issue} onChange={change} /> },
        { id: 'pullRequests', label: t('sidebar.pullRequests'), content: <PullRequestsSection issueId={issue.id} identifier={issue.identifier} /> },
        { id: 'deliverables', label: t('sidebar.deliverables'), content: (
          <DeliverablesSection key={issue.id} issueId={issue.id} identifier={issue.identifier} requested={params.get('deliverable')}
            onLocate={(commentId) => navigate(`${teamPath(spaceId, `issues/${issue.id}`)}?comment=${encodeURIComponent(commentId)}`)} />
        ) },
        { id: 'execution', label: t('sidebar.execution'), content: (
          <ExecutionLog key={issue.id} issueId={issue.id} issueLabel={`${issue.identifier} · ${issue.title}`} hasChildren={detail.children.groups.some((g) => g.total > 0)}
            runs={detail.runs} onChanged={detail.loadRuns} />
        ) },
        { id: 'details', label: t('detail.details'), content: <DetailsSection issue={issue} locale={i18n.language} /> },
      ]}
    />
  );

  // 快捷跳转里的「子任务」：先展开收起的子任务区，下一帧再滚过去（收起时下面可能不够长，滚不到）
  const childTotal = detail.children.groups.reduce((n, g) => n + g.total, 0);
  const outlineSubIssues = childTotal > 0 ? {
    done: detail.children.groups.reduce((n, g) => n + g.closed, 0),
    total: childTotal,
    onJump: () => {
      expandSubIssues(issue.id);
      requestAnimationFrame(() => {
        const el = scroller?.querySelector<HTMLElement>('[data-outline="sub-issues"]');
        if (el && scroller) scroller.scrollTop += el.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 16;
      });
    },
  } : undefined;

  const page = (
    <TeamPage
      title={breadcrumb}
      aside={peek ? undefined : aside}
      collapsedAsideActions={!peek && (
        <>
          {!tight && <>
            <StatusPicker value={issue.status} projectId={issue.project_id} issue={issue}
              onChange={(status, handoff) => void changeProps({ status }, handoff)} />
            <AssigneeField issue={issue} onChange={changeProps} className="max-w-28" />
          </>}
          <QuickActionsSection spaceId={spaceId} issueId={issue.id} compact />
        </>
      )}
      embedded={Boolean(peek)}
      // 对话开着时属性栏收进「属性」按钮（点了浮出来），任务详情 + 对话两栏
      asideMinPage={chatOpen ? Number.POSITIVE_INFINITY : undefined}
      // 对话停靠在右边时窗口按钮在对话栏头上，任务头部不用让位，工具栏多出 144px
      windowInset={!(chatOpen && chatDocked)}
      asideResizeKey="team.issueAsideWidth"
      asideCollapseKey={ISSUE_ASIDE_COLLAPSE_KEY}
      scrollRef={setScroller}
      overlay={
        <>
          <IssueFindBar find={find} />
          {!peek && <ThreadMinimap issueTitle={issue.title} threads={threads} subIssues={outlineSubIssues} scroller={scroller} />}
          {!peek && !find.open && <JumpToLatest key={issue.id} issueId={issue.id} viewerId={catalog.me?.user_id} scroller={scroller} entries={detail.entries} />}
        </>
      }
      actions={
        <>
          {/* 它开着时 Ctrl/⌘J（team-toggle-chat）点的就是它来关；预览里放不下对话，不出 */}
          {!peek && (
          <TeamTip text={t('detail.askEmployeeHint')}>
            <button
              type="button"
              data-team-ask-employee
              aria-pressed={chatOpen}
              className={cn(
                'flex h-7 items-center gap-1.5 rounded-full px-2.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]',
                chatOpen && 'bg-[var(--surface-hover)] text-foreground',
              )}
              onClick={() => setChatOpen((v) => !v)}
            >
              <MessageCircle size={14} strokeWidth={1.8} />
              {t('detail.askEmployee')}
            </button>
          </TeamTip>
          )}
          <AgentActivityChip issueId={issue.id} runs={detail.runs} />
          <WakeupHeaderChip
            issueId={issue.id}
            onOpen={() => document.getElementById(WAKEUPS_SECTION_ID)?.scrollIntoView({ block: 'nearest' })}
          />
          {!tight && (
              <TeamTip text={pinned ? t('detail.unpin') : t('detail.pin')}>
                <button
                  type="button"
                  aria-label={pinned ? t('detail.unpin') : t('detail.pin')}
                  className="rounded-md p-1.5 hover:bg-[var(--surface-hover)] disabled:opacity-50"
                  disabled={!pinsLoaded}
                  onClick={pinAction}
                >
                  {pinned ? <PinOff className="h-4 w-4" /> : <Pin className="h-4 w-4" />}
                </button>
              </TeamTip>
          )}
          {/* 在新窗口打开（对应 Multica 标签页右键的「Open as new window」）；预览里不出，弹出窗本身里再开没有意义 */}
          {!peek && !isTeamIssueWindow() && (
            <TeamTip text={t('detail.openInWindow')}>
              <button
                type="button"
                aria-label={t('detail.openInWindow')}
                className="rounded-md p-1.5 hover:bg-[var(--surface-hover)]"
                onClick={() => void window.electronAPI.team.openIssueWindow(issue.space_id, issue.id).catch((e) => toast.error(decodeTeamError(e).message))}
              >
                <AppWindow className="h-4 w-4" />
              </button>
            </TeamTip>
          )}
          {/* 和列表行右键同一份菜单（照 Multica）；窄了置顶 / 删除只在这里面 */}
          <IssueActionsMenu
            issue={issue}
            onDeleted={peek?.onDeleted ?? onDeleted ?? (() => navigate(teamPath(spaceId, 'issues'), { state: SKIP_ROUTE_MEMORY }))}
            trigger={
              <TeamTip text={t('detail.more')}>
                <button
                  type="button"
                  aria-label={t('detail.more')}
                  className="rounded-md p-1.5 hover:bg-[var(--surface-hover)]"
                >
                  <MoreHorizontal className="h-4 w-4" />
                </button>
              </TeamTip>
            }
          />
          {/* 收件箱里打开时（给了 onDone）归档 / 恢复由收件箱管 */}
          {!onDone && <IssueInboxRestoreButton spaceId={spaceId} issueId={issue.id} />}
          {readsInbox && !peek && <IssueInboxSnoozeButton spaceId={spaceId} issueId={issue.id} />}
          {onDone && (
            <>
              {category !== 'done' && category !== 'closed' && doneKey && (
                <TeamTip text={t('detail.markDone')}>
                  <button
                    type="button"
                    aria-label={t('detail.markDone')}
                    className="rounded-md p-1.5 hover:bg-[var(--surface-hover)]"
                    // 改失败 / 在确认窗里取消时（change 返回 null）不归档
                    onClick={() => void change({ status: doneKey }).then((saved) => saved && onDone())}
                  >
                    <Check className="h-4 w-4" />
                  </button>
                </TeamTip>
              )}
              <TeamTip text={t('detail.archiveNotification')} keys={archiveKey}>
                <button
                  type="button"
                  aria-label={t('detail.archiveNotification')}
                  className="rounded-md p-1.5 hover:bg-[var(--surface-hover)]"
                  onClick={onDone}
                >
                  <Archive className="h-4 w-4" />
                </button>
              </TeamTip>
            </>
          )}
          {extraActions}
          {peek?.trailing}
        </>
      }
    >
      <FindQueryProvider find={find}>
        <div ref={setFindRoot} className="min-h-full">
          <IssueDetailContent>
            <div data-outline="overview">
              <IssueTitleField issue={issue} onMerge={mergeIssue} />
            </div>
            {peek ? (
              <PropertyStrip issue={issue} runs={detail.runs} onChange={changeProps} onRunsChanged={detail.loadRuns} full />
            ) : (
              <WhenAsideHidden>
                <PropertyStrip issue={issue} runs={detail.runs} onChange={changeProps} onRunsChanged={detail.loadRuns} />
              </WhenAsideHidden>
            )}
            {issue.source_context && <SourceContextBadge context={issue.source_context} parent={parent} />}
            {parent && !issue.source_context && <ParentLine parent={parent} />}
            <ArchivedLine issue={issue} onUnarchive={() => changeProps({ archived: false })} />
            <BlockedOnLine issue={issue} taskDependencies={false} />
            <FailedRunBanner runs={detail.runs} onChanged={detail.loadRuns} />
            <PreviewSequenceProvider items={attachmentSequence}>
            <IssueDescription issue={issue} onIssue={mergeIssue} onReload={detail.loadIssue} onError={(m) => m && toast.error(m)} />
            <SubIssues issue={issue} data={detail.children} onChanged={detail.loadChildren} />
            <IssueDiscussion timeline actions={<SubscribeButton issueId={issue.id} />}>
              {detail.olderError ? <LoadFailed onRetry={detail.loadOlder} /> : detail.hasOlder && (
                <Button type="button" size="sm" variant="secondary" className="mb-2"
                  disabled={detail.loadingOlder} onClick={detail.loadOlder}>
                  {t(detail.loadingOlder ? 'detail.loadingOlder' : 'detail.loadOlder')}
                </Button>
              )}
              {detail.threadError && <LoadFailed className="p-3" message={t('comment.loadThreadFailed')} onRetry={detail.loadThread} />}
              <CommentFocusContext.Provider value={commentFocus}>
                {detail.timelineError && <LoadFailed onRetry={detail.loadTimeline} />}
                {detail.timelineLoaded && (!detail.timelineError || detail.entries.length > 0) && (
                  <Timeline
                    issue={issue}
                    entries={detail.entries}
                    runs={detail.runs}
                    runsLoaded={detail.runsLoaded}
                    unreadRunId={pinnedRun === landingRun ? landingRun : null}
                    supplements={detail.supplements}
                    onChanged={detail.loadTimeline}
                    onComment={detail.addComment}
                    onUpdate={detail.setEntries}
                    scroller={scroller}
                  />
                )}
                {!detail.timelineLoaded && <TimelineSkeleton />}
              </CommentFocusContext.Provider>
            </IssueDiscussion>
            </PreviewSequenceProvider>
            <CreateIssueDialog
              spaceId={spaceId}
              open={subIssueFrom !== null}
              onOpenChange={(open) => !open && setSubIssueFrom(null)}
              copyFromParent={issue}
              anchorCommentId={subIssueFrom ?? undefined}
              // 照 Multica：父任务、项目、负责人取自来源任务
              defaults={{
                parent_id: issue.id,
                project_id: issue.project_id,
                assignee_type: issue.assignee_type,
                assignee_id: issue.assignee_id,
              }}
              onCreated={createdToast}
            />
                        {/* 评论框吸在中栏底部（照 Multica，设置「个人 · 评论」可关），长时间线里不用先滚到底再写；垫底色（开壁纸时只留一层顶部渐隐的背后模糊，不带底色，见 globals.css .team-comment-dock），下面滚过的评论不会从框底下露出来 */}
            <div
              data-comment-dock
              className={cn('pb-4 pt-3', !peek && 'max-[1099px]:pr-[var(--chat-launcher-clearance,0px)]', composerPrefs.sticky && 'team-comment-dock sticky bottom-0 z-10')}
              data-sticky={composerPrefs.sticky || undefined}
              data-find-ignore
            >
              <CommentComposer
                issue={issue}
                runs={detail.runs}
                onSent={(c) => {
                  detail.addComment(c);
                  revealThread(c.thread_root_id || c.id);
                }}
              />
            </div>
          </IssueDetailContent>
        </div>
      </FindQueryProvider>
      {addingBlocker && <AddBlockerDialog issue={issue} onClose={() => setAddingBlocker(false)} onAdd={(id) => {
        const ids = [...(issue.unblock?.issues ?? []).map((item) => item.issue_id), id];
        void change({ status: 'blocked', unblock: { issue_ids: ids }, expected_revision: issue.revision });
      }} />}
      <UnblockDialog
        issue={issue}
        open={blocking !== null}
        onOpenChange={(open) => !open && setBlocking(null)}
        onConfirm={(unblock) => {
          const { patch, handoff } = blocking ?? { patch: {} };
          // 只改等谁：跳过 / 清空都发 unblock: null；改成受阻时跳过就只改状态
          const next = unblock || !('status' in patch) ? { ...patch, unblock, expected_revision: issue.revision } : patch;
          void change(next, handoff);
        }}
      />
    </TeamPage>
  );
  // 一直包一层，开关「私聊」时任务页不重挂（滚动位置、正在编辑的描述都留着）；第一个子元素必须是任务页（量宽度用）
  return (
    <div ref={widths.ref} className="relative flex h-full min-w-0 flex-1">
      {page}
      {chatOpen && (
        <IssueChatDock
          issue={issue}
          drawer={!chatDocked}
          maxWidth={dockMaxWidth}
          onClose={() => setChatOpen(false)}
        />
      )}
    </div>
  );
}

/**
 * 嵌在别处（收件箱）时：`extraActions` 追加到头部右侧；`onDone` 给了头部出「标记为已完成」/「归档」；`back` 在面包屑最前放一个返回（窄窗口回到通知列表）；
 * `highlightCommentId` 是这条通知的评论，打开后滚过去高亮。
 */
export function IssueDetailPage({
  extraActions,
  summary,
  onDone,
  onDeleted,
  back,
  highlightCommentId,
  highlightRunId,
  landingAttempt,
  readsInbox,
}: {
  extraActions?: ReactNode;
  summary?: IssueOpeningSummary;
  onDone?: () => void;
  onDeleted?: () => void;
  back?: BackLink;
  highlightCommentId?: string;
  highlightRunId?: string;
  landingAttempt?: number;
  readsInbox?: boolean;
} = {}) {
  const { issueId = '' } = useParams<{ issueId: string }>();
  const route = useLocation().state as { issueSummary?: IssueOpeningSummary } | null;
  return (
    <IssueDetailBody key={issueId} issueId={issueId} summary={summary ?? route?.issueSummary} extraActions={extraActions} onDone={onDone} onDeleted={onDeleted}
      back={back} highlightCommentId={highlightCommentId} highlightRunId={highlightRunId} landingAttempt={landingAttempt}
      readsInbox={readsInbox} />
  );
}
