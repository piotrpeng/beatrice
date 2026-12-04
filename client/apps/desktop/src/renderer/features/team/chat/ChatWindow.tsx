import { formatSessionDuration } from '@/lib/sessionDurationFormat';
/**
 * 对话窗（照 Multica chat-window）：头部两行（第一行标题，点一下原地改名；第二行「数字员工 · 简介」）+「···」→ 消息列表（虚拟滚动，只画看得见的前后一屏；
 * 消息、在跑 / 排队、待恢复输入都是 react-query 缓存（query/chatDetail.ts），实时事件由 query/chatSync.ts 写进去；
 * 切到 / 打开一个对话先铺骨架，历史回来才画内容；滚到顶自动补更早的消息；回复上方「已工作 Ns ›」就地展开步骤、
 * 回复悬停时显示操作栏；运行中是工作组实时预览 + 阶段（「查看详情」跑完后在「已工作」里），用户没往上翻就一直贴底）→ 排在后面的消息
 * → 输入框（ChatComposer：富文本编辑器，@ 提及、/ 选技能，粘贴 / 拖入 /「+」的文件都进输入框上方的待发条，另有项目上下文、发送 / 停止；不能发送的原因写在占位里）。
 * 发送时输入框立刻清空、先放上自己的气泡（气泡按 Markdown 渲染：提及 / 技能是 chip；图片成一组、文件成一组，在气泡上方靠右，照 Solo 的用户消息）。
 * 输入框的文字和附件按对话各存一份草稿（comments/drafts.ts，本机 localStorage），切走再回来还在，发出后清掉；服务端退回的文字另外拼在草稿前面。
 * 排在后面的消息每行有「引导」：服务端把它提到队首，再取消当前这一轮，下一个领取的就是它（两个引擎同一条路，不往运行中的一轮里注入）。
 * 还没发过消息时照 Solo 新会话：头像和说明、居中的输入框、下面一列开场建议，点了只填进输入框；能改这个员工的人
 * 在建议下面多一个「自定义开场建议」，点了到员工「设置」页签的开场建议（照 Multica chat-empty-state）。
 * 取消一轮还没产出内容的运行（点停止、别处取消、排队时被取消），那条消息回到输入框（Multica draft restore）：服务端留着待恢复记录，
 * 打开对话、收到 chat:done、点停止时取回，放进输入框后再删掉记录，所以切走或断线期间被取消的也不会丢。
 * 输入框左下的员工按钮能换员工（已有对话里换 = 开这个员工的新对话）；带着任务私聊时第一条消息开头带上任务引用，气泡里画成任务 chip。
 * 失败的一轮是和任务页同一张失败卡片（RunFailureNotice）：原因人话 + 处理建议，报错原文收在「错误详情」里；最后一条失败时带「重试」，
 * 额度 / 模型这类重试没用的错误主按钮换成「换模型分组」（能改这个员工时）或「复制给管理员」。
 * 每轮正常回复之后，空输入框里用灰字显示服务端预测的下一句话（照 Solo 的输入框推荐，开关共用）：按 Tab 或点右侧「Tab」填进输入框，不自动发送。
 * 对话页和任务页「私聊」分栏都用它。分栏（dock）里头部只有「新对话」、标题（调用方可换成历史对话下拉）和右侧的「在对话页打开 / 关闭」，
 * 员工只在输入框的员工按钮里出现（不带引擎名）。
 */
import { codexRateLimitNotice } from '@/lib/codexRateLimitNotice';
import { parseTeamProcessMediaUrl, teamProcessMediaUrl } from '@cindy/maker-shared/tool-process-media';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, Bot, MoreHorizontal, Pencil, Settings2, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { DEFAULT_CONTENT_MAX_WIDTH, MessageStream, type ConversationStreamContract, type InlinePlanVisibility } from '@/components/chat/MessageStream';
import { PinnedPlanPanel } from '@/components/new-chat/PinnedPlanPanel';
import { applyConversationRunMetadata, chatMetadataIndex, messagesByIdMap, useConversationRunMetadata, conversationMessages, conversationTurnChangeSets, useTeamConversation } from './useTeamConversation';
import { ChatWakeupsPanel } from './ChatWakeupsPanel';
import { TeamConversationInteractions } from './TeamConversationInteractions';
import { useTeamConversationActions } from './TeamConversationActions';
import { conversationCommand } from './conversationCommands';
import { ShareSelectionBar } from '@/components/chat/ShareSelectionBar';
import { useShareSelectionActive, shareSelectionStore } from '@/components/chat/shareSelectionStore';
import { TopRightChipStackProvider } from '@/components/chat/TopRightChipStack';
import { TeamConversationMedia } from './TeamConversationMedia';
import { ReviewTabBody } from '@/features/right-sidebar/plugins/review/ReviewTabBody';
import type { ReviewState } from '@/features/right-sidebar/plugins/review';

import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { usePromptRecommendationPreference } from '@/hooks/usePromptRecommendationPreference';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { TeamTip } from '../components/TeamTip';
import { decodeTeamError } from '../api';
import { useTeamEvents } from '../events';
import { commentDrafts, draftKeys, useCommentDraft } from '../comments/drafts';
import { composeAnnotatedReply, type ReplyAnnotation } from '../comments/annotations';
import { AttachmentImageSizes } from '../comments/attachmentImage';
import { ReplyAnnotations } from '../comments/ReplyAnnotations';
import { useCommentAnnotations } from '../comments/useCommentAnnotations';
import { MentionChip } from '../comments/MentionChip';
import { LoadFailed, Skeleton } from '../components/LoadStates';
import type { TeamEmployee } from '../employees/types';
import { AttachmentCards, PreviewSequenceProvider, type UploadedBlob } from '../issues/attachments';
import { collectTeamPreviewSequence, hasBodyPreviewImages, remarkTeamHtmlImages, unreferencedAttachments } from '../issues/markdownMedia';
import { linkTeamRefs, useIssueRefRevision } from '../issues/issueRefs';
import { attachmentLinks, chipMentions, renderMentionLink, renderAttachmentImage, TeamMarkdown } from '../issues/mentions';
import { isThumbnailable } from '../issues/previewKind';
import { RunTranscriptDialog } from '../issues/detail/ExecutionLog';
import { RunFailureNotice, useFailure } from '../issues/detail/RunFailureNotice';
import type { TeamRun } from '../issues/types';
import { EmployeeHoverCard } from '../members/MemberBits';
import { teamPath } from '../nav';
import { teamQueryClient } from '../query/client';
import { chatKeys, chatListOptions, chatUnreadOptions } from '../query/queries';
import { useTeamWindowForeground } from '../useTeamWindowForeground';
import { chatDetailKeys, chatMessagesOptions, chatPendingOptions, chatRestoresOptions, type ChatMessagesData } from '../query/chatDetail';
import { appendMessage } from '../query/chatSync';
import { ChatComposer, type ChatComposerHandle, type ComposerInsert } from './ChatComposer';
import { ChatActionsMenu, RenameInput } from './ChatMenu';
import { ActorFace, useActorFace } from '../avatar/ActorAvatar';
import { LiveStatus, ReplyMarkdown, ReplySteps } from './ChatRunSteps';
import { StarterList, useShownStarters } from './StarterList';
import {
  chatApi,
  formatTeamReplyTime,
  splitIssueRef,
  toPreview,
  messageLinkMarkdown,
  withIssueRef,
  type ChatMessage,
  type ChatPending,
  type ChatProject,
  type IssueRef,
  type TeamChat,
} from './model';
import { usableEmployees } from './useChatData';

const NO_MESSAGES: ChatMessage[] = [];
const CHAT_REMARK_PLUGINS = [remarkTeamHtmlImages];

/** 滚动列表里的一行：消息、刚发出的乐观气泡、正在跑的一轮的实时步骤 */
type Row = { kind: 'msg'; m: ChatMessage } | { kind: 'optimistic'; m: ChatMessage } | { kind: 'live'; runId: string };

/**
 * 行的 key：回复和它的实时步骤共用 `run:<runId>`——跑完时实时那一行换成落库的回复，同一个 key 留在原位，不重挂、不跳；
 * 用户消息也带 run_id，所以只有回复按 run 算
 */
export const chatRowKey = (_index: number, row: Row) =>
  row.kind === 'live' ? `run:${row.runId}` : row.kind === 'optimistic' ? 'optimistic' : row.m.role === 'assistant' && row.m.run_id ? `run:${row.m.run_id}` : `msg:${row.m.id}`;

/** 刚发出的那条先写进缓存（新对话还没有缓存时用它起一份），随后的重取会校正 */
function appendLocal(chatId: string, message: ChatMessage) {
  teamQueryClient.setQueryData<ChatMessagesData>(chatDetailKeys.messages(chatId), (prev) =>
    appendMessage(prev ?? { messages: [], cursor: null }, message),
  );
}

/** 输入框每侧比消息流宽 10px，与 Solo 的 useProportionalWidth（INPUT_OUTSET=20）一致 */
const COMPOSER_OUTSET = 10;
/** 输入框宽 = 消息流宽 + 两侧 outset；消息流宽 = min(880, 容器宽)，所以这里写成 min(...) + calc(100% + ...) */
const COMPOSER_WIDTH = `min(${DEFAULT_CONTENT_MAX_WIDTH + 2 * COMPOSER_OUTSET}px, calc(100% + ${2 * COMPOSER_OUTSET}px))`;

/** 输入框：草稿订阅在这一层，打字只重渲染它自己，不牵动上面的整串消息 */
function DraftChatComposer({
  draftKey,
  revealAnnotationSource,
  ...props
}: Omit<ComponentProps<typeof ChatComposer>, 'value' | 'attachments'> & {
  draftKey: string;
  revealAnnotationSource: (annotation: ReplyAnnotation) => void;
}) {
  const draft = useCommentDraft(draftKey);
  return <ChatComposer {...props} value={draft.content} attachments={draft.attachments}
    hasAnnotations={draft.annotations.length > 0}
    annotationHeader={<ReplyAnnotations draftKey={draftKey} annotations={draft.annotations}
      disabled={props.sending || props.disabled} revealSource={revealAnnotationSource} />}
  />;
}

/** 切到 / 打开一个对话、历史还没回来时的占位（照 Multica ChatMessageSkeleton：左边三行、右边一个气泡、再三行） */
export function ChatMessageSkeleton() {
  const { t } = useTranslation('team');
  return (
    <div role="status" aria-label={t('state.loading')} data-chat-skeleton className="flex flex-col gap-5">
      <div className="flex flex-col gap-2">
        <Skeleton className="h-3.5 w-3/4" />
        <Skeleton className="h-3.5 w-full" />
        <Skeleton className="h-3.5 w-1/2" />
      </div>
      <div className="flex justify-end">
        <Skeleton className="h-10 w-2/5 rounded-xl" />
      </div>
      <div className="flex flex-col gap-2">
        <Skeleton className="h-3.5 w-2/3" />
        <Skeleton className="h-3.5 w-5/6" />
        <Skeleton className="h-3.5 w-1/3" />
      </div>
    </div>
  );
}

/** 已放进输入框的待恢复记录（放之前先记，事件和停止同时取到也只放一次；窗口重挂也不重放） */
const appliedRestores = new Set<string>();

/** 只有测试用：模块级记忆跨用例会串（同一个 restore id 第二次就放不进去）。 */
export const __resetAppliedRestoresForTest = () => appliedRestores.clear();

function moveDraft(from: string, to: string) {
  const left = commentDrafts.get(from);
  if (!left.content && !left.attachments.length) return;
  commentDrafts.setContent(to, left.content);
  commentDrafts.setAttachments(to, left.attachments);
  commentDrafts.clear(from);
}

export function ChatWindow({
  spaceId,
  chat,
  employee,
  employees,
  onPickEmployee,
  issueRef,
  projects,
  onCreate,
  onSent,
  onDeleted,
  onArchived,
  onOpenEmployee,
  onBack,
  dock = false,
  newDraftId,
  windowChrome = true,
  headerStart,
  headerTitle,
  headerActions,
  focusMessageClientId,
}: {
  spaceId: string;
  chat: TeamChat | null;
  employee: TeamEmployee | undefined;
  employees: TeamEmployee[];
  /** 输入框的员工按钮换了员工（换成当前员工不调）：新对话里就地换，已有对话里由调用方开一段这个员工的新对话 */
  onPickEmployee: (employeeId: string) => void;
  /** 带着任务私聊：第一条消息开头带上这个任务的引用 */
  issueRef?: IssueRef;
  projects: ChatProject[];
  /** 还没有对话时（新建）第一条消息发送前建对话 */
  onCreate: (projectId: string | null) => Promise<TeamChat>;
  onSent: (chat: TeamChat) => void;
  onDeleted: (chatId: string) => void;
  /** 头部菜单归档了这个对话（归档后调用）；分栏里没有列表可切，不给 */
  onArchived?: (chat: TeamChat) => void;
  onOpenEmployee: (employeeId: string) => void;
  /** 窄窗口里对话列表收起时，头部的「返回对话列表」 */
  onBack?: () => void;
  /** 任务页「私聊」分栏：头部只放标题和 headerStart / headerActions，员工 pill 不带引擎名 */
  dock?: boolean;
  /** 分栏里新对话的草稿存哪份；缺省是任务页分栏的 `new:dock`。右下角浮动对话传自己的，不和任务页分栏串草稿 */
  newDraftId?: string;
  /** 头部贴着窗口右上角（要给窗口按钮让位、能拖动窗口）。浮在页面中间的面板传 false */
  windowChrome?: boolean;
  /** 分栏头部标题左边的按钮（新对话） */
  headerStart?: ReactNode;
  /** 分栏头部替换标题的内容（浮动 / 停靠面板的历史对话下拉） */
  headerTitle?: ReactNode;
  /** 头部最右侧的附加按钮（分栏的在对话页打开 / 关闭） */
  headerActions?: ReactNode;
  focusMessageClientId?: string;
}) {
  const { t } = useTranslation('teamChat');
  const navigate = useNavigate();
  const chatId = chat?.id ?? null;
  const foreground = useTeamWindowForeground();
  const messagesQuery = useQuery(chatMessagesOptions(chatId ?? ''), teamQueryClient);
  const pendingQuery = useQuery(chatPendingOptions(chatId ?? ''), teamQueryClient);
  const restoresQuery = useQuery(chatRestoresOptions(chatId ?? ''), teamQueryClient);
  const messages = messagesQuery.data?.messages ?? NO_MESSAGES;
  const cursor = messagesQuery.data?.cursor ?? null;
  const pending: ChatPending | null = (chatId ? pendingQuery.data : null) ?? null;
  // 输入框草稿按对话存（新对话一份、任务页分栏的新对话一份）；对话 id 在第一条消息发出时才有，所以写入始终跟着当前的 key
  const draftKey = draftKeys.chat(spaceId, chatId ?? (dock ? (newDraftId ?? 'new:dock') : 'new'));
  const chatComposer = useRef<ChatComposerHandle>(null);
  const draftKeyRef = useRef(draftKey);
  draftKeyRef.current = draftKey;
  const setInput = useCallback((v: string | ((prev: string) => string)) => {
    const key = draftKeyRef.current;
    commentDrafts.setContent(key, typeof v === 'function' ? v(commentDrafts.get(key).content) : v);
  }, []);
  const setAttachments = useCallback((v: UploadedBlob[] | ((prev: UploadedBlob[]) => UploadedBlob[])) => {
    const key = draftKeyRef.current;
    commentDrafts.setAttachments(key, typeof v === 'function' ? v(commentDrafts.get(key).attachments) : v);
  }, []);
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const [focusRequest, setFocusRequest] = useState(0);
  const [insertRequest, setInsertRequest] = useState<ComposerInsert | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** 第一条消息前建好、但这条没发出去的对话：重试复用它，不再建一个（对话窗换 key 就是新实例，自然清空） */
  const createdChat = useRef<TeamChat | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true; // StrictMode 会先卸载再挂一次，挂载时要重新置回
    return () => { mounted.current = false; };
  }, []);
  const [draftProject, setDraftProject] = useState<string | null>(null);
  const [transcript, setTranscript] = useState<TeamRun | null>(null);
  const [renaming, setRenaming] = useState(false);
  /** 刚发出、服务端还没回的那条（乐观气泡） */
  const [optimistic, setOptimistic] = useState<string | null>(null);
  const [ref, setRef] = useState<IssueRef | null>(issueRef ?? null);
  const headRun = pending?.run_id ?? null;
  const [loadingOlder, setLoadingOlder] = useState(false);
  const olderBusy = useRef<string | null>(null);
  const historyScope = useRef(chatId);
  historyScope.current = chatId;
  const [olderError, setOlderError] = useState<string | null>(null);
  useEffect(() => { setOlderError(null); setLoadingOlder(false); }, [chatId]);

  /** 重取最新一页消息 / 这个对话在跑的和排队的；返回的 promise 在重取完成后落地 */
  const loadMessages = useCallback(
    () => (chatId ? teamQueryClient.invalidateQueries({ queryKey: chatDetailKeys.messages(chatId) }) : Promise.resolve()),
    [chatId],
  );
  const loadPending = useCallback(() => {
    if (chatId) void teamQueryClient.invalidateQueries({ queryKey: chatDetailKeys.pending(chatId) });
  }, [chatId]);
  const reload = useCallback(() => {
    void loadMessages();
    loadPending();
  }, [loadMessages, loadPending]);
  const loadRestores = useCallback(() => {
    if (chatId) void teamQueryClient.invalidateQueries({ queryKey: chatDetailKeys.restores(chatId) });
  }, [chatId]);

  // 取消息失败：派生显示（操作失败的 error 优先），重取成功后自己消失
  const loadError = messagesQuery.error ? decodeTeamError(messagesQuery.error).message : null;

  const restores = restoresQuery.data;
  /** 把退回的输入放回输入框；附件也一起回来（照 Multica draft restore 的 attachments） */
  const restore = useCallback((items: { content: string; attachments?: UploadedBlob[] }[], key = draftKeyRef.current) => {
    const text = items.map((item) => item.content).filter(Boolean).join('\n\n');
    const draft = commentDrafts.get(key);
    if (text) commentDrafts.setContent(key, draft.content.trim() ? `${text}\n\n${draft.content}` : text);
    const files = items.flatMap((item) => item.attachments ?? []);
    if (files.length) commentDrafts.setAttachments(key, [...files, ...draft.attachments]);
    if ((text || files.length) && mounted.current && key === draftKeyRef.current) setFocusRequest((n) => n + 1);
  }, []);
  useEffect(() => {
    if (!chatId || !restores) return;
    for (const r of restores) {
      if (appliedRestores.has(r.id)) continue;
      appliedRestores.add(r.id);
      restore([r]);
      void (async () => {
        try {
          await chatApi.consumeDraftRestore(chatId, r.id);
          // 服务端记录已删：缓存里也摘掉，切走再回来（缓存还在）不会再放一遍
          teamQueryClient.setQueryData<typeof restores>(chatDetailKeys.restores(chatId), (prev) => prev?.filter((x) => x.id !== r.id));
        } catch {
          /* 删不掉就下次打开再取到，appliedRestores 挡着不重复放 */
        }
      })();
    }
  }, [chatId, restores, restore]);

  useEffect(() => {
    if (!chatId || !foreground) return;
    // 看到了就清掉列表里的未读点（照 Solo 查看即清 attention），不等 read 回执和实时刷新；主列表、浮动窗口看的都走这里
    if (chat?.has_unread) {
      teamQueryClient.setQueryData<TeamChat[]>(chatListOptions(spaceId).queryKey, (prev) =>
        prev?.map((x) => (x.id === chatId ? { ...x, has_unread: false, unread_count: 0 } : x)),
      );
    }
    // 每次打开、或有新回复到达（has_unread 变化）都发已读，服务端幂等。不拿 has_unread 当门：上面本地清成 false 之后，
    // 门一关服务端就永远收不到已读。结束后只刷新徽标；不整表重拉列表，否则服务端仍是未读的状态会再触发这个 effect，失败时循环。
    void chatApi
      .read(chatId)
      .catch(() => {})
      .finally(() => {
        void teamQueryClient.invalidateQueries({ queryKey: chatUnreadOptions(spaceId).queryKey });
        void teamQueryClient.invalidateQueries({ queryKey: chatKeys.unreadSummary() });
      });
  }, [chatId, chat?.has_unread, foreground, spaceId]);


  // 翻附件的顺序：对话里每条消息的附件，按消息先后
  const attachmentSequence = useMemo(() => collectTeamPreviewSequence(messages), [messages]);
  const chatAttachments = useMemo(() => messages.flatMap((message) => message.attachments), [messages]);
  const showSkeleton = Boolean(chatId) && messagesQuery.isPending && !optimistic;
  const empty = !showSkeleton && messages.length === 0 && !headRun && !optimistic;
  /** 任务引用只跟着第一条消息走 */
  const firstRef = empty ? ref : null;

  const native = useTeamConversation(chatId);
  /** 滚到顶自动补更早的一页（照 Multica startReached）；同一时刻只补一页 */
  const loadOlder = useCallback(async () => {
    if (!chatId || !cursor || olderBusy.current === chatId) return false;
    olderBusy.current = chatId;
    setLoadingOlder(true);
    setOlderError(null);
    try {
      const page = await chatApi.messages(chatId, cursor);
      if (historyScope.current !== chatId) return false;
      if (page.has_more && (!page.next_cursor || page.next_cursor === cursor)) throw new Error('History pagination did not advance');
      teamQueryClient.setQueryData<ChatMessagesData>(chatDetailKeys.messages(chatId), (prev) =>
        prev && prev.cursor === cursor ? { messages: [...page.messages.filter((message) => !prev.messages.some((entry) => entry.id === message.id)), ...prev.messages], cursor: page.has_more ? page.next_cursor : null } : prev,
      );
      return page.messages.length > 0;
    } catch (e) {
      if (historyScope.current === chatId) {
        const message = decodeTeamError(e).message;
        setOlderError(message);
        toast.error(message);
      }
      return false;
    } finally {
      if (olderBusy.current === chatId) olderBusy.current = null;
      if (historyScope.current === chatId) setLoadingOlder(false);
    }
  }, [chatId, cursor]);

  const blocked = chat
    ? chat.status === 'archived'
      ? 'archived'
      : chat.employee_archived
        ? 'employeeArchived'
        : !chat.can_invoke
          ? 'noAccess'
          : null
    : !employee
      ? 'noEmployee'
      : employee.archived_at
        ? 'employeeArchived'
        : employee.can_invoke === false
          ? 'noAccess'
          : null;

  const send = async () => {
    const draft = commentDrafts.get(draftKeyRef.current);
    const content = draft.content.trim();
    const annotated = composeAnnotatedReply(content, draft.annotations);
    const files = draft.attachments;
    // 正文或附件有一个就能发（照 Solo ChatInput 的 hasComposerPayload）；长粘贴折成
    // pasted-text.txt 后正文是空的，这时发的是纯附件消息。
    if ((!annotated && files.length === 0) || sendingRef.current || blocked) return;
    // 只发附件时也带上任务引用：员工看的是第一条消息开头的引用，丢了就不知道是哪个任务
    const body = firstRef ? withIssueRef(firstRef, annotated) : annotated;
    const sentFrom = draftKeyRef.current;
    const draftGeneration = commentDrafts.generation(sentFrom);
    const attachmentIds = files.map((file) => file.id);
    const draftSignature = JSON.stringify([annotated, [...new Set(attachmentIds)].sort(), ref?.id]);
    const prior = draft.chatSubmission;
    const matchingSubmission = prior?.draftSignature === draftSignature ? prior : undefined;
    sendingRef.current = true;
    setSending(true);
    setInput('');
    setAttachments([]);
    setError(null);
    // 活跃轮次等服务端确认是否能接收补充消息后再显示。
    if (!headRun) setOptimistic(body);
    try {
      if (createdChat.current && createdChat.current.employee_id !== employee?.id) createdChat.current = null;
      let target = chat ?? createdChat.current;
      if (!target && matchingSubmission && matchingSubmission.employeeId === employee?.id) {
        try {
          target = await chatApi.get(matchingSubmission.chatId);
        } catch (e) {
          if (decodeTeamError(e).status !== 404) throw e;
          commentDrafts.clearChatSubmission(sentFrom, matchingSubmission.requestId);
        }
      }
      target ??= (createdChat.current = await onCreate(draftProject));
      if (commentDrafts.generation(sentFrom) !== draftGeneration) return;
      // 请求已经到服务端时，新消息事件可能先回来、让 firstRef 消失。重试仍发最初的正文和提交键。
      const retry = matchingSubmission?.chatId === target.id ? matchingSubmission : undefined;
      const attempt = retry ?? { chatId: target.id, employeeId: target.employee_id, draftSignature, body, requestId: crypto.randomUUID() };
      commentDrafts.setChatSubmission(sentFrom, attempt);
      const res = await chatApi.send(target.id, attempt.body, attachmentIds, attempt.requestId);
      if (commentDrafts.generation(sentFrom) !== draftGeneration) return;
      commentDrafts.clearChatSubmission(sentFrom, attempt.requestId);
      for (const annotation of draft.annotations) commentDrafts.removeAnnotation(sentFrom, annotation.id);
      // 重试回执是首发时的快照。消息可能已撤销，重试后从历史读取当前状态。
      if (!retry && !res.queued && res.message) appendLocal(target.id, res.message);
      void teamQueryClient.invalidateQueries({ queryKey: chatDetailKeys.messages(target.id) });
      if (chat) loadPending();
      createdChat.current = null;
      // 发出去以后已经切到别的对话（这个窗口卸载了）：不再把面板拉回这段对话
      if (!mounted.current) return;
      // 新对话的第一条：等它返回的这段时间里接着打的字还记在「新对话」草稿下，搬到这段对话名下，换 key 后不丢
      if (!chat) moveDraft(sentFrom, draftKeys.chat(spaceId, target.id));
      onSent(target);
    } catch (e) {
      if (commentDrafts.generation(sentFrom) === draftGeneration) {
        if (mounted.current && draftKeyRef.current === sentFrom) setError(decodeTeamError(e).message);
        restore([{ content, attachments: files }], sentFrom);
      }
    } finally {
      sendingRef.current = false;
      setOptimistic(null);
      setSending(false);
    }
  };
  const stop = async () => {
    if (!headRun) return;
    try {
      await chatApi.stop(headRun);
      await loadMessages();
      loadPending();
      loadRestores();
    } catch (e) {
      setError(decodeTeamError(e).message);
    }
  };

  const unqueue = async (runId: string | undefined, edit: boolean) => {
    if (!chatId) return;
    try {
      const { cancelled } = await chatApi.cancelQueued(chatId, runId);
      if (edit) restore(cancelled);
      reload();
    } catch (e) {
      setError(decodeTeamError(e).message);
    }
  };

  /** 「引导」：服务端把这条排队消息提到队首并告诉我当前该停哪一轮，停掉它，下一个领取的就是这条 */
  const steer = async (runId: string) => {
    if (!chatId) return;
    try {
      const { active_run_id } = await chatApi.prioritizeQueued(chatId, runId);
      await chatApi.stop(active_run_id).catch(() => {}); // 那一轮刚好自己结束了也没关系，这条照样是下一个
      await loadMessages();
      loadPending();
      loadRestores();
    } catch {
      toast.error(t('queue.steerFailed'));
      reload();
    }
  };

  const retry = useCallback(
    async (runId: string, fresh: boolean) => {
      setError(null);
        try {
        await chatApi.retry(runId, fresh);
        loadPending();
      } catch (e) {
        setError(decodeTeamError(e).message);
      }
    },
    [loadPending],
  );

  /** 忽略失败回复：列表红点据返回的对话熄灭，失败卡片随重取的消息消失 */
  const dismissFailure = useCallback(
    async (messageId: string) => {
      if (!chatId) return;
      setError(null);
      try {
        const updated = await chatApi.dismissFailure(chatId, messageId);
        teamQueryClient.setQueryData<TeamChat[]>(chatListOptions(spaceId).queryKey, (prev) =>
          prev?.map((x) => (x.id === chatId ? updated : x)),
        );
        void loadMessages();
      } catch (e) {
        setError(decodeTeamError(e).message);
      }
    },
    [chatId, loadMessages, spaceId],
  );

  const { enabled: predictionEnabled } = usePromptRecommendationPreference();
  const lastMessage = messages[messages.length - 1];
  const prediction =
    predictionEnabled && !headRun && !optimistic && lastMessage?.role === 'assistant' && !lastMessage.failure_reason
      ? (lastMessage.quick_actions?.[0]?.prompt ?? null)
      : null;

  // 点了「换一句」但没生成出来：服务端推 failed，提示一下（不然看起来像换了一句一模一样的）
  useTeamEvents((event) => {
    const p = event.payload as { chat_id?: string; failed?: boolean } | undefined;
    if (event.type === 'chat:quick_actions' && chatId && p?.chat_id === chatId && p.failed) {
      toast.error(t('input.regeneratePredictionFailed'));
    }
  });

  const act = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (e) {
      toast.error(decodeTeamError(e).message);
    }
  };

  const projectId = chat ? chat.project_id : draftProject;
  const setProject = (next: string | null) => {
    if (!chat) setDraftProject(next);
    else void act(() => chatApi.update(chat.id, { project_id: next }));
  };
  const empId = chat?.employee_id ?? employee?.id;
  // 名字按 id 从字典取（改名后跟着变），字典里没有（员工已删除）才用对话上记的
  const name = useActorFace('employee', empId, chat?.employee_name ?? employee?.name).name;
  const { starters: shownStarters } = useShownStarters(employee?.starters);
  const openDetails = useCallback(
    (runId: string) =>
      setTranscript({
        id: runId,
        employee_name: name,
        status: 'running',
        created_at: '',
      } as unknown as TeamRun),
    [name],
  );
  const who = useMemo(
    () => (empId ? { id: empId, name, canManage: Boolean(employee?.can_manage) } : undefined),
    [empId, name, employee?.can_manage],
  );
  const title = chat ? chat.title || t('untitled') : t('window.newChat');

  const optimisticMessage = useMemo<ChatMessage | null>(
    () =>
      optimistic
        ? { id: 'optimistic', chat_id: chatId ?? '', role: 'user', content: optimistic, run_id: null, failure_reason: null, elapsed_ms: null, created_at: '', attachments: [], quick_actions: [] }
        : null,
    [optimistic, chatId],
  );
  const [turnReview, setTurnReview] = useState<ReviewState | null>(null);
  const turnChangeSets = useMemo(() => conversationTurnChangeSets(native, messages), [native.turnChangeSets, messages]);
  const [filePreview, setFilePreview] = useState<string | null>(null);
  const projectedMessages = useMemo(() => conversationMessages(native, [...messages, ...(optimisticMessage ? [optimisticMessage] : [])], [headRun, ...(pending?.queued.map((entry) => entry.run_id) ?? [])].filter((id): id is string => Boolean(id)), { hasMore: !messagesQuery.data || Boolean(cursor) }), [native.state, native.events, native.anchors, native.visibleRunIds, native.visibilityAuthoritative, native.loaded, messages, optimisticMessage, headRun, pending, cursor, messagesQuery.data]);
  // A cold page can contain only metadata from a rolled-back tail. Skip those pages
  // serially until one retained user/run is covered; never drain valid history eagerly.
  const hasRetainedHistory = useMemo(() => {
    const shown = new Set(projectedMessages.map((message) => message.clientId));
    return messages.some((message) => shown.has(message.id));
  }, [projectedMessages, messages]);
  const recoveringHistory = Boolean(native.loaded && messagesQuery.data && cursor && !hasRetainedHistory);
  useEffect(() => {
    if (recoveringHistory && !loadingOlder && !olderError) void loadOlder();
  }, [recoveringHistory, loadingOlder, olderError, loadOlder]);
  // CP 消息行先按 id 建表，消息关联和用量回填都只查表，不再逐条 find
  const messagesById = useMemo(() => messagesByIdMap(messages), [messages]);
  const displayedRunIds = useMemo(() => [...new Set(projectedMessages.flatMap((message) => {
    const runId = native.messageRuns[message.clientId] ?? messagesById.get(message.clientId)?.run_id;
    return runId ? [runId] : [];
  }))], [projectedMessages, native.messageRuns, messagesById]);
  const runMetadata = useConversationRunMetadata(headRun ? [...displayedRunIds, headRun] : displayedRunIds);
  const streamMessages = useMemo(
    () => applyConversationRunMetadata(projectedMessages, native.messageRuns, messagesById, runMetadata),
    [projectedMessages, native.messageRuns, messagesById, runMetadata],
  );
  // Keyed by chat so a switched-in chat never reuses the previous chat's card visibility.
  const [inlinePlan, setInlinePlan] = useState<{ chatId: string | null; value: InlinePlanVisibility | null }>({ chatId: null, value: null });
  const inlinePlanVisibility = inlinePlan.chatId === (chatId ?? null) ? inlinePlan.value : null;
  const onInlinePlanVisibilityChange = useCallback((value: InlinePlanVisibility | null) => {
    setInlinePlan((current) => current.chatId === (chatId ?? null) && current.value?.key === value?.key && current.value?.visible === value?.visible ? current : { chatId: chatId ?? null, value });
  }, [chatId]);
  const failure = useFailure();
  const canRetryLast = !headRun && !blocked;
  const mediaUrl = (url: string, clientId?: string) => {
    const processMedia = parseTeamProcessMediaUrl(url);
    if (processMedia) return processMedia.chatId === chatId ? url : '';
    const runId = clientId ? native.messageRuns[clientId] : undefined;
    const source = clientId ? native.events.find((entry) => entry.persistId === clientId) : undefined;
    const candidates = native.media.filter((entry) => entry.sourcePath === url && (!runId || entry.runId === runId));
    const mapped = source ? candidates.find((entry) => entry.seq >= source.seq) : candidates.at(-1);
    return mapped?.blobId ? `attachment://${mapped.blobId}` : mapped?.path && chatId ? teamProcessMediaUrl(chatId, mapped.path) : '';
  };
  const metadataById = useMemo(
    () => chatMetadataIndex(streamMessages, messagesById, native.messageRuns, native.state?.messages),
    [streamMessages, messagesById, native.messageRuns, native.state],
  );
  const annotationSourceId = useCallback((clientId: string) => {
    const message = metadataById.get(clientId);
    return message?.role === 'assistant' && !message.failure_reason ? clientId : undefined;
  }, [metadataById]);
  const annotationSources = useMemo(() => streamMessages.filter((message) => annotationSourceId(message.clientId))
    .map((message) => ({ id: message.clientId, name: chat?.employee_name ?? employee?.name ?? '' })),
  [streamMessages, annotationSourceId, chat?.employee_name, employee?.name]);
  const annotation = useCommentAnnotations({
    draftKey, sources: annotationSources, enabled: !blocked && !sending,
    onSubmitDraft: () => { if (chatComposer.current?.prepareSend()) void send(); },
  });
  const [annotationJump, setAnnotationJump] = useState<ReplyAnnotation | null>(null);
  const focusTarget = annotationJump?.sourceCommentId ?? focusMessageClientId;
  const link = useCallback((clientId: string) => `kwork://team/${encodeURIComponent(spaceId)}/chat/${encodeURIComponent(chatId ?? '')}?message=${encodeURIComponent(clientId)}`, [spaceId, chatId]);
  // 「添加到当前对话」照 Solo：消息链接插在光标处
  const addToChat = useCallback((clientId: string) => {
    const content = streamMessages.find((message) => message.clientId === clientId)?.content ?? '';
    setInsertRequest({ markdown: messageLinkMarkdown(content, clientId, link(clientId)), at: 'cursor' });
  }, [streamMessages, link]);
  const onFork = useCallback((target: string) => navigate(`${teamPath(spaceId, 'chat')}?session=${encodeURIComponent(target)}`), [navigate, spaceId]);
  const actionAnchors = useMemo(() => [...native.anchors, ...messages.filter((message) => message.role === 'user').flatMap((message) => {
    const anchor = native.anchors.find((entry) => entry.kind === 'user' && entry.runId === message.run_id);
    return anchor ? [{ ...anchor, clientId: message.id }] : [];
  })], [native.anchors, messages]);
  const actions = useTeamConversationActions({ chatId, anchors: actionAnchors, revision: native.revision, onChanged: native.refresh, onFork, link, addToChat });
  const [viewId] = useState(() => crypto.randomUUID());
  const streamId = `team:${spaceId}:${chatId ?? 'new'}`;
  const shareScope = `${streamId}:${viewId}`;
  const sharing = useShareSelectionActive(shareScope);
  const issueRefRevision = useIssueRefRevision();
  const conversation = useMemo<ConversationStreamContract>(() => ({
    shareScope,
    actions,
    // 回复里的裸任务编号照 Multica 换成任务提及、去掉卡片旁重复的标题（查回来 issueRefRevision 变，重算这份契约）
    transformMarkdown: (content) => attachmentLinks(chipMentions(linkTeamRefs(content, () => spaceId))),
    remarkPlugins: CHAT_REMARK_PLUGINS,
    renderUserMarkdown: (content) => hasBodyPreviewImages(content) ? <TeamMarkdown content={content} /> : null,
    renderLink: renderMentionLink,
    renderImage: renderAttachmentImage,
    // 照 Solo appendQuoteToDraft：引用块接在正文末尾，光标放到它后面
    quote: (quote) => setInsertRequest({ markdown: quote.text.split('\n').map((line) => `> ${line}`).join('\n'), at: 'end' }),
    prepareAnnotation: annotation.prepareAnnotation,
    annotationSourceId,
    attachImage: (file) => setInsertRequest({ files: [file] }),
    loadAround: async (clientId) => {
      if (streamMessages.some((message) => message.clientId === clientId)) return true;
      if (!chatId) return false;
      for (let pageIndex = 0; pageIndex < 20; pageIndex++) {
        const current = teamQueryClient.getQueryData<ChatMessagesData>(chatDetailKeys.messages(chatId));
        if (current?.messages.some((message) => message.id === clientId)) return true;
        if (!current?.cursor) return false;
        const page = await chatApi.messages(chatId, current.cursor);
        teamQueryClient.setQueryData<ChatMessagesData>(chatDetailKeys.messages(chatId), (previous) => previous ? { messages: [...page.messages.filter((message) => !previous.messages.some((entry) => entry.id === message.id)), ...previous.messages], cursor: page.has_more ? page.next_cursor : null } : previous);
      }
      return false;
    },
    renderAssistantPrefix: (clientId) => {
      const metadata = metadataById.get(clientId);
      if (!metadata) return null;
      return <>
        {metadata.run_id && !native.events.some((entry) => entry.runId === metadata.run_id) && (
          <ReplySteps runId={metadata.run_id} durationMs={metadata.elapsed_ms ?? undefined} reply={metadata.content} failed={Boolean(metadata.failure_reason)} onDetails={openDetails} />
        )}
      </>;
    },
    renderUserPrefix: (clientId) => {
      const metadata = metadataById.get(clientId);
      const issue = metadata ? splitIssueRef(metadata.content).ref : null;
      return issue ? <span data-chat-issue-ref={issue.id}><MentionChip kind="issue" id={issue.id} label={issue.label} /></span> : null;
    },
    renderAttachments: (clientId) => {
      const metadata = metadataById.get(clientId);
      if (!metadata?.attachments.length) return null;
      const shown = unreferencedAttachments(metadata.content, metadata.attachments);
      if (!shown.length) return null;
      if (metadata.role !== 'user') return <AttachmentCards attachments={shown} />;
      const images = shown.filter(isThumbnailable);
      const files = shown.filter((entry) => !isThumbnailable(entry));
      return (
        <>
          {images.length > 0 && (
            <div data-user-images className="[&>div]:mt-0 [&>div]:justify-end">
              <AttachmentCards attachments={images} showImageFilename={false} />
            </div>
          )}
          {files.length > 0 && (
            <div data-user-files className="[&>div]:mt-0 [&>div]:justify-end">
              <AttachmentCards attachments={files} />
            </div>
          )}
        </>
      );
    },
    renderFailure: (clientId) => {
      const metadata = metadataById.get(clientId);
      return metadata ? <><RunFailureNotice message={`${t('failure.generic')} · ${failure(metadata.failure_reason, metadata.content).label}`} reason={metadata.failure_reason} raw={metadata.content} runId={metadata.run_id} employee={{ id: empId ?? '', name }} canManage={Boolean(employee?.can_manage)} extraActions={<button type="button" className="px-1 text-12 text-[var(--text-tertiary)] hover:text-[var(--text-secondary)] hover:underline" onClick={() => void dismissFailure(metadata.id)}>{t('failure.dismiss')}</button>} onRetry={metadata === lastMessage && canRetryLast && metadata.run_id ? (fresh) => void retry(metadata.run_id!, fresh) : undefined} /><FailureReplyTime value={metadata.created_at} elapsedMs={metadata.elapsed_ms} /></> : null;
    },
    turnChangeSets,
    turnChangeActions: {
      openReview: (summary, selectedDiffId) => {
        const detail = turnChangeSets.find((entry) => entry.id === summary.id);
        if (!detail) return;
        const descriptor = { kind: 'turn-set' as const, changeSetIds: [detail.id], targetSessionId: detail.sessionId };
        setTurnReview({ descriptor, messageSnapshot: descriptor, jumpTarget: { diffId: selectedDiffId ?? null, path: null, nonce: Date.now() }, diffsExpanded: true, diffViewMode: 'unified', fileTreeVisible: false, wordWrap: false, wordDiff: false, hideWhitespace: false, richMarkdownPreview: false, branchBaseRef: null });
      },
      apply: async (summary, action) => {
        const detail = turnChangeSets.find((entry) => entry.id === summary.id);
        if (!chatId || !detail?.anchorRunId || !detail.providerTurnId) throw new Error('Turn change identity unavailable');
        await conversationCommand(chatId, { type: 'turn_change', expected_revision: native.revision, change_set: { run_id: detail.anchorRunId, native_turn_id: detail.providerTurnId }, action, expected_state: summary.workspaceState });
        return undefined;
      },
      onRefresh: native.refresh,
      busy: Boolean(headRun),
    },
    toolPresentation: {
      renderContent: (content) => <ReplyMarkdown content={content} />,
      renderMedia: (url, kind, clientId) => <TeamConversationMedia chatId={chatId ?? ''} url={mediaUrl(url, clientId)} kind={kind} />,
      onOpenFile: (path, clientId) => { const url = mediaUrl(path, clientId); if (url) setFilePreview(url); },
    },
  }), [shareScope, actions, streamMessages, metadataById, empId, name, employee?.can_manage, lastMessage, canRetryLast, retry, dismissFailure, turnChangeSets, chatId, native.revision, native.refresh, native.media, headRun, spaceId, issueRefRevision, annotation.prepareAnnotation, annotationSourceId]);

  const loadAroundRef = useRef(conversation.loadAround);
  loadAroundRef.current = conversation.loadAround;
  useEffect(() => {
    if (focusTarget && !annotationJump) {
      void loadAroundRef.current(focusTarget).catch((error) => toast.error(decodeTeamError(error).message));
    }
  }, [focusTarget, annotationJump, chatId, native.loaded]);
  useEffect(() => {
    if (!annotationJump || !chatId || !native.loaded) return;
    let cancelled = false;
    let observer: MutationObserver | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const unavailable = () => {
      setAnnotationJump(null);
      toast.error(t('annotation.sourceChanged', { ns: 'teamIssues' }));
    };
    void loadAroundRef.current(annotationJump.sourceCommentId).then((found) => {
      if (cancelled) return;
      const scope = annotation.cardRef.current;
      if (!found || !scope) {
        unavailable();
        return;
      }
      const tryReveal = () => {
        if (annotation.editAnnotation(annotationJump.id)) setAnnotationJump(null);
      };
      observer = new MutationObserver(tryReveal);
      observer.observe(scope, { childList: true, subtree: true });
      timeout = setTimeout(unavailable, 5000);
      tryReveal();
    }, (error) => {
      if (!cancelled) {
        setAnnotationJump(null);
        toast.error(decodeTeamError(error).message);
      }
    });
    return () => {
      cancelled = true;
      observer?.disconnect();
      clearTimeout(timeout);
    };
  }, [annotationJump, chatId, native.loaded, annotation.cardRef, annotation.editAnnotation, t]);
  useEffect(() => () => { if (shareSelectionStore.isActive(shareScope)) shareSelectionStore.exit(); }, [shareScope]);

  const retryNotice = headRun && codexRateLimitNotice(native.state?.errorReason, native.state?.recoverableError, t);
  const composer = (<>
    {retryNotice && <p role="status" className="px-3 py-1 text-13 text-[var(--text-secondary)]">{retryNotice}</p>}
    <DraftChatComposer
      ref={chatComposer}
      draftKey={draftKey}
      revealAnnotationSource={setAnnotationJump}
      spaceId={spaceId}
      onChange={setInput}
      focusRequest={focusRequest}
      insertRequest={insertRequest}
      prediction={prediction}
      onRegeneratePrediction={
        prediction && chat && lastMessage
          ? () => void act(() => chatApi.regenerateQuickActions(chat.id, lastMessage.id))
          : undefined
      }
      onAttachments={setAttachments}
      name={name}
      employeeId={empId}
      employees={usableEmployees(employees)}
      onPickEmployee={(id) => id !== empId && onPickEmployee(id)}
      issueRef={firstRef}
      onRemoveIssueRef={() => setRef(null)}
      menuSide={empty ? 'bottom' : 'top'}
      tall={empty}
      disabled={Boolean(blocked)}
      disabledText={blocked ? t(`blocked.${blocked}`, { name }) : undefined}
      action={
        blocked === 'archived' && chat ? (
          <Button variant="cta" size="sm" compact onClick={() => void act(() => chatApi.archive(chat.id, false))}>
            {t('menu.unarchive')}
          </Button>
        ) : undefined
      }
      running={Boolean(headRun)}
      canSupplement={pending?.can_supplement}
      sending={sending}
      error={error ?? loadError}
      projects={projects}
      projectId={projectId}
      onProject={setProject}
      onSend={() => void send()}
      onStop={() => void stop()}
      autoFocus={!blocked}
    />
  </>);

  return (
    <div className="flex h-full min-w-0 flex-1 flex-col [container-type:size]">
      <header
        className={cn(
          'flex h-12 shrink-0 items-center gap-2 border-b border-[var(--border-default)] px-4',
          windowChrome && window.electronAPI?.platform !== 'darwin' && 'pr-36',
        )}
        style={windowChrome ? WINDOW_DRAG_STYLE : undefined}
      >
        {onBack && (
          <TeamTip text={t('list.back')}>
            <button
              type="button"
              aria-label={t('list.back')}
              style={WINDOW_NO_DRAG_STYLE}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
              onClick={onBack}
            >
              <ArrowLeft size={15} />
            </button>
          </TeamTip>
        )}
        {dock ? (
          <>
            {headerStart && (
              <div className="flex shrink-0 items-center" style={WINDOW_NO_DRAG_STYLE}>
                {headerStart}
              </div>
            )}
            {headerTitle ?? (
              <span className="min-w-0 flex-1 truncate text-sm font-medium" title={title} data-chat-title>
                {title}
              </span>
            )}
          </>
        ) : (
          <>
            {empId ? <EmployeeHoverCard employeeId={empId}><ActorFace type="employee" id={empId} name={name} size="md" /></EmployeeHoverCard> : <Bot size={18} />}
            {/* 两行：标题（点一下原地改名）+「数字员工 · 简介」（点员工名去员工详情），「···」在右边 */}
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <div className="flex min-w-0 flex-1 flex-col justify-center">
                {renaming && chat ? (
                  <RenameInput
                    className="w-full"
                    initial={chat.title}
                    onRegenerate={() => chatApi.regenerateTitle(chat.id)}
                    onDone={(next) => {
                      setRenaming(false);
                      if (next) void act(() => chatApi.update(chat.id, { title: next }));
                    }}
                  />
                ) : chat ? (
                  <TeamTip
                    text={
                      <>
                        {title}
                        <br />
                        {t('window.renameHint')}
                      </>
                    }
                    side="bottom"
                    align="start"
                  >
                    <button
                      type="button"
                      style={WINDOW_NO_DRAG_STYLE}
                      className="min-w-0 max-w-full self-start truncate rounded text-left text-sm font-medium hover:bg-[var(--surface-hover)]"
                      onClick={() => setRenaming(true)}
                      data-chat-title
                    >
                      {title}
                    </button>
                  </TeamTip>
                ) : (
                  <span className="min-w-0 truncate text-sm font-medium" title={title} data-chat-title>
                    {title}
                  </span>
                )}
                {name && (
                  <div className="flex min-w-0 items-center gap-1 text-12 text-[var(--text-tertiary)]">
                    <button
                      type="button"
                      title={name}
                      style={WINDOW_NO_DRAG_STYLE}
                      disabled={!empId}
                      className="min-w-0 max-w-[50%] shrink-0 truncate hover:text-[var(--text-secondary)] disabled:cursor-default"
                      onClick={() => empId && onOpenEmployee(empId)}
                      data-chat-employee
                    >
                      {name}
                    </button>
                    {employee?.description && (
                      <>
                        <span aria-hidden className="shrink-0">
                          ·
                        </span>
                        <span className="min-w-0 truncate" title={employee.description} data-chat-description>
                          {employee.description}
                        </span>
                      </>
                    )}
                  </div>
                )}
              </div>
              {chat && (
                <div className="flex shrink-0 items-center gap-1" style={WINDOW_NO_DRAG_STYLE}>
                  {/* 能管这位员工时直达它的设置页签（照 Multica #9818 的会话头「Agent settings」；我们放成独立按钮，「…」只管对话本身） */}
                  {employee?.can_manage && empId && (
                    <TeamTip text={t('window.employeeSettings')}>
                      <button
                        type="button"
                        aria-label={t('window.employeeSettings')}
                        className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
                        onClick={() => navigate(teamPath(spaceId, `employees/${encodeURIComponent(empId)}?tab=settings`))}
                      >
                        <Settings2 size={15} />
                      </button>
                    </TeamTip>
                  )}
                  <ChatActionsMenu
                    chat={chat}
                    onRename={() => setRenaming(true)}
                    onDeleted={onDeleted}
                    onArchived={onArchived}
                    trigger={
                      <button
                        type="button"
                        aria-label={t('window.menu')}
                        className="flex h-7 w-7 items-center justify-center rounded-md hover:bg-[var(--surface-hover)]"
                      >
                        <MoreHorizontal size={15} />
                      </button>
                    }
                  />
                </div>
              )}
            </div>
          </>
        )}
        {headerActions && (
          <div className="flex shrink-0 items-center gap-0.5" style={WINDOW_NO_DRAG_STYLE}>
            {headerActions}
          </div>
        )}
      </header>

      {empty && empId ? (
        // 照 Solo 新会话：说明、输入框、开场建议整组放在页面中部
        <div className="flex min-h-0 flex-1 flex-col overflow-auto px-4">
          <div className="m-auto flex w-full flex-col py-8" style={{ maxWidth: DEFAULT_CONTENT_MAX_WIDTH }} aria-label={t('starters.title')}>
            <div className="mb-4 flex items-center gap-3">
              <EmployeeHoverCard employeeId={empId}><ActorFace type="employee" id={empId} name={name} size="xl" /></EmployeeHoverCard>
              <div className="min-w-0">
                <div className="truncate text-xl font-semibold" title={name}>
                  {name}
                </div>
              </div>
            </div>
            {composer}
            {!blocked && (
              <div className="mt-4 flex flex-col items-start gap-1">
                <StarterList
                  starters={shownStarters}
                  onPick={(prompt) => {
                    setInput(prompt);
                    setFocusRequest((n) => n + 1);
                  }}
                />
                {employee?.can_manage && (
                  <button
                    type="button"
                    className="inline-flex items-center gap-1.5 px-3 text-12 text-[var(--text-tertiary)] transition-colors hover:text-[var(--text-primary)]"
                    onClick={() => navigate(teamPath(spaceId, `employees/${encodeURIComponent(empId)}?tab=settings&focus=starters`))}
                  >
                    <Settings2 size={13} aria-hidden />
                    {t('starters.customize')}
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      ) : (
        <>
          <div className="relative flex min-h-0 flex-1 flex-col">
            {loadingOlder && (
              <div
                role="status"
                data-chat-loading-older
                className="pointer-events-none absolute inset-x-0 top-2 z-10 flex justify-center text-xs text-[var(--text-tertiary)]"
              >
                <span className="flex items-center gap-1.5 rounded-full border border-[var(--border-default)] bg-[var(--chat-input-bg)] px-3 py-1">
                  <Spinner size={11} />
                  {t('window.loadingOlder')}
                </span>
              </div>
            )}
            <div ref={annotation.cardRef as React.RefObject<HTMLDivElement>}
              data-annotation-thread={draftKey} className="min-h-0 flex-1 px-4" aria-label={t('window.messages')}>
              <TopRightChipStackProvider>
              <PreviewSequenceProvider items={attachmentSequence}>
                {recoveringHistory && olderError ? (
                  <LoadFailed message={olderError} onRetry={() => { setOlderError(null); void loadOlder(); }} />
                ) : showSkeleton || (recoveringHistory && projectedMessages.length === 0) ? (
                  <div className="mx-auto" style={{ maxWidth: DEFAULT_CONTENT_MAX_WIDTH }}>
                    <ChatMessageSkeleton />
                  </div>
                ) : (
                  <AttachmentImageSizes attachments={chatAttachments}>
                  <MessageStream
                    key={chatId ?? 'new'}
                    sessionId={streamId}
                    sessionTitle={title}
                    agentKind={native.state?.agentKind === 'codex' || (!native.state && employee?.engine === 'codex') ? 'codex' : 'cc'}
                    remoteHostId="awb"
                    workingDir=""
                    messages={streamMessages}
                    historyLoaded={native.loaded}
                    bottomPadding={24}
                    bottomCenterClearanceOffset={12}
                    onLoadMore={loadOlder}
                    hasMoreMessages={Boolean(cursor)}
                    isLoadingMore={loadingOlder}
                    focusMessageClientId={focusTarget}
                    taskUpdates={native.state?.taskUpdates}
                    isSessionStreaming={Boolean(headRun)}
                    onInlinePlanVisibilityChange={onInlinePlanVisibilityChange}
                    conversation={conversation}
                  />
                  </AttachmentImageSizes>
                )}
              </PreviewSequenceProvider>
              </TopRightChipStackProvider>
              {annotation.popup}
            </div>
          </div>

          <div className="shrink-0 px-4 pb-4">
            <div className="mx-auto" style={{ width: COMPOSER_WIDTH }}>
              {chatId && <ChatWakeupsPanel chatId={chatId} archived={chat?.status === 'archived'} />}
              {pending && pending.queued.length > 0 && (
                <div
                  className="mb-2 rounded-md border border-[var(--border-default)] bg-[var(--chat-input-bg)]"
                  aria-label={t('queue.title')}
                >
                  <div className="flex items-center px-3 py-1.5 text-xs text-[var(--text-tertiary)]">
                    <span className="flex-1">{t('queue.title')}</span>
                    <button type="button" className="hover:text-[var(--text-secondary)]" onClick={() => void unqueue(undefined, false)}>
                      {t('queue.clear')}
                    </button>
                  </div>
                  {pending.queued.map((q) => (
                    <div
                      key={q.run_id}
                      className="flex items-center gap-2 border-t border-[var(--border-default)] px-3 py-1.5 text-sm"
                      data-queued-run={q.run_id}
                    >
                      <span className="min-w-0 flex-1 truncate">{toPreview(q.content)}</span>
                      <TeamTip text={pending.status === 'running' ? t('queue.steerHint') : t('queue.steerWaiting')}>
                        <span className="inline-flex shrink-0">
                          <button
                            type="button"
                            className="text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-50"
                            disabled={pending.status !== 'running'}
                            onClick={() => void steer(q.run_id)}
                          >
                            {t('queue.steer')}
                          </button>
                        </span>
                      </TeamTip>
                      {!q.wakeup_id && (
                        <TeamTip text={t('queue.edit')}>
                          <button type="button" aria-label={t('queue.edit')} onClick={() => void unqueue(q.run_id, true)}>
                            <Pencil size={13} />
                          </button>
                        </TeamTip>
                      )}
                      <TeamTip text={t('queue.remove')}>
                        <button type="button" aria-label={t('queue.remove')} onClick={() => void unqueue(q.run_id, false)}>
                          <X size={13} />
                        </button>
                      </TeamTip>
                    </div>
                  ))}
                </div>
              )}
              {pending?.run_id && <LiveStatus pending={pending} agentStatus={native.state?.agentStatus?.isRunning ? native.state.agentStatus.status : null} name={name} employeeId={empId} />}
              {chatId && (
                <TeamConversationInteractions chatId={chatId} engine={employee?.engine} onChanged={native.refresh}>
                  <div className="flex justify-center">
                    <PinnedPlanPanel
                      sessionId={streamId}
                      messages={streamMessages}
                      animated={Boolean(headRun)}
                      streaming={Boolean(headRun)}
                      width={dock ? 400 : DEFAULT_CONTENT_MAX_WIDTH}
                      inlinePlanVisibility={inlinePlanVisibility}
                      taskHistoryMayBeIncomplete={!native.loaded || Boolean(cursor)}
                      className="mb-0"
                    />
                  </div>
                </TeamConversationInteractions>
              )}
              {sharing ? <ShareSelectionBar sessionId={shareScope} contentWidth={DEFAULT_CONTENT_MAX_WIDTH} barWidth={dock ? 400 : DEFAULT_CONTENT_MAX_WIDTH + 2 * COMPOSER_OUTSET} /> : composer}
            </div>
          </div>
        </>
      )}
      {turnReview && chatId && <div role="dialog" aria-label={t('chat.turnChanges.review', { ns: 'translation' })} className="absolute inset-4 z-50 flex flex-col overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)]">
        <button type="button" className="self-end p-2" onClick={() => setTurnReview(null)} aria-label={t('queue.remove')}><X size={16} /></button>
        <ReviewTabBody state={turnReview} memoryTurnChangeSets={turnChangeSets} ctx={{ tabId: 'team-turn-review', sessionId: chatId, workdir: '', remoteHostId: null, patchState: (patch) => setTurnReview((current) => current ? { ...current, ...(patch as Partial<ReviewState>) } : null), onVisibilityChange: () => {}, setCloseInterceptor: () => () => {} }} />
      </div>}
      {filePreview && chatId && <TeamConversationMedia chatId={chatId} url={filePreview} onClose={() => setFilePreview(null)} />}
      <RunTranscriptDialog run={transcript} onClose={() => setTranscript(null)} />
    </div>
  );
}

function FailureReplyTime({ value, elapsedMs }: { value: string; elapsedMs?: number | null }) {
  const { i18n } = useTranslation('teamChat');
  const { t: common } = useTranslation();
  const time = formatTeamReplyTime(value, i18n?.language || undefined);
  if (!time) return null;
  return (
    <div className="flex items-center gap-1.5 text-xs tabular-nums text-[var(--text-tertiary)]">
      {elapsedMs != null && <span>{formatSessionDuration(elapsedMs, common)}</span>}
      <time dateTime={value}>{time}</time>
    </div>
  );
}
