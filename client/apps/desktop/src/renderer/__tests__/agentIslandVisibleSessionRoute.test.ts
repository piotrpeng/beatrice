// Modified by the Kwork project.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  isAgentIslandVisibleSessionOwnedByWorkdirBrowseRoute,
  resolveAgentIslandVisibleSessionFromRouteTarget,
  resolveAgentIslandVisibleSessionIdForWorkdirBrowseRail,
  resolveAgentIslandVisibleSessionIdFromPath,
} from '@/lib/agentIslandVisibleSessionRoute';

// Windows checkout(core.autocrlf)下源码是 CRLF;统一归一成 LF,含 \n 的多行片段断言才跨平台成立。
const readTextLf = (path: Parameters<typeof readFileSync>[0], encoding: BufferEncoding): string =>
  readFileSync(path, encoding).replace(/\r\n/g, '\n');

const mainLayoutSource = readTextLf(
  resolve(__dirname, '..', 'components', 'layout', 'MainLayout.tsx'),
  'utf8',
);
const orcaSplitViewSource = readTextLf(
  resolve(__dirname, '..', 'features', 'cc-agent', 'OrcaSplitView.tsx'),
  'utf8',
);
const orcaWorkerPanelSource = readTextLf(
  resolve(__dirname, '..', 'features', 'cc-agent', 'OrcaWorkerPanel.tsx'),
  'utf8',
);
const workdirBrowseRouteSource = readTextLf(
  resolve(__dirname, '..', 'features', 'cc-agent', 'workdir-browse', 'WorkdirBrowseRoute.tsx'),
  'utf8',
);
const ccAgentSessionViewSource = readTextLf(
  resolve(__dirname, '..', 'features', 'cc-agent', 'CCAgentSessionView.tsx'),
  'utf8',
);

describe('resolveAgentIslandVisibleSessionIdFromPath', () => {
  it('returns the session id only for routes that visibly show a session', () => {
    expect(resolveAgentIslandVisibleSessionIdFromPath('/cc-agent/session-a')).toBe('session-a');
    expect(resolveAgentIslandVisibleSessionIdFromPath('/cc-agent/orca/session-b')).toBeNull();
  });

  it('returns null for non-session routes', () => {
    expect(resolveAgentIslandVisibleSessionIdFromPath('/')).toBeNull();
    expect(resolveAgentIslandVisibleSessionIdFromPath('/settings')).toBeNull();
    expect(resolveAgentIslandVisibleSessionIdFromPath('/cc-agent')).toBeNull();
    expect(resolveAgentIslandVisibleSessionIdFromPath('/cc-agent/boot')).toBeNull();
    expect(resolveAgentIslandVisibleSessionIdFromPath('/cc-agent/new')).toBeNull();
    expect(resolveAgentIslandVisibleSessionIdFromPath('/cc-agent/new-dialogue')).toBeNull();
    expect(resolveAgentIslandVisibleSessionIdFromPath('/cc-agent/scheduled')).toBeNull();
    expect(resolveAgentIslandVisibleSessionIdFromPath('/cc-agent/files/session-a')).toBeNull();
    expect(resolveAgentIslandVisibleSessionIdFromPath('/cc-agent/orca/new')).toBeNull();
  });

  it('preserves Orca worker targets when acknowledging a complete route target', () => {
    expect(
      resolveAgentIslandVisibleSessionFromRouteTarget(
        '/cc-agent/lead-a?worker=worker-b&source=notification',
      ),
    ).toEqual(['lead-a', 'worker-b']);
    expect(resolveAgentIslandVisibleSessionFromRouteTarget('/cc-agent/lead-a')).toBe('lead-a');
    expect(resolveAgentIslandVisibleSessionFromRouteTarget('/cc-agent/lead-a?worker=new')).toBe(
      'lead-a',
    );
    expect(resolveAgentIslandVisibleSessionFromRouteTarget('/settings?worker=worker-b')).toBeNull();
  });

  it('lets the workdir browse route own visible-session reports for doc-mode rails', () => {
    expect(isAgentIslandVisibleSessionOwnedByWorkdirBrowseRoute('/cc-agent/files/session-a')).toBe(true);
    expect(isAgentIslandVisibleSessionOwnedByWorkdirBrowseRoute('/cc-agent/files')).toBe(false);
    expect(isAgentIslandVisibleSessionOwnedByWorkdirBrowseRoute('/cc-agent/session-a')).toBe(false);
  });

  it('reports doc-mode rail sessions only while the regular rail is visible', () => {
    expect(
      resolveAgentIslandVisibleSessionIdForWorkdirBrowseRail({
        sessionId: 'session-a',
        railCollapsed: false,
        isOrcaLead: false,
      }),
    ).toBe('session-a');
    expect(
      resolveAgentIslandVisibleSessionIdForWorkdirBrowseRail({
        sessionId: 'session-a',
        railCollapsed: true,
        isOrcaLead: false,
      }),
    ).toBeNull();
    expect(
      resolveAgentIslandVisibleSessionIdForWorkdirBrowseRail({
        sessionId: 'session-a',
        railCollapsed: false,
        isOrcaLead: true,
      }),
    ).toBeNull();
  });

  it('上报台前会话不做平台门 —— 非 mac 侧栏完成绿点的抑制依赖它', () => {
    // 这四个上报点是侧栏「正在看的会话跑完不亮绿点」的唯一触发源:主进程的
    // shouldSmartSuppressSession 要求 appFocused && visibleSessionIds.has(id)。
    // 若这里再按 isAgentIslandSupported() 门住,非 mac 平台永远报不上台前会话,
    // 用户正看着的会话跑完仍挂绿点,必须切走再切回。守住「无平台门」这条不变量。
    for (const source of [
      mainLayoutSource,
      orcaSplitViewSource,
      orcaWorkerPanelSource,
      workdirBrowseRouteSource,
    ]) {
      expect(source).not.toContain('isAgentIslandSupported');
    }
    // 焦点门保留:窗口没聚焦时不构成「正在看」(主进程也会再校一次)。
    expect(mainLayoutSource).toContain('if (!document.hasFocus()) return;');
    expect(mainLayoutSource).toContain('if (isAgentIslandVisibleSessionOwnedByWorkdirBrowseRoute(location.pathname)) return;');
    expect(workdirBrowseRouteSource).toContain('window.electronAPI?.agentIsland?.setVisibleSession?.(agentIslandVisibleSessionId)');
    expect(orcaWorkerPanelSource).toContain('window.electronAPI?.agentIsland?.setVisibleSession?.(visibleSessionIds)');
    expect(orcaWorkerPanelSource).toContain('workerConversationVisible && workerSessionId && workerSessionId !== leadSessionId');
  });

  it('通知点击跳转后无条件上报台前会话,收起灵动岛/抑制绿点', () => {
    expect(mainLayoutSource).toContain(
      'const visibleSession = resolveAgentIslandVisibleSessionFromRouteTarget(target);',
    );
    expect(mainLayoutSource).toContain(
      'void window.electronAPI?.agentIsland?.setVisibleSession?.(visibleSession);',
    );
  });

  it('routes plugin setup navigation through the owning session view', () => {
    expect(mainLayoutSource).not.toContain('ghosts.onSetupNavigate');
    expect(ccAgentSessionViewSource).toContain(
      'if (!viewVisible || !sessionId || payload.sessionId !== sessionId) return;',
    );
    expect(ccAgentSessionViewSource).toContain(
      "navigate(`/plugins?ghost=${encodeURIComponent(payload.ghostId)}`);",
    );
    expect(ccAgentSessionViewSource).toContain("navigate('/settings?tab=providers');");
  });
});
