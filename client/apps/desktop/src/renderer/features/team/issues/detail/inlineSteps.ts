/**
 * 评论串里运行块的步骤目录（照 Multica inline-comment-run 的 InlineStep / groupSteps）：
 * 每步一行摘要，细节点开才看；连续 3 次以上调用同一个工具合成一行。完整日志弹窗不走这里。
 */
import { describeToolUse } from '@cindy/maker-shared';

import { extractDisplayParam } from '@/lib/agent-actions/actionPresentation';

import type { TranscriptItem } from './ExecutionLog';

export type InlineStepRow = { kind: 'step'; item: TranscriptItem } | { kind: 'group'; key: string; items: TranscriptItem[] };

const MIN_GROUP = 3;
/** shell 每次命令都不一样，合起来只剩「Bash · 5 步」，照 Multica 不合并 */
const SHELL_TOOLS = new Set(['Bash', 'exec', 'shell']);

function groupKey(item: TranscriptItem): string | null {
  if (item.kind !== 'tool') return null;
  if (item.team) return item.action ? `team:${item.action}` : null;
  return item.toolName && !SHELL_TOOLS.has(item.toolName) ? item.toolName : null;
}

export function groupInlineSteps(items: readonly TranscriptItem[]): InlineStepRow[] {
  const rows: InlineStepRow[] = [];
  let run: TranscriptItem[] = [];
  let runKey: string | null = null;
  const flush = () => {
    if (runKey && run.length >= MIN_GROUP) rows.push({ kind: 'group', key: runKey, items: run });
    else for (const item of run) rows.push({ kind: 'step', item });
    run = [];
    runKey = null;
  };
  for (const item of items) {
    const key = groupKey(item);
    if (key && key === runKey) {
      run.push(item);
      continue;
    }
    flush();
    run = [item];
    runKey = key;
  }
  flush();
  return rows;
}

export const firstLine = (text: string | undefined) => (text ?? '').split('\n').find((l) => l.trim())?.trim() ?? '';

/** 一步的那一行：text 是摘要，tag 是右侧灰字（非团队工具的工具名；团队工具不标，几乎每行都是它） */
export function inlineStepLine(item: TranscriptItem): { text: string; tag?: string } {
  if (item.kind !== 'tool') return { text: firstLine(item.content) };
  if (item.team) return { text: [item.action, item.arg].filter(Boolean).join(' ') || (item.toolName ?? '') };
  const name = item.toolName ?? '';
  const descriptor = describeToolUse(name, item.input);
  const param = extractDisplayParam(descriptor)?.text;
  // MCP / 动态工具的摘要本身就是「服务 · 工具」，不再重复标工具名
  const named = descriptor.kind === 'mcp' || descriptor.kind === 'dynamic' || descriptor.kind === 'generic';
  return { text: param || name, ...(named || !param ? {} : { tag: name }) };
}

/** 合并行：动作 + 每次的参数（「查看任务 UX-1、UX-2、UX-3」），右侧标步数 */
export function inlineGroupLine(items: readonly TranscriptItem[]): string {
  const first = items[0];
  if (first?.team) {
    const args = items.map((i) => i.arg).filter(Boolean);
    return [first.action, args.join('、')].filter(Boolean).join(' ');
  }
  const name = first?.toolName ?? '';
  const text = first ? inlineStepLine(first).text : '';
  return text && text !== name ? `${name} · ${text}` : name;
}
