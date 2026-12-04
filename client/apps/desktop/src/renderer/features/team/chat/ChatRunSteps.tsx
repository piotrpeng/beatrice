/**
 * 一轮回复的过程，用 Solo 会话同一个「已工作 Ns ›」工作组（WorkGroupBlock）就地展开（Multica「N steps」）：
 * 运行中钉在输入框正上方的状态行（{@link LiveStatus}）：员工名 ⟳ 文案 · 12s，文案跟引擎状态走（和 Solo 运行状态条同一套译法），转圈常在、秒数每秒跳；
 * 结束后折叠在回复上方，点开才去取这一轮的执行记录；失败的一轮展开后只列步骤，报错只在下面的失败卡片里出现一次。
 * 「查看详情」只在跑完后出现（展开「已工作」最下面），打开执行记录弹窗（筛选、时间轴、复制全部）；运行中照 Multica 状态行不放入口。
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';

import { BrandOrbit } from '@/components/branding/BrandOrbit';
import { localizeAgentStatus } from '@/features/cc-agent/lib/localizeAgentStatus';
import { WorkGroupBlock, type WorkGroupChild } from '@/components/chat/WorkGroupBlock';
import { Spinner } from '@/components/ui/spinner';
import type { ChatMessage as MakerMessage } from '@/lib/makerChatStore';

import { ShimmerText } from '../components/motion';
import { ActorFace } from '../avatar/ActorAvatar';
import { buildTranscript, summarizeTeamResult, type TranscriptItem } from '../issues/detail/ExecutionLog';
import { useRunMessages } from '../issues/detail/runMessages';
import { TeamMarkdown } from '../issues/mentions';
import { pickStage, type ChatPending } from './model';

const blockId = (runId: string) => `team-chat-run:${runId}`;
const norm = (s: string | null | undefined) => (s ?? '').trim();

/** 回复正文和 Solo 一样 15px / 1.6 行高 */
export function ReplyMarkdown({ content }: { content: string }) {
  return (
    <div className="min-w-0 [&>div]:text-15 [&>div]:leading-[1.6]">
      <TeamMarkdown content={content} />
    </div>
  );
}

/** 执行记录事件 → 工作组子项：相邻的工具合成一段，思考一行，中间说的话、报错原样放。 */
function workChildren(items: TranscriptItem[], runId: string, running: boolean, t: TFunction): WorkGroupChild[] {
  const out: WorkGroupChild[] = [];
  for (const item of items) {
    const clientId = `${blockId(runId)}:${item.seq}`;
    if (item.kind === 'tool') {
      const message = { clientId, role: 'tool_use', content: '', toolName: item.toolName, toolInput: item.input } as MakerMessage;
      let group = out.at(-1);
      if (group?.kind !== 'tools') {
        group = { kind: 'tools', key: clientId, toolCalls: [], resultMap: new Map(), settledIds: new Set() };
        out.push(group);
      }
      group.toolCalls.push(message);
      if (item.output != null) group.resultMap.set(clientId, item.team ? summarizeTeamResult(item.output, t) : item.output);
      if (item.output != null || !running) group.settledIds.add(clientId);
    } else if (item.kind === 'thinking') {
      out.push({ kind: 'thinking', key: clientId, message: { clientId, role: 'thinking', content: item.content ?? '' } as MakerMessage });
    } else {
      const content = item.content ?? '';
      out.push({
        kind: 'rendered',
        key: clientId,
        renderNode: () =>
          item.kind === 'error' ? (
            <p className="whitespace-pre-wrap break-words text-sm text-[var(--error-fg)]">{content}</p>
          ) : (
            <ReplyMarkdown content={content} />
          ),
      });
    }
  }
  return out;
}

function Note({ children, onMount }: { children: ReactNode; onMount?: () => void }) {
  useEffect(() => onMount?.(), [onMount]);
  return <div className="flex items-center gap-1.5 px-2 py-1 text-13 text-[var(--text-tertiary)]">{children}</div>;
}

/** 结束了的一轮：回复上方的「已工作 Ns ›」，展开时才取执行记录（回复正文、失败时的报错不再重复列出）。 */
export function ReplySteps({
  runId,
  durationMs,
  reply,
  failed = false,
  onDetails,
}: {
  runId: string;
  durationMs?: number;
  reply: string;
  /** 这一轮失败了：报错在失败卡片里，展开区不再列 */
  failed?: boolean;
  onDetails: (runId: string) => void;
}) {
  const { t } = useTranslation('teamRuns');
  const { t: tc } = useTranslation('teamChat');
  // 展开（「加载中」那行挂上）时才取这一轮的消息，和任务页、执行记录弹窗读同一份缓存
  const [wanted, setWanted] = useState(false);
  const { messages, load: state, reload } = useRunMessages(runId, wanted);
  const load = useCallback(() => setWanted(true), []);
  const items = useMemo<TranscriptItem[] | null>(() => {
    if (state === 'error') return [];
    if (state !== 'done') return null;
    return buildTranscript(messages, null, t).filter((i) => !(i.kind === 'text' && norm(i.content) === norm(reply)) && !(failed && i.kind === 'error'));
  }, [state, messages, t, reply, failed]);
  const children = useMemo<WorkGroupChild[]>(() => {
    if (items === null) {
      return [{ kind: 'rendered', key: 'loading', renderNode: () => <Note onMount={load}><Spinner size={12} />{tc('steps.loading')}</Note> }];
    }
    const details: WorkGroupChild = {
      kind: 'rendered',
      key: 'details',
      renderNode: () => (
        <button type="button" className="self-start px-2 text-13 text-[var(--text-tertiary)] hover:text-[var(--text-secondary)]" onClick={() => onDetails(runId)}>
          {tc('steps.details')}
        </button>
      ),
    };
    if (state === 'error') {
      return [
        {
          kind: 'rendered',
          key: 'failed',
          renderNode: () => (
            <Note>
              {tc('steps.failed')}
              <button type="button" className="text-[var(--text-secondary)] hover:text-[var(--text-primary)]" onClick={reload}>
                {tc('steps.retry')}
              </button>
            </Note>
          ),
        },
        details,
      ];
    }
    if (!items.length) return [{ kind: 'rendered', key: 'none', renderNode: () => <Note>{tc('steps.none')}</Note> }, details];
    return [...workChildren(items, runId, false, t), details];
  }, [items, state, reload, load, onDetails, runId, t, tc]);
  return <WorkGroupBlock blockId={blockId(runId)} durationMs={durationMs} childItems={children} />;
}

/** 发出后已经等了几秒，每秒走一次 */
function useWaitedSeconds(since: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const h = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(h);
  }, []);
  return Math.max(0, Math.floor((now - since) / 1000));
}

/** 正在跑的一轮的状态行，钉在输入框正上方（消息再短也不飘到顶上）：转圈、员工名、当前阶段、实时秒数。 */
export function LiveStatus({
  pending,
  agentStatus,
  name,
  employeeId,
}: {
  pending: ChatPending;
  /** 引擎当前状态（同 Solo 的 agentStatus.status，只在这一轮真的在跑时传）；没有就是还没开始 */
  agentStatus: string | null;
  name: string;
  employeeId: string | undefined;
}) {
  const { t: tc } = useTranslation('teamChat');
  const { t } = useTranslation();
  const stage = pickStage(pending.status, agentStatus);
  const [mountedAt] = useState(() => Date.now());
  const queuedAt = Date.parse(pending.created_at ?? pending.started_at ?? '');
  // 服务端时钟比本机快时 created_at 在「未来」，秒数会一直停在 0：取不晚于打开时的那个
  const waited = useWaitedSeconds(Number.isNaN(queuedAt) ? mountedAt : Math.min(queuedAt, mountedAt));
  return (
    <div role="status" aria-label={tc('status.label')} className="mb-2">
      {/* 和 Solo 工作组标题同为 14px 次要文字：转圈一直在，员工名、阶段、实时秒数 */}
      <div className="flex min-w-0 items-center gap-1.5 text-14 text-[var(--text-secondary)]">
        {name && (
          <>
            <ActorFace type="employee" id={employeeId} name={name} size="sm" />
            <span className="min-w-0 max-w-[200px] truncate font-medium text-[var(--text-primary)]" title={name}>
              {name}
            </span>
          </>
        )}
        <BrandOrbit active={stage !== 'waiting'} size={18} />
        <span data-stage={stage} className="shrink-0">
          <ShimmerText active={stage !== 'waiting'}>
            {stage === 'queued' && pending.wait_reason === 'node_busy'
              ? tc('stage.nodeBusy')
              : stage === 'queued' && pending.wait_reason === 'employee_busy'
                ? tc('stage.employeeBusy')
                : stage === 'agent' && agentStatus
                ? localizeAgentStatus(agentStatus, t)
                : tc(`stage.${stage}`) + (stage === 'waiting' && pending.wait_reason ? ` · ${pending.wait_reason}` : '')}
          </ShimmerText>
        </span>
        <span className="shrink-0 tabular-nums" data-waited>
          · {waited}s
        </span>
      </div>
    </div>
  );
}
