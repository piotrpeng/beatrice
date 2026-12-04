// @vitest-environment jsdom

/**
 * The panel must not print a run's own text twice.
 *
 * Claude (and PI) hand the panel the subagent's *reply* in `run.summary`, and the
 * parent's assignment in the `started` activity entry — both of which the detail
 * view already shows in full as 回传结果 / 任务内容. Rendering them again in the
 * list row and the timeline was the duplication being fixed; Codex never filled
 * those fields, which is why the two harnesses looked different.
 */

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  SubagentActivityEntry,
  SubagentRun,
} from '@cindy/maker-shared/subagent-workspace';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    // 插值也带上,否则「最近工具」那条断言只能看到裸 key,证明不了工具名真的透传了。
    t: (key: string, opts?: Record<string, unknown>) =>
      opts && typeof opts.tool === 'string' ? `${key}:${opts.tool}` : key,
    i18n: { language: 'en' },
  }),
}));

import { RunList } from '../RunList';
import { ActivityRow } from '../SubagentChrome';

function run(overrides: Partial<SubagentRun>): SubagentRun {
  return {
    id: 'run-1',
    parentSessionId: 'session-1',
    provider: 'claude-code',
    logicalAgentId: 'task-1',
    identityAliases: ['task-1'],
    providerRunIds: [],
    status: 'running',
    capabilities: {
      viewActivity: true,
      viewReturnedResult: true,
      viewFullTranscript: false,
      resume: false,
      steer: false,
      stop: false,
      parentContext: 'unknown',
    },
    startedAt: 100,
    updatedAt: 200,
    ...overrides,
  };
}

function renderList(runs: SubagentRun[]): void {
  render(
    <RunList
      runs={runs}
      nextCursor={null}
      loadingMore={false}
      onOpen={() => undefined}
      onLoadMore={() => undefined}
    />,
  );
}

function activity(overrides: Partial<SubagentActivityEntry>): SubagentActivityEntry {
  return { sequence: 1, kind: 'progress', status: 'running', occurredAt: 1_700_000_000_000, ...overrides };
}

afterEach(cleanup);

describe('Subagent list row · the reply is not repeated', () => {
  it('drops the summary for a completed run', () => {
    // 成功收口时 summary 就是子代理的最终回复,详情页已有整块「回传结果」。
    renderList([run({ status: 'completed', summary: '## the final answer' })]);

    expect(screen.queryByText('## the final answer')).toBeNull();
  });

  it('keeps the summary for a failed run, where it is the reason', () => {
    renderList([run({ status: 'failed', summary: 'invalid model: claude-opus-5' })]);

    expect(screen.getByText('invalid model: claude-opus-5')).toBeTruthy();
  });

  it('keeps the summary for a stopped run', () => {
    renderList([run({ status: 'stopped', summary: 'stopped by the user' })]);

    expect(screen.getByText('stopped by the user')).toBeTruthy();
  });

  it('still shows the title and meta line without a summary', () => {
    renderList([
      run({ status: 'completed', title: 'Audit the api files', summary: 'the reply', usage: { durationMs: 3000 } }),
    ]);

    expect(screen.getByText('Audit the api files')).toBeTruthy();
    expect(screen.getByText(/Claude Code/)).toBeTruthy();
  });
});

describe('Subagent activity row · lifecycle rows carry no body', () => {
  it('drops the assignment on the started row', () => {
    render(
      <ActivityRow entry={activity({ kind: 'started', summary: 'Reply with the single word: beta' })} />,
    );

    expect(screen.queryByText('Reply with the single word: beta')).toBeNull();
    expect(screen.getByText('rightSidebar.subagents.activityKinds.started')).toBeTruthy();
  });

  it('drops the outcome on the terminal rows', () => {
    render(<ActivityRow entry={activity({ kind: 'completed', status: 'completed', summary: 'beta' })} />);

    expect(screen.queryByText('beta')).toBeNull();
    expect(screen.getByText('rightSidebar.subagents.activityKinds.completed')).toBeTruthy();
  });

  it('keeps the body on a progress row, which has no other home', () => {
    render(<ActivityRow entry={activity({ kind: 'progress', summary: 'indexing the workspace' })} />);

    expect(screen.getByText('indexing the workspace')).toBeTruthy();
  });

  it('keeps the last tool name on every row', () => {
    render(
      <ActivityRow
        entry={activity({ kind: 'completed', status: 'completed', summary: 'beta', lastToolName: 'exec' })}
      />,
    );

    expect(screen.getByText('rightSidebar.subagents.lastTool:exec')).toBeTruthy();
  });
});
