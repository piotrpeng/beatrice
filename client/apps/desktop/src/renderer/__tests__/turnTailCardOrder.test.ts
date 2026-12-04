/**
 * 每个 turn 的收尾卡(本轮改动 / 本条消息生成的文件)必须排在这一轮正文的最下面:
 * - 事后补插的后台命令卡不能落到收尾卡下面;
 * - 收尾后才到的 system card(宿主空闲自动压缩等)是两轮之间的分隔,排到收尾卡下面;
 * - 子 agent 起的后台命令只进后台任务面板,不进聊天流。
 */
import { describe, it, expect } from 'vitest';
import { buildRenderItems, type RenderItem } from '../components/chat/MessageStream';
import type { AgentTaskUpdate, ChatMessage } from '@/lib/makerChatStore';

const WORKDIR = 'C:/work';
const at = (minute: number): string => new Date(Date.UTC(2026, 8, 28, 3, minute)).toISOString();

const user = (id: string, minute: number): ChatMessage => ({
  clientId: id,
  role: 'user',
  content: 'go',
  createdAt: at(minute),
});
const answer = (id: string, minute: number): ChatMessage => ({
  clientId: id,
  role: 'assistant',
  content: 'done',
  turnCompleted: true,
  createdAt: at(minute),
});
const tool = (
  id: string,
  toolName: string,
  toolInput: unknown,
  minute: number,
  parentToolUseId?: string,
): ChatMessage => ({
  clientId: id,
  role: 'tool_use',
  content: '',
  toolUseId: `toolu_${id}`,
  toolName,
  toolInput,
  createdAt: at(minute),
  ...(parentToolUseId ? { parentToolUseId } : {}),
});
const result = (id: string, minute: number, parentToolUseId?: string): ChatMessage => ({
  clientId: `r-${id}`,
  role: 'tool_result',
  content: 'ok',
  toolUseId: `toolu_${id}`,
  createdAt: at(minute),
  ...(parentToolUseId ? { parentToolUseId } : {}),
});
const write = (id: string, minute: number): ChatMessage[] => [
  tool(id, 'Write', { file_path: `${WORKDIR}/${id}.md`, content: 'x' }, minute),
  result(id, minute),
];
const bash = (id: string, minute: number, parentToolUseId?: string): ChatMessage[] => [
  tool(id, 'Bash', { command: 'pytest', run_in_background: true }, minute, parentToolUseId),
  result(id, minute, parentToolUseId),
];
const compact = (id: string, minute: number): ChatMessage => ({
  clientId: id,
  role: 'assistant',
  content: '',
  systemCardType: 'compact',
  systemCardData: { trigger: 'auto', preTokens: 100, postTokens: 20, durationMs: 1000 },
  createdAt: at(minute),
});
const bashTask = (taskId: string, parentToolUseId?: string, minute?: number): AgentTaskUpdate => ({
  provider: 'claude-code',
  taskId,
  status: 'running',
  taskType: 'local_bash',
  ...(parentToolUseId ? { parentToolUseId } : {}),
  ...(minute !== undefined ? { createdAt: at(minute) } : {}),
});

const build = (
  messages: ChatMessage[],
  tasks: AgentTaskUpdate[] = [],
  historyWindowIncomplete = false,
): RenderItem[] =>
  buildRenderItems(messages, new Map(tasks.map((task) => [task.taskId, task])), undefined, {
    workingDir: WORKDIR,
    historyWindowIncomplete,
  }).items;

const shape = (items: RenderItem[]): string[] =>
  items.map((item) => (item.type === 'message' ? `message:${item.message.clientId}` : item.type));

describe('turn tail card order', () => {
  it('keeps the generated-files card below a background command launched as the last action', () => {
    const messages = [user('u1', 0), ...write('w1', 1), ...bash('b1', 2)];
    expect(shape(build(messages, [bashTask('task-b1', 'toolu_b1')]))).toEqual([
      'message:u1',
      'tool_segment',
      'agent_task',
      'generated_files',
    ]);
  });

  it('keeps an earlier turn tail below a background command inserted before the next user row', () => {
    const messages = [user('u1', 0), ...write('w1', 1), ...bash('b1', 2), user('u2', 5), answer('a2', 6)];
    expect(shape(build(messages, [bashTask('task-b1', 'toolu_b1')]))).toEqual([
      'message:u1',
      'tool_segment',
      'agent_task',
      'generated_files',
      'message:u2',
      'message:a2',
    ]);
  });

  it('keeps the tail below a background command that is later than everything visible', () => {
    // 截图场景:主 agent 已经收尾,任务卡时间比这一轮所有可见内容都晚。
    const messages = [user('u1', 0), ...write('w1', 1), answer('a1', 2)];
    expect(shape(build(messages, [bashTask('task-late', undefined, 20)], true))).toEqual([
      'message:u1',
      'tool_segment',
      'message:a1',
      'agent_task',
      'generated_files',
    ]);
  });

  it('keeps the tail below a background command without a timestamp', () => {
    const messages = [user('u1', 0), ...write('w1', 1), answer('a1', 2)];
    expect(shape(build(messages, [bashTask('task-no-ts')], true)).slice(-2)).toEqual([
      'agent_task',
      'generated_files',
    ]);
  });

  it('moves a compact card that arrives after the turn ended below the tail', () => {
    const messages = [user('u1', 0), ...write('w1', 1), answer('a1', 2), compact('c1', 3)];
    expect(shape(build(messages))).toEqual([
      'message:u1',
      'tool_segment',
      'message:a1',
      'generated_files',
      'message:c1',
    ]);

    const withNextTurn = [...messages, user('u2', 4), answer('a2', 5)];
    expect(shape(build(withNextTurn))).toEqual([
      'message:u1',
      'tool_segment',
      'message:a1',
      'generated_files',
      'message:c1',
      'message:u2',
      'message:a2',
    ]);
  });

  it('keeps a mid-turn compact card in place while the turn is still running', () => {
    const messages = [user('u1', 0), ...write('w1', 1), compact('c1', 2)];
    expect(shape(build(messages))).toEqual([
      'message:u1',
      'tool_segment',
      'message:c1',
      'generated_files',
    ]);
  });

  it('inserts a late background command above both the tail and the post-turn compact card', () => {
    const messages = [user('u1', 0), ...write('w1', 1), answer('a1', 2), compact('c1', 3)];
    expect(shape(build(messages, [bashTask('task-late', undefined, 20)], true))).toEqual([
      'message:u1',
      'tool_segment',
      'message:a1',
      'agent_task',
      'generated_files',
      'message:c1',
    ]);
  });

  it('keeps subagent background commands out of the chat even when history is incomplete', () => {
    const messages = [
      user('u1', 0),
      tool('agent', 'Agent', { prompt: 'run tests' }, 1),
      ...bash('sub', 2, 'toolu_agent'),
      answer('a1', 3),
    ];
    const items = build(messages, [bashTask('task-sub', 'toolu_sub', 2)], true);
    expect(items.some((item) => item.key === 'task-update-toolu_sub')).toBe(false);
  });

  it('still shows a background command of unknown origin only while history is incomplete', () => {
    const messages = [user('u1', 0), answer('a1', 1)];
    const task = bashTask('task-unknown', 'toolu_missing', 2);
    expect(build(messages, [task], true).some((item) => item.type === 'agent_task')).toBe(true);
    expect(build(messages, [task], false).some((item) => item.type === 'agent_task')).toBe(false);
  });
});
