// @vitest-environment jsdom
// Modified by the Kwork project.

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options?.duration
        ? `${key}:${String(options.duration)}`
        : options?.count
          ? `${key}:${String(options.count)}`
          : key,
  }),
}));

// The work-group interaction is under test. Keep direct tool rows lightweight
// while exposing the raw-command flag and status forwarded by WorkGroupBlock.
vi.mock('@/components/chat/AgentActionRow', () => ({
  AgentActionRow: (props: {
    message: ChatMessage;
    showRawCommand?: boolean;
    status?: 'running' | 'done';
    toolResult?: string;
    intentOverride?: { action: string; target?: string };
  }) => {
    const toolInput = props.message.toolInput as { command?: unknown } | undefined;
    const command = typeof toolInput?.command === 'string'
      ? toolInput.command
      : props.message.clientId;
    return createElement(
      'div',
      {
        'data-testid': 'direct-tool',
        'data-show-raw': String(Boolean(props.showRawCommand)),
        'data-result': props.toolResult,
        'data-intent': props.intentOverride?.action,
        'data-target': props.intentOverride?.target,
        'aria-label': `chat.agentActionRow.status.${props.status ?? 'done'}`,
      },
      command,
    );
  },
}));

vi.mock('@/components/chat/ThinkingCard', () => ({
  ThinkingCard: (props: { content: string; isRedacted?: boolean }) =>
    createElement(
      'div',
      {
        'data-testid': 'redacted-thinking',
        'data-content': props.content,
        'data-redacted': String(Boolean(props.isRedacted)),
      },
      'chat.thinking.redacted',
    ),
  formatDuration: (ms: number) => `${Math.max(1, Math.round(ms / 1000))}s`,
}));

import {
  WorkGroupBlock,
  collectLiveWorkActivities,
  type WorkGroupChild,
} from '@/components/chat/WorkGroupBlock';
import { __test_internals as expandMemory } from '@/hooks/useExpandedBlockMemory';
import type { ChatMessage } from '@/lib/makerChatStore';
import { groupWorkRuns, type RenderItem, type WorkGroupChildItem } from '@/components/chat/messageWorkGroups';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
beforeEach(() => expandMemory.reset());

const mkTool = (id: string, command = id): ChatMessage => ({
  clientId: id,
  role: 'tool_use',
  content: '',
  toolUseId: `tu-${id}`,
  toolName: 'exec',
  toolInput: { command },
});

const mkThinking = (id: string, content: string): ChatMessage => ({
  clientId: id,
  role: 'thinking',
  content,
  isStreaming: true,
  thinkingDurationMs: content ? 1000 : 2000,
});

const tools = (
  key: string,
  toolCalls: ChatMessage[],
  resultMap = new Map<string, string>(),
  settledIds = new Set<string>(),
): WorkGroupChild => ({ kind: 'tools', key, toolCalls, resultMap, settledIds });

const thinking = (message: ChatMessage): WorkGroupChild => ({
  kind: 'thinking',
  key: `msg-${message.clientId}`,
  message,
});

const rendered = (key: string, text: string): WorkGroupChild => ({
  kind: 'rendered',
  key,
  renderNode: () => createElement('div', { 'data-testid': 'assistant-progress' }, text),
});

const group = (
  key: string,
  durationMs: number,
  childItems: WorkGroupChild[],
  isStreaming = false,
): WorkGroupChild => ({
  kind: 'group',
  key,
  blockId: `work:${key}`,
  durationMs,
  isStreaming,
  childItems,
});

function clickGroup(label: string) {
  const button = screen.getByText(label).closest('button');
  if (!button) throw new Error(`Missing work-group button: ${label}`);
  fireEvent.click(button);
  finishPreviewCollapse();
}

// #7123: the outgoing preview keeps its rows until its height transition ends.
// Finish that lifecycle event instead of counting both the exiting preview and
// the expanded details.
function finishPreviewCollapse() {
  for (const preview of document.querySelectorAll('[data-live-work-preview]')) {
    const body = preview.parentElement;
    if (body?.getAttribute('aria-hidden') === 'true') {
      fireEvent.transitionEnd(body.parentElement!, { propertyName: 'height' });
    }
  }
}

// #6351: production grouping feeds the real disclosure/Collapse/state store.
// Body callbacks are plain text here; Markdown formatting is not this contract.
// Unlike a boolean projection assertion, an old grouper leaves failed welcomes
// mounted in the DOM, and a broken disclosure makes the original text unreadable.
function samplingTimeline(input: RenderItem[], streaming: boolean) {
  const blockChild = (item: WorkGroupChildItem): WorkGroupChild => {
    if (item.type === 'work_group') return { kind: 'group', key: item.key,
      blockId: `work:${item.key.slice('work-'.length)}`, durationMs: item.durationMs, isStreaming: item.isStreaming,
      childItems: item.children.map(blockChild) };
    if (item.type === 'tool_segment') return tools(item.key, item.toolCalls, item.resultMap, item.settledIds);
    if (item.type === 'message') return item.message.role === 'thinking'
      ? thinking(item.message) : rendered(item.key, item.message.content);
    throw new Error('Unexpected sampling fixture child');
  };
  return createElement('div', null, ...groupWorkRuns(input, streaming).map(item => {
    if (item.type === 'work_group') return createElement('section', { key: item.key, 'data-testid': item.key },
      createElement(WorkGroupBlock, { blockId: `work:${item.key.slice('work-'.length)}`, isStreaming: item.isStreaming,
        durationMs: item.durationMs, childItems: item.children.map(blockChild) }));
    if (item.type === 'message') return createElement('p', { key: item.key, 'data-testid': item.key }, item.message.content);
    throw new Error('Unexpected sampling fixture item');
  }));
}

describe('failed sampling work-group disclosure (#6351)', () => {
  const message = (id: string, role: ChatMessage['role'], content: string,
    extra: Partial<ChatMessage> = {}): RenderItem => ({ type: 'message', key: id,
    message: { clientId: id, role, content, ...extra } });
  it.each(['same-turn success', 'stopped then manual recovery'] as const)(
    'keeps failed welcomes auditable without stacking replies through %s', (ending) => {
      // Exercise the real reduced-motion Collapse path without real timer waits.
      vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
      const failed = [message('u1', 'user', 'Start'),
        message('f1', 'assistant', 'First failed welcome', { failedSamplingAttempt: true }),
        message('f2', 'assistant', 'Second failed welcome', { failedSamplingAttempt: true })];
      const view = render(samplingTimeline(failed, true));
      expect(screen.queryByText('First failed welcome')).toBeNull();
      expect(screen.queryByText('Second failed welcome')).toBeNull();
      const header = screen.getByTestId('work-f1').querySelector('button')!;
      expect(header.getAttribute('aria-expanded')).toBe('false');
      fireEvent.click(header);
      expect(screen.getByText('First failed welcome')).toBeTruthy();
      expect(screen.getByText('Second failed welcome')).toBeTruthy();
      if (ending === 'stopped then manual recovery') {
        fireEvent.click(header);
        view.rerender(samplingTimeline([...failed, message('failure', 'error', 'Reply stopped')], false));
        expect(screen.queryByText('First failed welcome')).toBeNull();
        expect(screen.queryByText('Second failed welcome')).toBeNull();
        expect(screen.getByText('Reply stopped')).toBeTruthy();
        fireEvent.click(screen.getByTestId('work-f1').querySelector('button')!);
      }
      const completed = [...failed,
        ...(ending === 'same-turn success' ? [] : [message('failure', 'error', 'Reply stopped'),
          message('u2', 'user', 'Continue')]),
        message('commentary', 'assistant', 'Accepted commentary'),
        message('intro', 'assistant', 'Accepted introduction'),
        message('final', 'assistant', 'Successful welcome', { turnCompleted: true })];
      view.rerender(samplingTimeline(completed, false));
      // The same failed group retains its explicit audit expansion. Accepted
      // multi-message prose is outside it and remains visible when it closes.
      expect(screen.getByTestId('work-f1').textContent).toContain('First failed welcome');
      expect(screen.getByTestId('work-f1').textContent).not.toContain('Successful welcome');
      fireEvent.click(screen.getByTestId('work-f1').querySelector('button')!);
      expect(screen.queryByText('First failed welcome')).toBeNull();
      expect(screen.queryByText('Second failed welcome')).toBeNull();
      expect(screen.getByText('Accepted commentary')).toBeTruthy();
      expect(screen.getByText('Accepted introduction')).toBeTruthy();
      expect(screen.getByText('Successful welcome')).toBeTruthy();
      if (ending === 'stopped then manual recovery') {
        expect(screen.getByText('Reply stopped')).toBeTruthy();
        expect(screen.getByText('Continue')).toBeTruthy();
      }
      fireEvent.click(screen.getByTestId('work-f1').querySelector('button')!);
      expect(screen.getByText('First failed welcome')).toBeTruthy();
      expect(screen.getByText('Second failed welcome')).toBeTruthy();
      expect(screen.getByText('Successful welcome')).toBeTruthy();
    });

  it('keeps equal failed prose on each side of steering independently auditable', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    render(samplingTimeline([message('u1', 'user', 'Start'),
      message('f1', 'assistant', 'Repeated failed welcome', { failedSamplingAttempt: true }),
      message('steer', 'user', 'Include the new direction', { delivery: 'steer' }),
      message('f2', 'assistant', 'Repeated failed welcome', { failedSamplingAttempt: true }),
      message('commentary', 'assistant', 'Accepted commentary'),
      message('final', 'assistant', 'Successful steered welcome', { turnCompleted: true }),
    ], false));
    expect(screen.queryAllByText('Repeated failed welcome')).toHaveLength(0);
    expect(screen.getByText('Include the new direction')).toBeTruthy();
    expect(screen.getByText('Accepted commentary')).toBeTruthy();
    expect(screen.getByText('Successful steered welcome')).toBeTruthy();
    const first = screen.getByTestId('work-f1');
    const second = screen.getByTestId('work-f2');
    fireEvent.click(first.querySelector('button')!);
    expect(screen.getAllByText('Repeated failed welcome')).toHaveLength(1);
    expect(first.textContent).toContain('Repeated failed welcome');
    expect(second.textContent).not.toContain('Repeated failed welcome');
    fireEvent.click(second.querySelector('button')!);
    expect(screen.getAllByText('Repeated failed welcome')).toHaveLength(2);
    fireEvent.click(first.querySelector('button')!);
    expect(screen.getAllByText('Repeated failed welcome')).toHaveLength(1);
    expect(screen.getByText('Successful steered welcome')).toBeTruthy();
  });
});

describe('WorkGroupBlock — running latest-five preview', () => {
  it('keeps the latest five tools/reasoning rows in chronological order and drops empty thinking', async () => {
    const children: WorkGroupChild[] = [
      tools('seg-1', [mkTool('t1'), mkTool('t2')]),
      thinking(mkThinking('th1', 'first reasoning summary')),
      thinking(mkThinking('empty', '')),
      tools('seg-2', [mkTool('t3'), mkTool('t4')]),
      thinking(mkThinking('th2', 'latest reasoning summary')),
    ];

    const activities = collectLiveWorkActivities(children, true);
    expect(activities.map((activity) => activity.key)).toEqual(['t2', 'th1', 't3', 't4', 'th2']);
    expect(activities.some((activity) => activity.key === 'empty')).toBe(false);

    render(
      createElement(WorkGroupBlock, {
        blockId: 'work:t1',
        isStreaming: true,
        childItems: children,
      }),
    );
    expect(document.querySelectorAll('[data-live-work-activity]')).toHaveLength(5);
    clickGroup('chat.workGroup.working');
    expect(document.querySelectorAll('[data-live-work-activity]')).toHaveLength(6);
    expect(screen.getAllByTestId('direct-tool')[0].textContent).toBe('t1');
    clickGroup('chat.workGroup.working');
    // 收起是一次性 200ms 高度动画,展开体在动画结束后卸载(jsdom 无
    // transitionend,由 Collapse 的兜底定时器卸载)——等待卸载完成再断言。
    // 契约不变:收起后的内容不留在 DOM。
    await waitFor(() =>
      expect(document.querySelectorAll('[data-live-work-activity]')).toHaveLength(5),
    );
    expect(screen.queryByText('t1')).toBeNull();
  });

  it('renders one reasoning row that updates in place as the same block receives deltas', () => {
    const { rerender } = render(
      createElement(WorkGroupBlock, {
        blockId: 'work:t1',
        isStreaming: true,
        childItems: [thinking(mkThinking('th1', '**inspecting**'))],
      }),
    );
    expect(screen.getAllByText('inspecting')).toHaveLength(1);
    expect(screen.queryByText('**inspecting**')).toBeNull();

    rerender(
      createElement(WorkGroupBlock, {
        blockId: 'work:t1',
        isStreaming: true,
        childItems: [thinking(mkThinking('th1', '**inspecting the renderer**'))],
      }),
    );
    expect(screen.queryByText('inspecting')).toBeNull();
    expect(screen.getAllByText('inspecting the renderer')).toHaveLength(1);
    expect(document.querySelectorAll('[data-live-work-activity="thinking"]')).toHaveLength(1);
  });

  it('separates Codex summary sections when collapsed and stacks them tightly when expanded', () => {
    render(
      createElement(WorkGroupBlock, {
        blockId: 'work:t1',
        isStreaming: true,
        childItems: [thinking(mkThinking('th1', '**Preparing exact crop**\n\n**Inspecting image boundaries**'))],
      }),
    );
    const row = document.querySelector<HTMLButtonElement>('[data-live-work-activity="thinking"]');
    if (!row) throw new Error('Missing live thinking row');
    expect(row.textContent).toBe('Preparing exact crop · Inspecting image boundaries');

    fireEvent.click(row);
    expect(row.getAttribute('aria-expanded')).toBe('true');
    expect([...row.querySelectorAll('[data-thinking-paragraph]')].map((p) => p.textContent)).toEqual([
      'Preparing exact crop',
      'Inspecting image boundaries',
    ]);
    expect(row.textContent).not.toContain('\n');
  });

  it('continues updating an expanded live reasoning row as deltas arrive', () => {
    const { rerender } = render(
      createElement(WorkGroupBlock, {
        blockId: 'work:t1',
        isStreaming: true,
        childItems: [thinking(mkThinking('th1', 'initial\nreasoning'))],
      }),
    );

    const thinkingButton = screen.getByText('initial reasoning').closest('button');
    if (!thinkingButton) throw new Error('Missing live thinking row');
    fireEvent.click(thinkingButton);
    expect(thinkingButton.getAttribute('aria-expanded')).toBe('true');

    rerender(
      createElement(WorkGroupBlock, {
        blockId: 'work:t1',
        isStreaming: true,
        childItems: [thinking(mkThinking('th1', 'initial reasoning\nwith more detail'))],
      }),
    );

    const updatedThinkingButton = screen
      .getByText('initial reasoning with more detail')
      .closest('button');
    expect(updatedThinkingButton?.getAttribute('aria-expanded')).toBe('true');
  });

  it('shows complete commandActions as separate rows and summarizes pure exploration', () => {
    const command = mkTool('exec-1', 'cat src/a.ts && rg TODO src');
    command.toolInput = {
      command: 'cat src/a.ts && rg TODO src',
      cwd: '/repo',
      commandActions: [
        { type: 'read', command: 'cat src/a.ts', name: 'a.ts', path: 'src/a.ts' },
        { type: 'search', command: 'rg TODO src', query: 'TODO', path: 'src' },
      ],
    };

    const { rerender } = render(
      createElement(WorkGroupBlock, {
        blockId: 'work:exec-1',
        isStreaming: true,
        childItems: [tools('seg-1', [command])],
      }),
    );

    const rows = screen.getAllByTestId('direct-tool');
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.getAttribute('data-intent'))).toEqual(['read', 'search']);

    rerender(
      createElement(WorkGroupBlock, {
        blockId: 'work:exec-1',
        isStreaming: false,
        durationMs: 4_000,
        childItems: [tools('seg-1', [command])],
      }),
    );
    expect(screen.getByText(/chat\.workGroup\.exploration\.read:1/)).toBeTruthy();
    expect(screen.getByText(/chat\.workGroup\.exploration\.search:1/)).toBeTruthy();
  });

  it('offers no toggle while running when the preview already shows everything', () => {
    const childItems = [
      tools('seg-1', [mkTool('t1', 'git status')]),
      thinking(mkThinking('th1', 'checking the\ncurrent state')),
    ];
    const { rerender } = render(
      createElement(WorkGroupBlock, {
        blockId: 'work:t1',
        isStreaming: true,
        childItems,
      }),
    );

    expect(screen.getByText('chat.workGroup.working')).toBeTruthy();
    expect(document.querySelector('[data-live-work-preview="true"]')).toBeTruthy();
    expect(screen.getByTestId('direct-tool').getAttribute('data-show-raw')).toBe('true');

    // 即使运行中的工作组没有更多内容可供外层展开，思考预览行本身也应可点击查看全文。
    const thinkingPreview = screen.getByText('checking the current state').closest('button');
    if (!thinkingPreview) throw new Error('Missing expandable live thinking row');
    thinkingPreview.focus();
    expect(document.activeElement).toBe(thinkingPreview);
    expect(thinkingPreview.className).toContain(
      'focus-visible:ring-[var(--focus-ring)]',
    );
    expect(thinkingPreview.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(thinkingPreview);
    expect(thinkingPreview.getAttribute('aria-expanded')).toBe('true');
    expect(thinkingPreview.textContent).toContain('checking the\ncurrent state');

    // ≤5 条活动且没有 preview 之外的子项:展开不会露出更多内容,组头不再
    // 提供折叠交互 — 无箭头、禁用、点击后预览保持原样。
    const runningButton = screen.getByText('chat.workGroup.working').closest('button');
    if (!runningButton) throw new Error('Missing work-group header button');
    expect(runningButton.hasAttribute('disabled')).toBe(true);
    expect(runningButton.getAttribute('aria-expanded')).toBeNull();
    expect(runningButton.querySelector('svg.lucide-chevron-right')).toBeNull();
    fireEvent.click(runningButton);
    expect(document.querySelector('[data-live-work-preview="true"]')).toBeTruthy();

    rerender(
      createElement(WorkGroupBlock, {
        blockId: 'work:t1',
        isStreaming: false,
        durationMs: 12_000,
        childItems,
      }),
    );
    finishPreviewCollapse();
    // 完成态恢复原版契约:默认收起,点开才显示完整明细。
    const doneButton = screen.getByText('chat.workGroup.worked:12s').closest('button');
    expect(doneButton?.hasAttribute('disabled')).toBe(false);
    expect(doneButton?.querySelector('svg.lucide-chevron-right')).toBeTruthy();
    expect(screen.queryByTestId('direct-tool')).toBeNull();
    clickGroup('chat.workGroup.worked:12s');
    expect(screen.getByTestId('direct-tool').textContent).toBe('git status');
    expect(screen.getByText('checking the current state')).toBeTruthy();
  });

  it('shares thinking expansion state between the live preview and full work-group view', () => {
    render(
      createElement(WorkGroupBlock, {
        blockId: 'work:t1',
        isStreaming: true,
        childItems: [
          thinking(mkThinking('th1', 'first line\nsecond line')),
          rendered('progress', 'continuing the analysis'),
        ],
      }),
    );

    const livePreview = document.querySelector('[data-live-work-preview="true"]');
    const liveThinkingButton = livePreview?.querySelector<HTMLButtonElement>(
      '[data-live-work-activity="thinking"]',
    );
    if (!liveThinkingButton) throw new Error('Missing live thinking row');
    fireEvent.click(liveThinkingButton);
    expect(liveThinkingButton.getAttribute('aria-expanded')).toBe('true');

    clickGroup('chat.workGroup.working');
    const fullThinkingButton = Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        '[data-live-work-activity="thinking"]',
      ),
    ).find((button) => !button.closest('[data-live-work-preview="true"]'));
    expect(fullThinkingButton?.getAttribute('aria-expanded')).toBe('true');

    if (!fullThinkingButton) throw new Error('Missing full thinking row');
    fireEvent.click(fullThinkingButton);
    expect(fullThinkingButton.getAttribute('aria-expanded')).toBe('false');

    clickGroup('chat.workGroup.working');
    const restoredPreviewButton = document
      .querySelector('[data-live-work-preview="true"]')
      ?.querySelector<HTMLButtonElement>('[data-live-work-activity="thinking"]');
    expect(restoredPreviewButton?.getAttribute('aria-expanded')).toBe('false');
  });

  it('keeps an inherited expanded state toggleable for single-line long thinking', () => {
    expandMemory.setExpanded('work:t1', true);
    expandMemory.setExpanded('thinking:th1', true);
    render(
      createElement(WorkGroupBlock, {
        blockId: 'work:t1',
        durationMs: 2_000,
        childItems: [
          thinking(mkThinking('th1', 'a single-line reasoning block that is long enough to overflow')),
          rendered('progress', 'continuing the analysis'),
        ],
      }),
    );

    const fullThinkingButton = Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        '[data-live-work-activity="thinking"]',
      ),
    ).find((button) => !button.closest('[data-live-work-preview="true"]'));
    expect(fullThinkingButton?.getAttribute('aria-expanded')).toBe('true');
    expect(fullThinkingButton?.hasAttribute('disabled')).toBe(false);
  });

  it('keeps the toggle while running when expansion can reveal more than the preview', () => {
    render(
      createElement(WorkGroupBlock, {
        blockId: 'work:t1',
        isStreaming: true,
        childItems: [
          tools('seg-1', [
            mkTool('t1'),
            mkTool('t2'),
            mkTool('t3'),
            mkTool('t4'),
            mkTool('t5'),
            mkTool('t6'),
          ]),
        ],
      }),
    );

    const button = screen.getByText('chat.workGroup.working').closest('button');
    if (!button) throw new Error('Missing work-group header button');
    expect(button.hasAttribute('disabled')).toBe(false);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(button.querySelector('svg.lucide-chevron-right')).toBeTruthy();

    clickGroup('chat.workGroup.working');
    expect(screen.getAllByTestId('direct-tool')).toHaveLength(6);
  });

  it('keeps full details across remounts and collapses back to latest five', async () => {
    const childItems = [
      tools('seg-1', [
        mkTool('t1'),
        mkTool('t2'),
        mkTool('t3'),
        mkTool('t4'),
        mkTool('t5'),
        mkTool('t6'),
      ]),
    ];
    const first = render(
      createElement(WorkGroupBlock, {
        blockId: 'work:t1',
        isStreaming: true,
        childItems,
      }),
    );

    clickGroup('chat.workGroup.working');
    expect(screen.getAllByTestId('direct-tool')).toHaveLength(6);
    first.unmount();

    render(
      createElement(WorkGroupBlock, {
        blockId: 'work:t1',
        isStreaming: true,
        childItems,
      }),
    );
    expect(screen.getAllByTestId('direct-tool')).toHaveLength(6);

    clickGroup('chat.workGroup.working');
    // 收起是 200ms 高度动画,展开行以退场冻结帧存续到动画结束后卸载
    // (jsdom 走兜底定时器)——等待卸载后断言只剩 latest-five 预览。
    await waitFor(() => expect(screen.getAllByTestId('direct-tool')).toHaveLength(5));
    expect(screen.queryByText('t1')).toBeNull();
    expect(document.querySelector('[data-live-work-preview="true"]')).toBeTruthy();
  });

  it('falls back to live preview when collapsing restored full details', async () => {
    expandMemory.setExpanded('work:t1', true);
    render(
      createElement(WorkGroupBlock, {
        blockId: 'work:t1',
        isStreaming: true,
        childItems: [
          tools('seg-1', [
            mkTool('t1'),
            mkTool('t2'),
            mkTool('t3'),
            mkTool('t4'),
            mkTool('t5'),
            mkTool('t6'),
          ]),
        ],
      }),
    );

    expect(screen.getAllByTestId('direct-tool')).toHaveLength(6);
    clickGroup('chat.workGroup.working');
    // 同上:退场冻结帧在动画结束后卸载,等待后断言回落到 latest-five。
    await waitFor(() => expect(screen.getAllByTestId('direct-tool')).toHaveLength(5));
    expect(screen.queryByText('t1')).toBeNull();
    expect(document.querySelector('[data-live-work-preview="true"]')).toBeTruthy();
  });

  it('keeps outer assistant text visible while nested actions need one more expansion', () => {
    render(
      createElement(WorkGroupBlock, {
        blockId: 'work:summary-t1',
        durationMs: 20_000,
        childItems: [
          rendered('msg-progress', 'I checked the current state.'),
          group('inner-t1', 12_000, [
            tools('seg-1', [mkTool('t1', 'git status')]),
            thinking(mkThinking('th1', 'checking the current state')),
          ]),
        ],
      }),
    );

    expect(screen.queryByTestId('assistant-progress')).toBeNull();
    clickGroup('chat.workGroup.worked:20s');
    expect(screen.getByTestId('assistant-progress').textContent).toBe('I checked the current state.');
    expect(screen.getByText('chat.workGroup.worked:12s')).toBeTruthy();
    expect(screen.queryByTestId('direct-tool')).toBeNull();
    expect(screen.queryByText('checking the current state')).toBeNull();

    clickGroup('chat.workGroup.worked:12s');
    expect(screen.getByTestId('direct-tool').textContent).toBe('git status');
    expect(screen.getByText('checking the current state')).toBeTruthy();
  });

  it('expands multi-line thinking from its compact single-line row', () => {
    render(
      createElement(WorkGroupBlock, {
        blockId: 'work:t1',
        durationMs: 3_000,
        childItems: [thinking(mkThinking('th1', 'first line\nsecond line'))],
      }),
    );

    clickGroup('chat.workGroup.worked:3s');
    const compactText = screen.getByText('first line second line');
    const thinkingButton = compactText.closest('button');
    expect(thinkingButton?.getAttribute('aria-expanded')).toBe('false');
    if (!thinkingButton) throw new Error('Missing expandable thinking row');
    fireEvent.click(thinkingButton);
    expect(thinkingButton.getAttribute('aria-expanded')).toBe('true');
    expect(thinkingButton.textContent).toContain('first line\nsecond line');
  });

  it('always reserves the 18px trailing chevron slot on thinking rows', () => {
    render(
      createElement(WorkGroupBlock, {
        blockId: 'work:t1',
        isStreaming: true,
        childItems: [
          thinking(mkThinking('short', 'brief')),
          thinking(mkThinking('long', 'first line\nsecond line')),
        ],
      }),
    );

    const rows = document.querySelectorAll<HTMLButtonElement>(
      '[data-live-work-activity="thinking"]',
    );
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.className).toContain('rounded-[8px]');
      const slot = row.lastElementChild;
      expect(slot?.className).toContain('w-[18px]');
      expect(slot?.className).toContain('h-[18px]');
      expect(slot?.className).toContain('ml-auto');
      expect(slot?.className).toContain('rounded-[8px]');
      expect(slot?.className).toContain('group-hover:bg-[var(--cmd-palette-item-hover)]');
    }
    expect(rows[0]?.querySelector('svg.lucide-chevron-right')).toBeNull();
    expect(rows[1]?.querySelector('svg.lucide-chevron-right')).toBeTruthy();
  });

  it('drops empty thinking and renders redacted thinking directly', () => {
    const redacted = { ...mkThinking('hidden', ''), thinkingRedacted: true };
    render(
      createElement(WorkGroupBlock, {
        blockId: 'work:t1',
        childItems: [thinking(mkThinking('empty', '')), thinking(redacted)],
      }),
    );

    clickGroup('chat.workGroup.workDetails');
    expect(document.querySelectorAll('[data-live-work-activity="thinking"]')).toHaveLength(0);
    expect(screen.getAllByTestId('redacted-thinking')).toHaveLength(1);
    expect(screen.getByTestId('redacted-thinking').getAttribute('data-redacted')).toBe('true');
  });

  it('marks result/settled tools done and only unresolved tools running', () => {
    render(
      createElement(WorkGroupBlock, {
        blockId: 'work:t1',
        isStreaming: true,
        childItems: [
          tools(
            'seg-1',
            [mkTool('result'), mkTool('settled'), mkTool('pending')],
            new Map([['result', 'ok']]),
            new Set(['settled']),
          ),
        ],
      }),
    );

    expect(screen.getAllByLabelText('chat.agentActionRow.status.done')).toHaveLength(2);
    expect(screen.getAllByLabelText('chat.agentActionRow.status.running')).toHaveLength(1);
  });
});
