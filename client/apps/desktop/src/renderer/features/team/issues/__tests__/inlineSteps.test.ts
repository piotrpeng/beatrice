// @vitest-environment node
import { describe, expect, it } from 'vitest';

import type { TranscriptItem } from '../detail/ExecutionLog';
import { groupInlineSteps, inlineGroupLine, inlineStepLine } from '../detail/inlineSteps';

const team = (seq: number, action: string, arg?: string): TranscriptItem => ({ seq, kind: 'tool', toolName: `mcp__团队__${action}`, team: true, action, ...(arg ? { arg } : {}), input: {} });
const tool = (seq: number, toolName: string, input: unknown = {}): TranscriptItem => ({ seq, kind: 'tool', toolName, input });
const text = (seq: number, content: string): TranscriptItem => ({ seq, kind: 'text', content });
const shape = (items: TranscriptItem[]) => groupInlineSteps(items).map((r) => (r.kind === 'group' ? `group:${r.items.map((i) => i.seq).join(',')}` : r.item.seq));

describe('groupInlineSteps', () => {
  it('folds 3+ consecutive calls of the same tool into one row, leaves pairs and interrupted runs alone', () => {
    expect(shape([text(1, 'hi'), team(2, '查看任务', 'A-1'), team(3, '查看任务', 'A-2'), team(4, '查看任务', 'A-3'), team(5, '更新目标')])).toEqual([1, 'group:2,3,4', 5]);
    expect(shape([team(1, '查看任务'), team(2, '查看任务'), text(3, 'x'), team(4, '查看任务')])).toEqual([1, 2, 3, 4]);
    expect(shape([tool(1, 'Read'), tool(2, 'Read'), tool(3, 'Read'), tool(4, 'Grep')])).toEqual(['group:1,2,3', 4]);
  });

  it('never folds shell commands — every command is different', () => {
    expect(shape([tool(1, 'Bash'), tool(2, 'Bash'), tool(3, 'Bash')])).toEqual([1, 2, 3]);
  });
});

describe('inline step line', () => {
  it('shows only the first non-empty line of a reply', () => {
    expect(inlineStepLine(text(1, '\n结论：开工\n第二段')).text).toBe('结论：开工');
  });

  it('team tools show action + key arg without a tool tag; other tools show their parameter tagged with the tool name', () => {
    expect(inlineStepLine(team(1, '查看任务', 'A-1'))).toEqual({ text: '查看任务 A-1' });
    expect(inlineStepLine(tool(2, 'Read', { file_path: '/w/src/app.ts' }))).toEqual({ text: 'app.ts', tag: 'Read' });
  });

  it('a folded team row lists every arg', () => {
    expect(inlineGroupLine([team(1, '查看任务', 'A-1'), team(2, '查看任务', 'A-2'), team(3, '查看任务')])).toBe('查看任务 A-1、A-2');
  });
});
