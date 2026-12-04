// Modified by the Kwork project.
import type { TFunction } from 'i18next';
import { formatSessionDuration } from '@/lib/sessionDurationFormat';
import { Fragment, useEffect, useMemo, useCallback, useState } from 'react';
import {
  AlertCircle,
  Bot,
  CheckCircle2,
  CircleStop,
  LoaderCircle,
  Square,
  SquareTerminal,
  Workflow,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  deriveAgentTaskStatus,
  type AgentTaskStatus,
  type AgentTaskTerminalStatus,
} from '@cindy/maker-shared/agent-task';
import { summarizeShellCommand } from '@cindy/maker-shared/command-display';

import { Spinner } from '@/components/ui/spinner';
import type { AgentTaskUpdate, ChatMessage } from '@/hooks/useCCAgentChat';
import { getWorkflowProgressFor, isRemoteSessionSticky } from '@/lib/makerTransport';
import { openBackgroundTasksTab } from '@/features/right-sidebar/lib/openBackgroundTasksTab';
import { openSubagentsTab } from '@/features/right-sidebar/lib/openSubagentsTab';
import {
  extractBashTaskLaunch,
  extractWorkflowTaskId,
} from '@/features/right-sidebar/plugins/background-tasks/listSessionTasks';
import { WorkflowAgentStrip } from '@/features/right-sidebar/plugins/background-tasks/WorkflowAgentStrip';
import {
  fileStatusToTaskStatus,
  workflowAgentVisualState,
} from '@/features/right-sidebar/plugins/background-tasks/workflowProgressModel';
import { useSidebarPanelReachable } from '@/features/cc-agent/embeddedSessionNavigation';
import { cn } from '@/lib/utils';
import { formatModelShortLabel } from '@/lib/modelShortLabel';
import { formatCompactTokens } from '@/lib/usageFormat';
import { CODEX_SUBAGENT_EFFORTS } from '../../../shared/subagentModelSettings';
import {
  agentTaskProvider,
  backgroundBashResultIsLaunchReceipt,
  isClaudeSubagentToolName,
  isSubagentResultError,
  subagentCardTitle,
  subagentSpawnReceiptName,
  subagentSpawnResultIndicatesRunning,
} from '@cindy/maker-shared/agent-task';

// 徽标可显示的思考强度档:协议全部合法档(效果词表 effortLevels 四语齐)。
const EFFORT_BADGE_LEVELS = new Set<string>(['minimal', ...CODEX_SUBAGENT_EFFORTS]);

interface AgentTaskCardProps {
  renderItemKey?: string;
  toolCall?: ChatMessage;
  update?: AgentTaskUpdate;
  result?: string;
  persistedStatus?: AgentTaskTerminalStatus;
  /** Host `subagent_runs` status for this call; see deriveAgentTaskStatus. */
  durableStatus?: AgentTaskStatus;
  /**
   * subagent-model-chip: 子代理实际跑的模型 raw id,由 MessageStream 用
   * parentToolUseId→model 映射(从子消息 agentMeta 反查)解析后传入,作为
   * 历史重载(此时 update 为空)时的兜底来源。实时态优先用 update.model。
   */
  subagentModel?: string;
  /**
   * 当前会话 id。workflow 卡用于打开右栏后台任务面板并定位详情;stop 按钮
   * 定位任务也依赖它。
   */
  sessionId?: string;
}

function readInputString(input: unknown, keys: string[]): string | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const obj = input as Record<string, unknown>;
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

function readInputStringArray(input: unknown, key: string): string[] {
  if (!input || typeof input !== 'object') return [];
  const value = (input as Record<string, unknown>)[key];
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.length > 0);
}

function compactText(text: string | undefined, max = 260): string | undefined {
  if (!text) return undefined;
  const oneLine = text.replace(/\s+/g, ' ').trim();
  if (oneLine.length <= max) return oneLine;
  return `${oneLine.slice(0, max - 1)}…`;
}

function formatDuration(ms: number | undefined, t?: TFunction): string | undefined {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return undefined;
  if (ms < 1000) return `${ms}ms`;
  return formatSessionDuration(ms, t);
}

const HEADER_CLASS = 'flex min-w-0 flex-1 items-start gap-2 text-left';

function statusIcon(status: AgentTaskUpdate['status']) {
  if (status === 'completed') return CheckCircle2;
  if (status === 'failed') return AlertCircle;
  if (status === 'stopped') return CircleStop;
  return LoaderCircle;
}

/**
 * workflow 历史卡文件终态读取的模块级共享(key = sessionId+taskId):历史会话
 * 可能同屏多张卡,各读一遍会把 main 侧跨目录扫描放大 N 倍。终态文件不可变,
 * 正结果永久有效;负结果(读不到)同样缓存 —— 历史卡的文件早已定型,与面板
 * 补读的 per-task 记忆同口径,不轮询不重试。
 */
const historyFileStatusCache = new Map<
  string,
  Promise<'completed' | 'failed' | 'stopped' | null>
>();

function readHistoryFileStatus(
  sessionId: string,
  taskId: string,
): Promise<'completed' | 'failed' | 'stopped' | null> {
  const key = `${sessionId} ${taskId}`;
  let pending = historyFileStatusCache.get(key);
  if (!pending) {
    pending = getWorkflowProgressFor(sessionId, taskId)
      .then((progress) => {
        const mapped = fileStatusToTaskStatus(progress?.status);
        // 只缓存终态:null(文件缺失/未收口)可能是终态通知先于落盘的窄窗口,
        // 永久缓存会把这张卡钉死在推导状态 —— 让下次挂载重读。
        if (mapped === null) historyFileStatusCache.delete(key);
        return mapped;
      })
      .catch(() => {
        historyFileStatusCache.delete(key);
        return null;
      });
    historyFileStatusCache.set(key, pending);
  }
  return pending;
}

export function AgentTaskCard({
  renderItemKey,
  toolCall,
  update,
  result,
  persistedStatus,
  durableStatus,
  subagentModel,
  sessionId,
}: AgentTaskCardProps) {
  const { t } = useTranslation();
  // subagent-model-chip: 子代理模型 —— 实时态优先 update.model(progress 事件
  // 带),历史重载(update 缺省)回退到从子消息反查的 subagentModel;两者皆无时
  // 再回退 spawn 参数里显式指定的 model(codex collab 卡,translator 透传
  // item.model)。`model: null` 是实时聚合卡的显式清除指令,不能再落到历史/输入兜底,
  // 否则多 receiver 模型冲突时旧徽标会被重新显示。V1 多 receiver 的实时聚合结论
  // 不落库;重载后既无法证明所有 receiver 都已上报、也无法证明模型一致,所以历史态
  // 同样不从首条子消息或 spawn 参数猜回单一徽标。默认继承主模型时 spawn 无 model
  // 字段——不猜继承值,不渲染。
  const receiverThreadIds = readInputStringArray(toolCall?.toolInput, 'receiverThreadIds');
  const ambiguousMultiReceiverHistory =
    !update && toolCall?.toolName?.startsWith('collab:') === true && receiverThreadIds.length > 1;
  const modelLabel = formatModelShortLabel(
    update?.model === null
      ? undefined
      : update?.model ?? (ambiguousMultiReceiverHistory
        ? undefined
        : subagentModel ?? readInputString(toolCall?.toolInput, ['model'])),
  );
  // codex spawn 可为子代理显式指定思考强度(translator 透传 reasoningEffort);
  // 已知档位才走 effortLevels 词表,未知值不显示。CC 无此参数,行为不变。
  // 显示集合含 minimal:设置页白名单(CODEX_SUBAGENT_EFFORTS)刻意不含它,但
  // seed/glm 系模型的 spawn 参数可显式给 minimal(协议合法档),徽标不静默降级。
  const effortRaw = readInputString(toolCall?.toolInput, ['reasoningEffort']);
  const effortLabel =
    effortRaw && EFFORT_BADGE_LEVELS.has(effortRaw) ? t(`effortLevels.${effortRaw}`) : undefined;
  const chipLabel = [modelLabel, effortLabel].filter(Boolean).join(' · ');

  // workflow-card: Workflow 工具在父会话事件流里是单个 local_workflow 任务(内部子 agent
  // 不发独立 task 事件,只有 workflow 级聚合进度)。按 taskType / toolName 识别:标题优先取
  // workflowName、头像换 Workflow 图标、provider 标签显示 "Workflow"。
  const isWorkflow = update?.taskType === 'local_workflow' || toolCall?.toolName === 'Workflow';
  // 历史重载(update 清空)从 tool_result 文本恢复任务 id —— 与面板
  // listSessionTasks 同一提取实现,保证 focusTaskId 两边配得上。
  const workflowTaskId = update?.taskId ?? (isWorkflow ? extractWorkflowTaskId(result) : undefined);

  // workflow 历史卡的状态真相:tool_result 只是启动回执(失败也存在),拿它断言
  // completed 会给 failed/stopped 涂绿,与面板列表行(已做文件修正)同屏矛盾。
  // 读一次 wf 文件终态覆盖(与面板同源);读不到(SSH 等声明过的降级边界)保持推导。
  const [historyFileStatus, setHistoryFileStatus] = useState<
    'completed' | 'failed' | 'stopped' | null
  >(null);
  useEffect(() => {
    if (!isWorkflow || update?.status || !sessionId || !workflowTaskId) return;
    let disposed = false;
    try {
      // 经模块级缓存共享:同屏多张历史卡同 taskId 只读一次(见 readHistoryFileStatus)。
      void readHistoryFileStatus(sessionId, workflowTaskId).then((mapped) => {
        if (disposed) return;
        if (mapped) setHistoryFileStatus(mapped);
      });
    } catch {
      // 静默:transport 不可用(极端环境)同样保持推导状态。
    }
    return () => {
      disposed = true;
    };
  }, [isWorkflow, update?.status, sessionId, workflowTaskId]);

  // bash-task-card: 后台 Bash(run_in_background)与子 Agent 共用本卡,但视觉上
  // 是「后台命令」—— 终端图标 + shell provider 标签,避免用户把跑测试的 bash
  // 误读成一个子 Agent。
  const isBash = update?.taskType === 'local_bash';
  const AvatarIcon = isWorkflow ? Workflow : isBash ? SquareTerminal : Bot;
  // provider 推断与 maker-shared 的 buildAgentTaskCardModel 共用同一实现(裸 `subagent`
  // 是 pi 扩展注册的工具名);历史回放没有 live update 时也不会把 pi 卡标成 Claude。
  // 先于状态和标题算:失败判定和 Codex 的标题短名归一化都要先知道 provider。
  const provider = agentTaskProvider(toolCall?.toolName, update?.provider);
  // `<tool_use_error>` 是 Claude SDK 协议级标记,只对 Claude 子任务(Agent/Task)的
  // 结果有意义。后台 Bash、PI subagent 与 Codex `collab:*` 的成功产物可能合法地以
  // 该前缀开头,无条件判定会把成功任务误标成 failed。工具名已知时按工具名收窄,
  // 只有历史回放(update 卡无 toolCall)才退回 provider 判定。
  const claudeProtocolResult =
    !isWorkflow
    && !isBash
    && (toolCall?.toolName !== undefined
      ? isClaudeSubagentToolName(toolCall.toolName)
      : provider === 'claude-code');
  const status = isWorkflow
    ? (update?.status ?? historyFileStatus ?? (result ? 'completed' : 'running'))
    : deriveAgentTaskStatus(update?.status, result, {
        persistedStatus,
        durableStatus,
        resultIsLaunchReceipt:
          subagentSpawnReceiptName(toolCall?.toolName, toolCall?.toolInput, result) !== undefined
          || subagentSpawnResultIndicatesRunning(toolCall?.toolName, result)
          || backgroundBashResultIsLaunchReceipt(toolCall?.toolName, result),
        resultIsError: claudeProtocolResult && isSubagentResultError(result),
      });
  const StatusIcon = statusIcon(status);
  const statusText = t(`chat.agentTask.status.${status}`);
  const statusIconClassName = cn(
    'text-[var(--text-secondary)]',
    status === 'failed' && 'text-[var(--error-fg)]',
  );
  // 标题链与 maker-shared 的 buildAgentTaskCardModel 共用一份(subagentCardTitle):
  // Codex 优先用它的代号(agentName),取不到才退到 agentPath 的展示形;V1 的工具名
  // 读不出名字时继续退到 prompt。命名规则散在三处会漂移,所以判据收在 shared。
  const title = compactText(
    isWorkflow
      ? (update?.workflowName
        ?? update?.title
        ?? readInputString(toolCall?.toolInput, ['description', 'task', 'name'])
        ?? readInputString(toolCall?.toolInput, ['prompt']))
      : isBash
        ? (readInputString(toolCall?.toolInput, ['description'])
          ?? summarizeShellCommand(update?.title ?? readInputString(toolCall?.toolInput, ['command']) ?? ''))
        : subagentCardTitle({
          provider,
          agentName: update?.agentName,
          updateTitle: update?.title,
          description: readInputString(toolCall?.toolInput, ['description', 'task', 'name']),
          prompt: readInputString(toolCall?.toolInput, ['prompt']),
        }) ?? undefined,
    96,
  ) ?? t(isWorkflow ? 'chat.agentTask.provider.workflow' : 'chat.agentTask.emptyTitle');
  const isSubagentCard = !isWorkflow && !isBash;
  const duration = formatDuration(update?.usage?.durationMs, t);
  const providerLabel = isWorkflow
    ? t('chat.agentTask.provider.workflow')
    : isBash
      ? t('chat.agentTask.provider.shell')
      : provider === 'codex'
        ? t('chat.agentTask.provider.codex')
        : provider === 'pi'
          ? t('chat.agentTask.provider.pi')
          : t('chat.agentTask.provider.claude');

  // 停止按钮:running + 本会话可定位 + 支持单停的引擎(claude-code 后台任务 / codex
  // 子代理)。点击后交给 main 的 stopAgentTask;成功与否都由 task_notification 事件流收口
  // (状态翻 stopped → 按钮自然消失),这里只管在飞态防连点。失败静默恢复 ——
  // 任务恰好自然结束时 stop 是幂等成功,真失败(不支持等)保持 running 状态可重试。
  const [stopping, setStopping] = useState(false);
  const canStop =
    status === 'running' &&
    Boolean(sessionId) &&
    Boolean(update?.taskId) &&
    (update?.provider === 'claude-code' || update?.provider === 'codex') &&
    // device-link 镜像会话:session 活在被控端,本地 stopAgentTask 会假成功 —— 不给
    // 按钮。粘滞判定:relay 瞬断清空注册表的窗口内不误判为本机(与面板同口径)。
    !(sessionId && isRemoteSessionSticky(sessionId));
  const handleStop = useCallback(() => {
    const api = window.electronAPI?.maker;
    if (!sessionId || !update?.taskId || !api?.stopAgentTask) return;
    setStopping(true);
    void api
      .stopAgentTask(sessionId, update.taskId)
      .catch(() => {
        // 静默:失败时卡片仍显示 running,用户可重试;不弹打断式错误。
      })
      .finally(() => setStopping(false));
  }, [sessionId, update?.taskId]);

  // 整卡 = 右栏入口:workflow / 后台命令卡打开「后台任务」面板,子 Agent 卡打开子代理页,
  // 都定位到本次运行。卡片本身不再就地展开 —— 详情只在右栏看。
  //
  // panelReachable:内嵌宿主(协同 worker 面板 / workdir-browse 窄 rail / Orca
  // split)里右栏显示的是别的会话(或压根没在场),往本会话 bucket 写 tab 用户看
  // 不到 —— 那里卡片只展示、不可点,不做「点了没反应」的假入口。
  const bashTaskId = update?.taskId ?? (isBash ? extractBashTaskLaunch(result).taskId : undefined);
  // 子 Agent 卡的 focusRunId 接受任一稳定别名:实时态用 taskId,历史重载回退
  // toolUseId(两者都在别名索引里)。
  const subagentFocusId = update?.taskId ?? toolCall?.toolUseId;
  const panelReachable = useSidebarPanelReachable(sessionId);
  const backgroundTaskId = isWorkflow ? workflowTaskId : isBash ? bashTaskId : undefined;
  const canOpenPanel =
    panelReachable && Boolean(sessionId) && Boolean(isSubagentCard ? subagentFocusId : backgroundTaskId);
  const openPanel = useCallback(() => {
    if (!sessionId) return;
    if (isSubagentCard) {
      if (subagentFocusId) void openSubagentsTab(sessionId, { focusRunId: subagentFocusId, focusProvider: provider });
    } else if (backgroundTaskId) {
      void openBackgroundTasksTab(sessionId, { focusTaskId: backgroundTaskId });
    }
  }, [backgroundTaskId, isSubagentCard, provider, sessionId, subagentFocusId]);

  // workflow 摘要行:当前运行中 agent 的 phaseTitle + 已收口/总数。收口判定走
  // workflowAgentVisualState 归一(与方块条 / 面板同一词表源,done 与 failed 都算收口)。
  const workflowSummary = useMemo(() => {
    if (!isWorkflow) return null;
    const entries = update?.workflowProgress;
    if (!entries || entries.length === 0) return null;
    let total = 0;
    let done = 0;
    let phase: string | undefined;
    for (const entry of entries) {
      if (entry.type !== 'workflow_agent') continue;
      total += 1;
      const visual = workflowAgentVisualState(entry.state);
      if (visual === 'done' || visual === 'failed') {
        done += 1;
      } else if (visual === 'running' && entry.phaseTitle) {
        phase = entry.phaseTitle;
      }
    }
    return total > 0 ? { phase, done, total } : null;
  }, [isWorkflow, update?.workflowProgress]);

  // 方块条数据:workflow_agent 条目按 spawn 顺序透传(state/label)。
  const workflowAgentCells = useMemo(() => {
    if (!isWorkflow) return [];
    return (update?.workflowProgress ?? [])
      .filter((entry) => entry.type === 'workflow_agent')
      .map((entry) => ({
        ...(entry.state !== undefined ? { state: entry.state } : {}),
        ...(entry.label !== undefined ? { label: entry.label } : {}),
      }));
  }, [isWorkflow, update?.workflowProgress]);

  const meta = useMemo(() => {
    const parts: Array<{ key: string; text: string }> = [
      { key: 'provider', text: providerLabel },
    ];
    if (typeof update?.usage?.totalTokens === 'number') {
      parts.push({
        key: 'tokens',
        text: t('chat.agentTask.tokens', { count: formatCompactTokens(update.usage.totalTokens) }),
      });
    }
    if (typeof update?.usage?.toolUses === 'number') {
      parts.push({ key: 'toolUses', text: t('chat.agentTask.toolUses', { count: update.usage.toolUses }) });
    }
    if (duration) parts.push({ key: 'duration', text: duration });
    return parts;
  }, [duration, providerLabel, t, update?.usage?.totalTokens, update?.usage?.toolUses]);

  const headerBody = (
    <>
      <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[var(--surface-chip)] text-[var(--text-secondary)]">
        <AvatarIcon size={14} aria-hidden="true" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-2">
          {isSubagentCard && <span className="shrink-0 text-11 text-[var(--text-secondary)]">{t('rightSidebar.tabs.kinds.subagents')}</span>}
          <span className="min-w-0 flex-1 truncate text-14 font-medium leading-[1.428571] text-[var(--text-primary)]">
            {title}
          </span>
        </span>
        <span className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-12 leading-[1.333333] text-[var(--text-tertiary)]">
          {meta.map((part) => (
            <Fragment key={part.key}>
              <span>{part.text}</span>
              {/* subagent-model-chip: 模型(codex 卡可另含思考强度)chip 紧跟在
                  provider 之后,与 meta 文本同处第二行。 */}
              {part.key === 'provider' && chipLabel && (
                <span
                  data-agent-task-model-chip="true"
                  // 字体不特殊处理:size / weight / color 全部继承 meta 行
                  // (text-12 / normal / --text-tertiary),只保留 chip 的底色与圆角。
                  className="inline-flex items-center rounded-full bg-[var(--surface-chip)] px-1.5 py-0.5"
                >
                  {chipLabel}
                </span>
              )}
            </Fragment>
          ))}
        </span>
        {workflowSummary && (
          <span
            data-workflow-progress-line="true"
            className="mt-0.5 block truncate text-12 leading-4 text-[var(--text-tertiary)]"
          >
            {workflowSummary.phase
              ? t('chat.agentTask.workflowProgressLine', {
                  phase: workflowSummary.phase,
                  done: workflowSummary.done,
                  total: workflowSummary.total,
                })
              : t('chat.agentTask.workflowProgressCount', {
                  done: workflowSummary.done,
                  total: workflowSummary.total,
                })}
          </span>
        )}
        {workflowAgentCells.length > 0 && (
          // 逐 agent 状态方块条:卡片紧凑场景截断到 40 格,总览细节进面板。
          <span className="mt-1 block">
            <WorkflowAgentStrip cells={workflowAgentCells} maxVisible={40} />
          </span>
        )}
      </span>
      {/* 状态只留图标(转圈 / 对勾 / 停止);失败要用户停下来处理,保留红字。
          文字对读屏和悬停仍在。 */}
      <span
        title={statusText}
        data-agent-task-status={status}
        className={cn('inline-flex shrink-0 self-center items-center gap-1.5 whitespace-nowrap text-12 leading-[1.333333]', statusIconClassName)}
      >
        <Spinner icon={StatusIcon} size={12} spinning={status === 'running'} />
        <span className={status === 'failed' ? undefined : 'sr-only'}>{statusText}</span>
      </span>
    </>
  );

  return (
    // data-message-client-id:MessageStream 的消息级 focus(后台任务面板行点击 /
    // 搜索跳转)靠该锚点滚动定位 —— 普通消息行有,任务卡也必须有,否则面板点
    // Agent/Bash 行会静默无反应。
    <div
      data-render-item-key={renderItemKey}
      className="flex w-full justify-start"
      {...(toolCall?.clientId ? { 'data-message-client-id': toolCall.clientId } : {})}
    >
      <div className="w-full rounded-[12px] border border-[var(--border-default)] bg-[var(--surface-elevated)] px-3 py-2">
        {/* 头部:可进面板时整块是按钮,否则是纯展示。button 不能嵌套,停止按钮以兄弟
            节点挂在右侧;右侧的状态图标与停止按钮都对齐卡片垂直中线。 */}
        <div className="flex w-full items-center gap-2">
        {canOpenPanel ? (
          <button
            type="button"
            onClick={openPanel}
            // 用 title 而不是 aria-label:按钮的可读名要保留卡片内容(标题、状态)。
            title={t(isSubagentCard ? 'chat.agentTask.openInSubagentsPanel' : 'chat.agentTask.openInPanel')}
            data-agent-task-open-panel="true"
            className={cn(HEADER_CLASS, 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]')}
          >
            {headerBody}
          </button>
        ) : (
          <div className={HEADER_CLASS}>{headerBody}</div>
        )}
        {canStop && (
          <button
            type="button"
            onClick={handleStop}
            disabled={stopping}
            title={t('chat.agentTask.stop')}
            aria-label={t('chat.agentTask.stop')}
            data-agent-task-stop="true"
            className={cn(
              'inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full',
              'text-[var(--text-secondary)] hover:bg-[var(--surface-chip)] hover:text-[var(--text-primary)]',
              'transition-colors disabled:cursor-not-allowed disabled:opacity-50',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
            )}
          >
            <Square size={11} aria-hidden="true" />
          </button>
        )}
        </div>
      </div>
    </div>
  );
}
