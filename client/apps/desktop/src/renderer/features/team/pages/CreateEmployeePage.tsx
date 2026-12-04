/**
 * 新建数字员工（照 Multica create-agent 页）：不分「从空白开始」和「让 AI 起草」，一打开就是同一个页面：
 * 左边是 AI 起草的对话栏，右边是分区表单。对话栏还没开口时给没建完的草稿和三条示例，发出第一句就生成第一版草稿；
 * 表单随时可以手填，AI 每轮只改它认为该改的几项，表单里手改的内容下一句一起带给它。人改完再创建；
 * 两栏各有一行同高的栏头；底栏只在表单栏下面、垫卡片底色，主按钮实心在最右，按不了时左边写还缺什么；
 * 右缘给右下角的浮动对话钮让位（照 Multica pe-chat-launcher）。标题行是窗口拖拽区，返回按钮要挖 no-drag 才点得动。
 * 名称重名（输入时比对，或服务端仍报重名）时名称框标红、按不了创建，服务端报重名还会滚回名称框并聚焦；
 * 底栏只放中文报错，服务端原文放在 title 里。
 * 一打开就随机定一个预设头像，表单里预览的就是建好后的头像。
 * 列表和详情里的「复制」带 `?duplicate=<id>` 进来：表单按原员工预填（名称加「（副本）」，指令、Skills、访问设置照抄，
 * 环境变量和 MCP 配置不抄），左边对话栏照常可用；原员工不存在时给 404 页。
 * AI 起草是多轮的（照 Multica Agent Builder）：用表单里选的模型跑，第一句生成草稿后接着聊，AI 每轮只改它认为该改的几项（含模型、谁能用）；
 * 对话和草稿自动存在 Server（地址带 `?draft=`），没建完就离开，对话栏空着时会提示接着做。
 * 手动填的表单随手存在本机（按团队空间 + 用户），离开再回来还是刚才填的，创建成功才清掉。
 * 等 AI 回话时可以点「停止」：客户端立刻放弃这一轮（话还回输入框），并告诉 Server 把这一轮作废；等待中显示已用秒数。
 */
import { teamScrollBehavior } from '../components/motion';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState, type MutableRefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';

import { Button } from '@/components/ui/button';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { useAuth } from '@/contexts/AuthContext';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { decodeTeamError, teamApi } from '../api';
import { LoadFailed, SkeletonDetail } from '../components/LoadStates';
import { TeamPage } from '../components/TeamPage';
import { TeamBreadcrumb, type Crumb } from '../components/TeamBreadcrumb';
import { DraftChat } from '../employees/DraftChat';
import { EmployeeForm, employeeError, isNameTaken, type EmployeeError } from '../employees/EmployeeForm';
import {
  EMPTY_DRAFT,
  draftOf,
  concurrencyValid,
  draftPayload,
  employeeApi,
  identityTooLong,
  type DraftMessage,
  type DraftSession,
  type DraftSessionSummary,
  type EmployeeDraft,
  type TeamEmployee,
} from '../employees/types';
import { clearManualDraft, dropMissingSkills, loadManualDraft, saveManualDraft } from '../employees/manualDraft';
import { UnfinishedDrafts } from '../employees/UnfinishedDrafts';
import { sameName, useNameTaken, useSpaceMembers } from '../employees/useEmployees';
import { teamPath, useTeamSpaceId } from '../nav';
import { teamQueryClient } from '../query/client';
import { skillListOptions, squadDetailOptions } from '../query/pageQueries';

/** 把还没落盘的表单草稿存到 Server；失败不打扰，下一次改动会再存 */
function saveDraftNow(pending: MutableRefObject<{ id: string; draft: EmployeeDraft } | null>) {
  const p = pending.current;
  pending.current = null;
  if (p) employeeApi.saveDraftSession(p.id, p.draft).catch(() => undefined);
}

/** 一轮起草的编号：Server 靠它认出「用户已经点了停止」的那一轮 */
const newTurnId = () => `turn-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;

/** 复制：按原员工预填。环境变量、MCP 配置本来就不在 draftOf 里；「允许管理员工」新员工一律关 */
function duplicateDraft(src: TeamEmployee, suffix: string): EmployeeDraft {
  return { ...draftOf(src), name: `${src.name}${suffix}`, allow_manage_employees: undefined, skill_ids: src.skills.map((x) => x.id) };
}

export function CreateEmployeePage() {
  const { t } = useTranslation('teamEmployees');
  const spaceId = useTeamSpaceId();
  const navigate = useNavigate();
  const location = useLocation();
  const dialog = useOptionalConfirmDialog();
  const { dataOwnerId, user } = useAuth();
  const ownerId = dataOwnerId ?? user?.id ?? '';
  const members = useSpaceMembers(spaceId);
  const search = new URLSearchParams(location.search);
  // 地址里的 ?duplicate=<id>：复制模式，表单按原员工预填
  const duplicateId = search.get('duplicate');
  // 地址里的 ?draft=<id>：接着做没建完的 AI 草稿
  const draftParam = search.get('draft');
  // 从小队详情的「新建数字员工」进来时带 ?squad=：建好直接入队并回到小队（照 Multica Create Agent）
  const squadId = search.get('squad');
  const { t: tSquads } = useTranslation('teamSquads');
  const fromSquad = useQuery({ ...squadDetailOptions(spaceId, squadId ?? ''), enabled: Boolean(squadId) }, teamQueryClient).data;
  const [draft, setDraft] = useState<EmployeeDraft>(() => {
    // 手填的内容离开再回来还在；复制和接着做草稿时不用它
    const saved = duplicateId || draftParam ? null : loadManualDraft(spaceId, ownerId);
    return saved ?? EMPTY_DRAFT;
  });
  // 草稿（手填或 AI 草稿恢复）里的 skill 可能已被删：skill 目录一加载就对账一次（照 Multica）
  const skillsQ = useQuery(skillListOptions(spaceId), teamQueryClient);
  useEffect(() => {
    if (!skillsQ.data) return;
    const live = skillsQ.data.map((s) => s.id);
    setDraft((d) => dropMissingSkills(d, live));
  }, [skillsQ.data, draft.skill_ids]);
  const [busy, setBusy] = useState(false);
  /** 正在起草的那段对话：第一句发出去时在 Server 建出来，之后每句、每次手改都落到它名下 */
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [messages, setMessages] = useState<DraftMessage[]>([]);
  const [sending, setSending] = useState(false);
  /** 正在等回复的那句话：先显示在对话里 */
  const [pendingText, setPendingText] = useState('');
  /** 正在跑的那一轮起草：停止时按它放弃、通知 Server */
  const turnRef = useRef<{ id: string; stop: () => void } | null>(null);
  const [duplicate, setDuplicate] = useState<{
    source: TeamEmployee | null;
    state: 'loading' | 'ready' | 'missing' | 'failed';
    message: string;
  }>({ source: null, state: duplicateId ? 'loading' : 'ready', message: '' });
  const [chatError, setChatError] = useState('');
  const [unfinished, setUnfinished] = useState<DraftSessionSummary[]>([]);
  const pendingSave = useRef<{ id: string; draft: EmployeeDraft } | null>(null);
  const [error, setError] = useState<EmployeeError | null>(null);
  /** 服务端说重名的那个名字（本地列表里看不到的员工也可能撞名） */
  const [serverTaken, setServerTaken] = useState('');
  const nameRef = useRef<HTMLInputElement>(null);
  const nameTaken = useNameTaken(spaceId, draft.name) || (!!serverTaken && sameName(serverTaken, draft.name));
  const fail = (e: unknown) => setError(employeeError(t, e));

  const back = () => navigate(teamPath(spaceId, squadId ? `squads/${squadId}` : 'employees'));
  const patch = (p: Partial<EmployeeDraft>) => setDraft((d) => ({ ...d, ...p }));
  /** 地址里记着正在起草的是哪段，刷新、关掉再开都能接上 */
  const setDraftParam = (id: string | null) => {
    const q = new URLSearchParams(location.search);
    if (id) q.set('draft', id);
    else q.delete('draft');
    navigate({ pathname: location.pathname, search: q.toString() ? `?${q}` : '' }, { replace: true });
  };

  const resume = (s: DraftSession) => {
    setSessionId(s.id);
    setMessages(s.messages);
    setDraft((d) => ({ ...EMPTY_DRAFT, avatar: d.avatar, engine: s.engine, ...s.draft }));
  };

  const loadDuplicate = () => {
    if (!duplicateId) return () => undefined;
    let live = true;
    setDuplicate({ source: null, state: 'loading', message: '' });
    employeeApi.get(duplicateId).then(
      (src) => {
        if (!live) return;
        setDraft((d) => ({ ...duplicateDraft(src, t('create.duplicateSuffix')), avatar: d.avatar }));
        setDuplicate({ source: src, state: 'ready', message: '' });
      },
      (e) => {
        if (!live) return;
        const err = decodeTeamError(e);
        setDuplicate({ source: null, state: err.status === 404 ? 'missing' : 'failed', message: err.message });
      },
    );
    return () => {
      live = false;
    };
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在要复制的员工 id 变时取
  useEffect(loadDuplicate, [duplicateId]);

  /** 跑一轮起草：返回 null 表示用户点了停止（这一轮的结果丢掉，也不报错） */
  const runTurn = async <T,>(call: (turnId: string) => Promise<T>): Promise<T | null> => {
    const id = newTurnId();
    let stop: () => void = () => undefined;
    const stopped = new Promise<null>((resolve) => {
      stop = () => resolve(null);
    });
    turnRef.current = { id, stop };
    try {
      return await Promise.race([call(id), stopped]);
    } finally {
      if (turnRef.current?.id === id) turnRef.current = null;
    }
  };
  const stopTurn = () => {
    const turn = turnRef.current;
    if (!turn) return;
    turnRef.current = null;
    turn.stop();
    employeeApi.cancelDraft(spaceId, turn.id).catch(() => undefined);
  };

  // 离开页面时放弃还在等的那一轮，否则它回来后会 setState 并把用户拉回表单（stopTurn 每次渲染都是新的，ref 拿最新）
  const stopTurnRef = useRef(stopTurn);
  stopTurnRef.current = stopTurn;
  useEffect(() => () => stopTurnRef.current(), []);

  // 对话栏空着时列出没建完的草稿；开了对话或丢弃之后刷新一次
  useEffect(() => {
    employeeApi.draftSessions(spaceId).then(setUnfinished, () => setUnfinished([]));
  }, [spaceId, sessionId]);
  useEffect(() => {
    if (!draftParam || draftParam === sessionId) return;
    let live = true;
    employeeApi.getDraftSession(draftParam).then(
      (s) => live && resume(s),
      () => live && setDraftParam(null),
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在地址里的草稿 id 变时接
  }, [draftParam]);

  // 表单里手改的内容停手 0.8 秒存一次，离开页面时把没存的补上
  useEffect(() => {
    if (!sessionId || sending) return;
    pendingSave.current = { id: sessionId, draft };
    const timer = setTimeout(() => saveDraftNow(pendingSave), 800);
    return () => clearTimeout(timer);
  }, [draft, sessionId, sending]);
  useEffect(() => () => saveDraftNow(pendingSave), []);
  // 手填的表单（没有对话、不是复制、不是接着做草稿）每改一下就存本机
  useEffect(() => {
    if (!sessionId && !duplicateId && !draftParam) saveManualDraft(spaceId, ownerId, draft);
  }, [draft, sessionId, duplicateId, draftParam, spaceId, ownerId]);

  /** 发一句：没有对话时这句就是第一句，生成第一版草稿并开出这段对话；表单里已填的内容一起带给它 */
  const sendChat = async (message: string) => {
    // 起草就用表单里选的模型跑；目录还没取回来时先不发
    if (!draft.model) {
      setChatError(t('create.chat.needModel'));
      return false;
    }
    setSending(true);
    setPendingText(message);
    setChatError('');
    try {
      const out = await runTurn((turn_id) =>
        employeeApi.draft(spaceId, {
          message,
          engine: draft.engine,
          model: draft.model,
          session_id: sessionId ?? undefined,
          draft,
          turn_id,
        }),
      );
      if (!out) return false;
      if (!sessionId) {
        setSessionId(out.session_id);
        setDraftParam(out.session_id);
      }
      setMessages(out.messages);
      setDraft((d) => ({ ...d, ...out.patch }));
      return true;
    } catch (e) {
      setChatError(employeeError(t, e).text);
      return false;
    } finally {
      setSending(false);
      setPendingText('');
    }
  };

  const discard = async () => {
    if (!sessionId) return;
    const ok =
      !dialog ||
      (await dialog.confirm({
        title: t('create.chat.discardTitle'),
        description: t('create.chat.discardBody'),
        confirmText: t('create.chat.discard'),
        confirmVariant: 'destructive',
      }));
    if (!ok) return;
    pendingSave.current = null;
    await employeeApi.discardDraftSession(sessionId).catch(() => undefined);
    setSessionId(null);
    setMessages([]);
    setChatError('');
    setDraft((d) => ({ ...EMPTY_DRAFT, avatar: d.avatar }));
    setDraftParam(null);
  };

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      const saved = await employeeApi.create(spaceId, draftPayload(draft));
      clearManualDraft(spaceId, ownerId);
      if (sessionId) {
        // 建好了，这段起草就不再算没建完
        pendingSave.current = null;
        await employeeApi.discardDraftSession(sessionId).catch(() => undefined);
      }
      if (squadId) {
        try {
          await teamApi.post(`/team/v1/squads/${encodeURIComponent(squadId)}/members`, { member_type: 'employee', member_id: saved.id, role: '' });
        } catch (e) {
          toast.error(t('create.squadJoinFailed', { error: decodeTeamError(e).message }));
        }
        navigate(teamPath(spaceId, `squads/${squadId}`), { replace: true });
        return;
      }
      navigate(teamPath(spaceId, `employees/${saved.id}`), { replace: true });
    } catch (e) {
      setBusy(false);
      if (!isNameTaken(e)) return fail(e);
      setServerTaken(draft.name.trim());
      nameRef.current?.scrollIntoView({ block: 'center', behavior: teamScrollBehavior() });
      nameRef.current?.focus({ preventScroll: true });
    }
  };

  const duplicating = !!duplicateId;
  const missingName = !draft.name.trim();
  const missingAvatar = !draft.avatar;
  const missingModel = !draft.model;
  const overLimit = identityTooLong(draft) || !concurrencyValid(draft.max_concurrent);
  const blocked = missingName || missingAvatar || nameTaken || overLimit || missingModel;

  // 从小队进来：小队 › 小队名 › 新建数字员工（小队名取小队详情的缓存，没取到先只给「小队」）
  const crumbs: Crumb[] = squadId
    ? [
        { label: tSquads('page.title'), to: teamPath(spaceId, 'squads') },
        ...(fromSquad ? [{ label: fromSquad.name, to: teamPath(spaceId, `squads/${squadId}`), truncate: fromSquad.name }] : []),
      ]
    : [{ label: t('title'), to: teamPath(spaceId, 'employees') }];
  const pageTitle = (
    <TeamBreadcrumb
      segments={crumbs}
      leaf={<span className="truncate">{duplicate.source ? t('create.duplicateTitle', { name: duplicate.source.name }) : t('create.title')}</span>}
    />
  );

  // 复制：原员工还没取回来 / 不存在 / 取失败，先不画表单
  if (duplicating && duplicate.state !== 'ready') {
    const backToList = (
      <Button size="sm" compact tone="quiet" onClick={back}>
        {t('detail.backToList')}
      </Button>
    );
    return (
      <TeamPage title={pageTitle}>
        {duplicate.state === 'loading' ? (
          <SkeletonDetail />
        ) : duplicate.state === 'missing' ? (
          <LoadFailed title={t('detail.notFoundTitle')} message={t('detail.notFound')}>
            {backToList}
          </LoadFailed>
        ) : (
          <LoadFailed title={t('detail.loadFailedTitle')} message={duplicate.message || t('detail.loadFailedDefault')} onRetry={loadDuplicate}>
            {backToList}
          </LoadFailed>
        )}
      </TeamPage>
    );
  }

  return (
    <TeamPage title={pageTitle}>
      <div className="flex h-full min-h-0">
        <DraftChat
          messages={messages}
          sending={sending}
          pending={pendingText}
          error={chatError}
          onSend={sendChat}
          onStop={stopTurn}
          onDiscard={sessionId ? () => void discard() : undefined}
          prelude={<UnfinishedDrafts sessions={unfinished} onResume={setDraftParam} />}
        />
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex h-12 shrink-0 items-center border-b border-[var(--settings-theme-card-border)] px-6">
            <h2 className="text-14 font-semibold text-[var(--settings-section-title)]">{t('create.formTitle')}</h2>
          </div>
          <div className="min-h-0 flex-1 overflow-auto">
            <div className="mx-auto max-w-3xl px-6 py-6">
              {duplicating && (
                <p role="note" className="mb-4 rounded-lg bg-[var(--surface-chip)] px-3 py-2 text-13 text-[var(--text-secondary)]">
                  {t('create.duplicateNotice')}
                </p>
              )}
              <EmployeeForm spaceId={spaceId} value={draft} members={members} nameTaken={nameTaken} nameRef={nameRef} pickAvatar onChange={patch} />
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2 border-t border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)] py-3 pl-6 pr-[calc(1.5rem+var(--chat-launcher-clearance,0px))]">
            <div className="min-w-0 flex-1">
              {error ? (
                <p role="alert" className="truncate text-sm text-[var(--error-fg)]" title={error.raw}>
                  {error.text}
                </p>
              ) : (
                blocked && (
                  <span className={cn('text-12', (nameTaken && !missingName) || (overLimit && !missingName && !nameTaken) ? 'text-[var(--error-fg)]' : 'text-[var(--text-secondary)]')}>
                    {missingName
                      ? t('create.needName')
                      : nameTaken
                        ? t('create.nameTaken')
                        : overLimit
                          ? t('create.fixLimits')
                          : missingAvatar
                          ? t('create.needAvatar')
                          : t('create.needModel')}
                  </span>
                )
              )}
            </div>
            <Button variant="secondary" size="md" compact onClick={back} disabled={busy}>
              {t('common.cancel')}
            </Button>
            <Button variant="cta" size="md" compact onClick={() => void create()} disabled={blocked || busy} loading={busy}>
              {t('create.submit')}
            </Button>
          </div>
        </div>
      </div>
    </TeamPage>
  );
}
