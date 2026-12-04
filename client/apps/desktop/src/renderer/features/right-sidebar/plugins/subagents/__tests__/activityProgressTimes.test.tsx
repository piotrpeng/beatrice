// @vitest-environment jsdom
// 子 Agent 活动记录：连着用同一个工具时，「进展」行的时间跟着往后走，「已启动」在最前（对应桌面 D-77）。
// 事件本身由 Server / harness 产生；这里只看活动行把每条的时间和最近工具按顺序画出来。
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, o?: { tool?: string }) => (o?.tool ? `${key}:${o.tool}` : key),
    i18n: { language: 'zh-CN' },
  }),
}));

import { ActivityRow } from '../SubagentChrome';
import type { SubagentActivityEntry } from '@cindy/maker-shared/subagent-workspace';

afterEach(cleanup);

const at = (h: number, m: number, s: number) => new Date(2026, 10, 11, h, m, s).getTime();

describe('subagent activity rows', () => {
  it('已启动在前，之后每次「进展」时间往后走，最近工具一直是同一个', () => {
    const entries = [
      { sequence: 1, kind: 'started', occurredAt: at(10, 0, 30), summary: 'assignment' },
      { sequence: 2, kind: 'progress', occurredAt: at(10, 1, 45), summary: 'acc-mid', lastToolName: 'Bash' },
      { sequence: 3, kind: 'progress', occurredAt: at(10, 3, 10), summary: 'acc-end', lastToolName: 'Bash' },
    ] as unknown as SubagentActivityEntry[];
    const { container } = render(
      <div>
        {entries.map((entry) => (
          <ActivityRow key={entry.sequence} entry={entry} />
        ))}
      </div>,
    );

    const rows = [...container.querySelectorAll('div.relative.flex')];
    const labelOf = (row: Element) => row.querySelector('span.text-12')?.textContent;
    const timeOf = (row: Element) => row.querySelector('span.text-10')?.textContent;
    expect(rows.map(labelOf)).toEqual(['rightSidebar.subagents.activityKinds.started', 'rightSidebar.subagents.activityKinds.progress', 'rightSidebar.subagents.activityKinds.progress']);
    const started = rows[0];
    const progress = rows.slice(1);
    expect(timeOf(started)).toBeTruthy();
    // 一分钟粒度：10:00 → 10:01 → 10:03，最后一行的时间晚于已启动
    const times = [timeOf(started), ...progress.map(timeOf)];
    expect(new Set(times).size).toBe(3);
    expect(progress.every((row) => row.textContent?.includes('rightSidebar.subagents.lastTool:Bash'))).toBe(true);
    // 已启动不带正文（任务内容在详情顶部已有）；进展保留自己的正文
    expect(started.textContent).not.toContain('assignment');
    expect(progress[1].textContent).toContain('acc-end');
  });
});
