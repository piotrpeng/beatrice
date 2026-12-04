/**
 * IssueTrackerFeatureLayout — 「我的 Issue」页
 * ---------------------------------------------------------------------------
 * Issue 本体在 GitHub 上;本页解决的是「提交完就再也看不到了」。
 *
 * 口径:看自己的 issue 与提交 issue 走**同一条公共能力**,只要 Cindy 登录态,
 * 不要求用户有 GitHub 账号 —— 所以本页任何状态下都**不得**提示「你需要连接
 * GitHub」。用户自己的 GitHub 身份只是可选增强(把他直接在 GitHub 上提的也并进来),
 * 没有它页面照常工作,界面上也不提。
 *
 * 一条都没有时,页面退回原来的引导形态(告诉用户怎么用 /issue 提交)。
 *
 * **取数期间不换界面**(engineering-conventions §7),分两层做到:
 *  1. 有落盘快照时首屏直接渲染上次的列表(useMyIssues 的 hydrate),内容立刻可读可点,
 *     fresh 一到原子替换 —— 常见路径上根本不存在「等待态」。
 *  2. 没有快照(首次使用)时保留引导正文,但**不显示标题** —— 标题是结论,而这时还没查完。
 *     上一版在这里显示「暂时查不到你的 Issue」,于是 GitHub 上有几十条的用户先被告知
 *     查不到、再跳成列表:比 loading 文案更糟,因为它是错的。
 * 进度反馈一律只放在 header 的刷新图标上(零布局变化)。
 *
 * 左侧 app 侧栏沿用 cc-agent 项目/对话列表(显式注册,避免冷启动直接进 /issues
 * 时左栏空白,详见 useRegisterCCAgentSidebar)。
 */
// Modified by the Kwork project.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Bug, ExternalLink, RefreshCw } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import type { AwbIssueDetail, MyIssueItem, MyIssuesResult } from '@/../shared/myIssues';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { cn } from '@/lib/utils';
import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import { useRegisterCCAgentSidebar } from '@/features/cc-agent/useRegisterCCAgentSidebar';
import { isAwbProductModeEnabled } from '../../../shared/awbProductMode';

import { useFeedbackUpdates, type FeedbackUpdate } from './FeedbackUpdatesProvider';
import { MyIssueList } from './MyIssueList';
import { formatFeedbackTime } from './lib/formatFeedbackTime';
import { useMyIssues } from './hooks/useMyIssues';
import { canTrustEmptyList, selectMyIssuesNotices } from './lib/myIssuesNotices';
import { prefillIssueCommandDraft } from './lib/startIssueChat';

const GITHUB_ISSUES_URL = 'https://github.com/makecindy/cindy/issues';

export function IssueTrackerFeatureLayout() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const awbProduct = isAwbProductModeEnabled();
  // 沿用 cc-agent 侧栏;冷启动直接进 /issues 时也能播种,不留空白左栏。
  useRegisterCCAgentSidebar();
  const { data, hasFreshData, loading, refreshing, error, refresh: refreshIssues } = useMyIssues();
  const { events, projectUrl, refresh: refreshUpdates, markRead } = useFeedbackUpdates();
  const [detailNumber, setDetailNumber] = useState<number | null>(null);
  const [detail, setDetail] = useState<AwbIssueDetail | null>(null);
  const [detailError, setDetailError] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);

  const [shownUpdates, setShownUpdates] = useState<FeedbackUpdate[]>([]);
  const readDuringVisit = useRef(new Set<string>());
  const pendingAtOpen = useRef(new Set<string>());
  const detailRequest = useRef(0);
  const updatesByUrl = useMemo(() => {
    const byUrl = new Map<string, FeedbackUpdate[]>();
    for (const event of events) {
      const url = `${projectUrl}/${event.number}`;
      const updates = byUrl.get(url);
      if (updates) updates.push(event);
      else byUrl.set(url, [event]);
    }
    return byUrl;
  }, [events, projectUrl]);
  // A new update can belong to an issue older than the first page of submissions.
  const items = [...(data?.items ?? [])];
  const listed = new Set(items.map((item) => item.url));
  for (const [url, [latest]] of updatesByUrl) {
    if (latest && !listed.has(url)) {
      items.push({
        number: latest.number, url, title: `Issue #${latest.number}`, type: null, state: 'unknown',
        createdAt: '', updatedAt: null, commentCount: null, sources: [],
      });
    }
  }
  const hasItems = items.length > 0;

  useEffect(() => {
    if (!detail) return;
    const updates = updatesByUrl.get(detail.item.url);
    if (!updates) return;
    const noteIds = new Set(detail.comments.map((comment) => comment.id));
    const visible = updates.filter((event) => !readDuringVisit.current.has(event.id) &&
      (event.kind !== 'reply' || noteIds.has(event.noteId ?? undefined) || pendingAtOpen.current.has(event.id)));
    if (!visible.length) return;
    for (const event of visible) readDuringVisit.current.add(event.id);
    setShownUpdates((previous) => [...previous, ...visible]);
    void markRead(visible.map((event) => event.id)).catch(() => {
      // Unacknowledged events stay unread and can be retried when the detail is opened again.
    });
  }, [detail, markRead, updatesByUrl]);

  const refresh = () => {
    refreshUpdates();
    refreshIssues();
  };

  // 预填草稿 + 跳新建页,不自动发送 —— 用户还要在那条命令后面补描述。
  const startIssueChat = useCallback(() => {
    prefillIssueCommandDraft();
    navigate('/cc-agent/new');
  }, [navigate]);

  const openDetail = useCallback(async (item: MyIssueItem) => {
    if (!awbProduct) {
      if (item.url) void window.electronAPI.openExternal(item.url);
      return;
    }
    const request = ++detailRequest.current;
    const owner = getDataOwnerGeneration();
    const isCurrent = () => request === detailRequest.current && isDataOwnerGenerationCurrent(owner);
    readDuringVisit.current.clear();
    pendingAtOpen.current = new Set(updatesByUrl.get(item.url)?.map((event) => event.id));
    setShownUpdates([]);
    setDetailNumber(item.number);
    setDetail(null);
    setDetailError(false);
    setDetailLoading(true);
    try {
      const res = await window.electronAPI.awb.rpc('issue_get', { number: item.number });
      if (!isCurrent()) return;
      const body = (res as { result?: Record<string, unknown> })?.result ?? {};
      const mapped = body.item as MyIssueItem | undefined;
      if (mapped?.number !== item.number || mapped.url !== item.url) throw new Error('missing issue');
      setDetail({
        item: {
          ...mapped,
          description: typeof body.item === 'object' && body.item && 'description' in (body.item as object)
            ? String((body.item as { description?: unknown }).description ?? '')
            : '',
        },
        comments: Array.isArray(body.comments)
          ? body.comments.map((note) => {
              const row = note as Record<string, unknown>;
              return {
                id: typeof row.id === 'number' ? row.id : undefined,
                body: typeof row.body === 'string' ? row.body : '',
                createdAt: typeof row.createdAt === 'string' ? row.createdAt : null,
                author: typeof row.author === 'string' ? row.author : 'gitlab',
              };
            })
          : [],
        webUrl: typeof body.web_url === 'string' ? body.web_url : mapped.url,
      });
    } catch {
      if (isCurrent()) setDetailError(true);
    } finally {
      if (isCurrent()) setDetailLoading(false);
    }
  }, [awbProduct, updatesByUrl]);

  return (
    <div className="relative flex h-full w-full flex-col bg-content-area">
      {/* mac 上本页不渲染通用 ContentHeader,顶行自己承担窗口拖拽(windowDrag.tsx 约定)。
          必须是 header 自己 drag + 刷新按钮 no-drag:drag 区吃掉全部鼠标事件,而 no-drag
          挖洞只对 drag 元素的**后代**生效 —— 用叠在上面的 InvisibleWindowDragStrip
          (兄弟节点)会把刷新按钮上半截点击整个吞掉。 */}
      <header className="flex shrink-0 items-center gap-3 px-6 pb-3 pt-8" style={WINDOW_DRAG_STYLE}>
        <h1 className="text-15 font-medium text-foreground">{t('issueTracker.list.header')}</h1>
        {data ? <ViewerLine data={data} /> : null}
        <div className="flex-1" />
        <button
          type="button"
          onClick={refresh}
          disabled={loading || refreshing}
          style={WINDOW_NO_DRAG_STYLE}
          title={t('issueTracker.mine.refresh')}
          aria-label={t('issueTracker.mine.refresh')}
          className={cn(
            'flex size-7 items-center justify-center rounded-full text-sidebar-muted',
            'transition-colors hover:bg-sidebar-item-hover hover:text-foreground',
            'disabled:pointer-events-none disabled:opacity-50',
          )}
        >
          {/* 动画挂外层 span,SVG 保持静态:挂在 SVG 上会每帧惊动主线程
              (engineering-conventions「常驻动画必须 compositor-only」)。
              首屏取数期间也转 —— 正文保持引导内容不动,这里是唯一的进度反馈,
              且它零布局变化、不构成跳变。 */}
          <span className={cn('inline-flex', (loading || refreshing) && 'animate-spinner')}>
            <RefreshCw size={14} />
          </span>
        </button>
      </header>

      {/* 「怎么提交」常驻在 header 下方、**滚动区之外**:issue 多的时候放列表末尾
          等于看不见。空态不渲染它 —— 那时 EmptyGuide 里已经有同一段说明。 */}
      {hasItems && detailNumber === null ? (
        <SubmitHintBar onStartIssueChat={startIssueChat} hideExternal={awbProduct} />
      ) : null}

      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-6 pt-2">
        {detailNumber !== null ? (
          <IssueDetailPane
            loading={detailLoading}
            error={detailError}
            detail={detail}
            updates={shownUpdates}
            onBack={() => {
              detailRequest.current += 1;
              if (shownUpdates.length) refresh();
              setDetailNumber(null);
              setDetail(null);
              setDetailError(false);
            }}
          />
        ) : error && !hasItems ? (
          // 整页错误态只留给「从来没加载成功过」;已经有数据时刷新失败不能把列表
          // 盖掉(useMyIssues 特意保留了旧 data),否则用户点一下刷新就丢失全部内容。
          <LoadFailed onRetry={refresh} busy={refreshing} />
        ) : hasItems ? (
          <>
            {error ? <RefreshFailedNotice onRetry={refresh} busy={refreshing} /> : null}
            <Notices data={data} />
            <MyIssueList items={items} updatesByUrl={updatesByUrl} onOpenItem={awbProduct ? openDetail : undefined} />
          </>
        ) : (
          <>
            <Notices data={data} />
            <EmptyGuide
              onStartIssueChat={startIssueChat}
              data={data}
              hasFreshData={hasFreshData}
              hideExternal={awbProduct}
            />
          </>
        )}
      </div>
    </div>
  );
}

/**
 * 说明文案里的 `/issue` —— 可点击,点了直接开一个预填好该命令的新对话。
 * 两处说明(顶部条与空态)共用它,避免样式与行为各写一套;`size` 只差内边距,
 * 视觉语言(等宽字 + 浅底 + hover 加深)一致。
 */
function IssueCommandButton({
  onClick,
  size = 'sm',
}: {
  onClick: () => void;
  size?: 'sm' | 'lg';
}) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      onClick={onClick}
      title={t('issueTracker.mine.startIssueChat')}
      aria-label={t('issueTracker.mine.startIssueChat')}
      className={cn(
        'rounded-full bg-sidebar-item-hover font-mono text-foreground',
        'transition-colors hover:bg-sidebar-item-active',
        size === 'lg' ? 'px-1.5 py-0.5' : 'px-1 py-0.5',
      )}
    >
      /issue
    </button>
  );
}

/**
 * 只在「恰好配了 GitHub 身份」时说明列表额外并入了谁名下的 issue。
 * 没配时**什么都不显示** —— 提示「未连接」会重新制造「必须有 GitHub 账号」的暗示。
 */
function ViewerLine({ data }: { data: MyIssuesResult }) {
  const { t } = useTranslation();
  if (!data.githubEnhancement) return null;
  return (
    <span className="truncate text-12 text-sidebar-muted">
      {t('issueTracker.mine.viewerGithub', { login: data.githubEnhancement.login })}
    </span>
  );
}

/** 降级 / 截断提示:数据没给全时必须明说(选取规则见 lib/myIssuesNotices)。 */
function Notices({ data }: { data: MyIssuesResult | null }) {
  const { t } = useTranslation();
  if (!data) return null;
  const notices = selectMyIssuesNotices(data);
  if (notices.length === 0) return null;
  return (
    <div className="mb-2 flex flex-col gap-1.5 rounded-xl bg-sidebar-item-hover px-3 py-2">
      {notices.map((key) => (
        <p key={key} className="text-11 leading-relaxed text-sidebar-muted">
          {t(key)}
        </p>
      ))}
    </div>
  );
}

/**
 * 已有数据时刷新失败:降级成列表上方一条提示 + 重试,旧内容照常可读可点。
 * 与整页 LoadFailed 复用同一组文案,只是不夺走内容区。
 *
 * 重试进行中**不清掉这条提示**:清了会让它消失、失败后又出现,两次跳变
 * (engineering-conventions §7)。刷新状态由 header 图标表达,这里只把按钮禁用掉 ——
 * 否则它看着可点、点了却被 useMyIssues 的 in-flight 静默挡掉,毫无反馈。
 */
function RefreshFailedNotice({ onRetry, busy }: { onRetry: () => void; busy: boolean }) {
  const { t } = useTranslation();
  return (
    <div className="mb-2 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-xl bg-sidebar-item-hover px-3 py-2">
      <p className="text-11 text-sidebar-muted">{t('issueTracker.list.loadFailed')}</p>
      <button
        type="button"
        onClick={onRetry}
        disabled={busy}
        className={cn(
          'text-11 text-sidebar-muted underline-offset-2',
          'hover:text-foreground hover:underline',
          'disabled:pointer-events-none disabled:opacity-50',
        )}
      >
        {t('issueTracker.list.retry')}
      </button>
    </div>
  );
}

function LoadFailed({ onRetry, busy }: { onRetry: () => void; busy: boolean }) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col items-start gap-2 px-3 py-2">
      <p className="text-13 text-foreground">{t('issueTracker.list.loadFailed')}</p>
      {/* 刻意不展示 main 侧错误原文:它可能带 userData 绝对路径,详情只进 main 日志。 */}
      <button
        type="button"
        onClick={onRetry}
        disabled={busy}
        className={cn(
          'text-12 text-sidebar-muted underline-offset-2',
          'hover:text-foreground hover:underline',
          'disabled:pointer-events-none disabled:opacity-50',
        )}
      >
        {t('issueTracker.list.retry')}
      </button>
    </div>
  );
}

/**
 * 列表非空时的常驻说明条:同一段「怎么提交」的文案压成一行。
 * 与空态的 EmptyGuide 共用同一组 i18n key,只是版式一个紧凑一个居中大版 ——
 * 两处说法必须一致,不要各写一套。
 *
 * 它常驻占位,所以刻意压到最低存在感:11px 灰字 + 文字链,不用实心按钮
 * (那是空态的主 CTA)。
 */
function IssueDetailPane({
  loading,
  error,
  detail,
  updates,
  onBack,
}: {
  loading: boolean;
  error: boolean;
  detail: AwbIssueDetail | null;
  updates: FeedbackUpdate[];
  onBack: () => void;
}) {
  const { t, i18n } = useTranslation();
  const newNoteIds = new Set(updates.filter((event) => event.kind === 'reply').map((event) => event.noteId));
  const hasUnavailableReply = [...newNoteIds].some((id) => !detail?.comments.some((comment) => comment.id === id));
  return (
    <div className="flex flex-col gap-3 px-3 py-2">
      <button
        type="button"
        onClick={onBack}
        className="w-fit text-12 text-sidebar-muted underline-offset-2 hover:text-foreground hover:underline"
      >
        {t('issueTracker.detail.backToList')}
      </button>
      {loading ? (
        <p className="text-13 text-sidebar-muted">{t('issueTracker.detail.loading')}</p>
      ) : error || !detail ? (
        <p className="text-13 text-foreground">{t('issueTracker.detail.errorTitle')}</p>
      ) : (
        <>
          <h2 className="text-15 font-medium text-foreground">{detail.item.title}</h2>
          <p className="text-12 text-sidebar-muted">
            #{detail.item.number}
            {detail.item.type ? ` · ${t(`issueTracker.type.${detail.item.type}`)}` : ''}
            {detail.item.state === 'unknown' ? '' : ` · ${t(`issueTracker.status.${detail.item.state}`)}`}
          </p>
          <div className="text-13 leading-relaxed text-foreground">
            {detail.item.description?.trim() ? (
              <MarkdownRenderer content={detail.item.description} workingDir="" />
            ) : (
              t('issueTracker.detail.noDescription')
            )}
          </div>
          {updates.filter((event) => event.kind !== 'reply').map((event) => (
            <p key={event.id} className="flex items-center gap-2 text-12 text-sidebar-muted">
              <span aria-hidden className="size-1.5 rounded-full bg-blue-500" />
              {t(`issueTracker.updates.${event.kind}`)}
              <time dateTime={event.occurredAt}>{formatFeedbackTime(event.occurredAt, i18n.language)}</time>
            </p>
          ))}
          {hasUnavailableReply && (
            <p className="text-12 text-sidebar-muted">{t('issueTracker.updates.unavailableReply')}</p>
          )}
          {detail.comments.length > 0 ? (
            <div className="flex flex-col gap-2 border-t border-border pt-3">
              {detail.comments.map((comment) => (
                <div key={comment.id ?? `${comment.author}-${comment.createdAt}`} className="flex flex-col gap-1">
                  <div className="flex flex-wrap items-center gap-x-2 text-11 text-sidebar-muted">
                    <span>{comment.author}</span>
                    {comment.createdAt && (
                      <time dateTime={comment.createdAt}>{formatFeedbackTime(comment.createdAt, i18n.language)}</time>
                    )}
                    {comment.id !== undefined && newNoteIds.has(comment.id) && (
                      <span className="inline-flex items-center gap-1.5 text-foreground">
                        <span aria-hidden className="size-1.5 rounded-full bg-blue-500" />
                        {t('issueTracker.updates.newReply')}
                      </span>
                    )}
                  </div>
                  <div className="text-13 text-foreground">
                    {comment.body.trim() ? (
                      <MarkdownRenderer content={comment.body} workingDir="" />
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
          ) : null}
          {detail.webUrl ? (
            <button
              type="button"
              onClick={() => void window.electronAPI.openExternal(detail.webUrl)}
              className="inline-flex w-fit items-center gap-1 text-12 text-sidebar-muted underline-offset-2 hover:text-foreground hover:underline"
            >
              {t('issueTracker.mine.openOnGitlab')}
              <ExternalLink size={12} />
            </button>
          ) : null}
        </>
      )}
    </div>
  );
}

function SubmitHintBar({
  onStartIssueChat,
  hideExternal = false,
}: {
  onStartIssueChat: () => void;
  hideExternal?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div
      className={cn(
        'flex shrink-0 flex-wrap items-center gap-x-1.5 gap-y-1',
        'border-b border-border px-6 pb-2',
      )}
    >
      <p className="text-11 leading-relaxed text-sidebar-muted">
        {t('issueAgent.redirect.descriptionBefore')}
        <IssueCommandButton onClick={onStartIssueChat} />
        {t('issueAgent.redirect.descriptionAfter')}
      </p>
      {hideExternal ? null : (
      <button
        type="button"
        onClick={() => window.electronAPI.openExternal(GITHUB_ISSUES_URL)}
        className={cn(
          'inline-flex items-center gap-1 text-11 text-sidebar-muted',
          'underline-offset-2 transition-colors hover:text-foreground hover:underline',
        )}
      >
        {t('issueAgent.redirect.cta')}
        <ExternalLink size={11} />
      </button>
      )}
    </div>
  );
}

/**
 * 一条都没有时的引导:怎么提、去哪看。正文与 CTA 沿用改版前的整页引导;
 * 标题换成空态该说的话 —— 原来那句「Issue 已迁移至 GitHub」是整页引导时代的说法,
 * 现在这一页本身就是能用的列表,再说「已迁移」会让人以为页面没做。
 *
 * 标题分两版:只有三路查询都成功、确实为空时才敢说「还没有提交过 Issue」。任一路
 * 降级或失败时它就是一句错误断言 —— 用户在 GitHub 上有几十条 issue、只是这次没查到,
 * 页面却告诉他从没提交过(实际发生过,见 canTrustEmptyList)。
 */
function EmptyGuide({
  onStartIssueChat,
  data,
  hasFreshData,
  hideExternal = false,
}: {
  onStartIssueChat: () => void;
  data: MyIssuesResult | null;
  hasFreshData: boolean;
  hideExternal?: boolean;
}) {
  const { t } = useTranslation();
  // 这一轮还没查完(或数据来自落盘快照)时**整个标题不渲染**:引导正文与 CTA 无论有没有
  // issue 都成立,标题却是个结论。上一版在这里显示「暂时查不到你的 Issue」,于是有 35 条
  // 的用户先被告知查不到、再跳成列表 —— 比 loading 文案更糟,因为它是错的。
  // 标题从无到有是内容增加,不是形态替换。
  const trustable = hasFreshData && data ? canTrustEmptyList(data) : false;
  return (
    <div className="flex flex-col items-center gap-4 px-8 py-16 text-center">
      <div className="flex size-16 items-center justify-center rounded-full bg-sidebar-item-hover">
        <Bug size={28} className="text-sidebar-muted" strokeWidth={1.5} />
      </div>

      {hasFreshData ? (
        <h2 className="text-lg font-medium text-foreground">
          {t(trustable ? 'issueTracker.mine.emptyTitle' : 'issueTracker.mine.emptyTitleUnverified')}
        </h2>
      ) : null}

      <p className="max-w-md text-sm text-sidebar-muted">
        {t('issueAgent.redirect.descriptionBefore')}
        <IssueCommandButton onClick={onStartIssueChat} size="lg" />
        {t('issueAgent.redirect.descriptionAfter')}
      </p>

      {hideExternal ? null : (
      <button
        type="button"
        onClick={() => window.electronAPI.openExternal(GITHUB_ISSUES_URL)}
        className={cn(
          'mt-2 inline-flex h-9 items-center justify-center gap-1.5 rounded-full px-5',
          'text-sm font-medium transition-colors',
          'bg-foreground text-background hover:opacity-90',
        )}
      >
        {t('issueAgent.redirect.cta')}
        <ExternalLink size={14} />
      </button>
      )}
    </div>
  );
}
