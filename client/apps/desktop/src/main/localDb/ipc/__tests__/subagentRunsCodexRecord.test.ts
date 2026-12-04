/**
 * Codex 子代理详情:用 Server 上的 harness 原件补上任务内容与回传结果。
 *
 * codex 的 Multi-Agent V2 只推 subAgentActivity(四字段),任务说明不在协议面里,所以
 * 详情页恒为空。这里验的是补段的三条边界:只补空值、只对 AWB-backed 的 codex 会话补、
 * 失败不改变原有结果。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  ipcHandlers: new Map<string, (event: unknown, payload: unknown) => unknown>(),
  getSubagentRunDetail: vi.fn(),
  listSubagentRuns: vi.fn(),
  getSubagentRunSessionTransport: vi.fn(),
  persistSubagentTaskUpdate: vi.fn(),
}));

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (event: unknown, payload: unknown) => unknown) => {
      h.ipcHandlers.set(channel, handler);
    }),
  },
}));
vi.mock('../../../appSessionState.js', () => ({
  getActiveDataOwnerPushStamp: () => ({ dataOwnerId: 'o', ownerGeneration: 1 }),
}));
vi.mock('../../../device-link/invoke-context.js', () => ({
  isDeviceLinkInvoke: () => false,
}));
vi.mock('../../../device-link/broadcast-tap.js', () => ({
  isDataOwnerBroadcastScopeCurrent: () => true,
}));
vi.mock('../../../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: vi.fn(),
  isTrustedAppRendererWindow: () => true,
}));
vi.mock('../../../logger.js', () => ({
  createLogger: () => ({ warn: () => {}, info: () => {}, error: () => {}, debug: () => {} }),
}));
vi.mock('../../subagentRuns.js', () => ({
  getSubagentRunDetail: h.getSubagentRunDetail,
  listSubagentRuns: h.listSubagentRuns,
  getSubagentRunSessionTransport: h.getSubagentRunSessionTransport,
  persistSubagentTaskUpdate: h.persistSubagentTaskUpdate,
}));

type Detail = Record<string, unknown>;

const TASK = '彻底摸清「测试报告」后端模块的现有实现。';
const ANSWER = '报告已给出：见 6 个小节。';

function codexRun(overrides: Detail = {}): Detail {
  return {
    id: 'run-1',
    parentSessionId: 'sess-1',
    provider: 'codex',
    logicalAgentId: 'call_00_x',
    identityAliases: ['call_00_x'],
    providerRunIds: ['01a0a830-9616-7f73-991d-74a409ee4d2e'],
    status: 'completed',
    title: '/root/explore_test_report',
    capabilities: { viewActivity: true, viewReturnedResult: true, viewFullTranscript: false },
    activity: [],
    startedAt: 1,
    updatedAt: 2,
    ...overrides,
  };
}

let registerSubagentRunsIpc: typeof import('../subagentRuns.js')['registerSubagentRunsIpc'];

async function invokeDetail(): Promise<Detail | null> {
  const handler = h.ipcHandlers.get('local-db:subagent-runs:detail');
  const res = (await handler?.({}, { sessionId: 'sess-1', provider: 'codex', runIdOrAlias: 'run-1' })) as {
    run: Detail | null;
  };
  return res.run;
}

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  h.ipcHandlers.clear();
  h.listSubagentRuns.mockResolvedValue({ runs: [] });
  h.getSubagentRunSessionTransport.mockResolvedValue({
    workingDir: 'awb://epm-platform',
    remoteHostId: 'awb',
  });
  ({ registerSubagentRunsIpc } = await import('../subagentRuns.js'));
});

describe('codex subagent detail record fill', () => {
  it('fills task content and returned result from the server record', async () => {
    h.getSubagentRunDetail.mockResolvedValue(codexRun());
    const readCodexSubagentRecord = vi.fn().mockResolvedValue({
      assignment: TASK,
      returnedResult: ANSWER,
    });
    registerSubagentRunsIpc({ readCodexSubagentRecord });

    const run = await invokeDetail();
    expect(run?.description).toBe(TASK);
    expect(run?.returnedResult).toBe(ANSWER);
    expect(readCodexSubagentRecord).toHaveBeenCalledWith({
      providerRunIds: ['01a0a830-9616-7f73-991d-74a409ee4d2e'],
      agentPath: '/root/explore_test_report',
    });
  });

  it('passes no agent path when the title is a tool name rather than a path', async () => {
    // V1 的 title 是工具名;拿它当收件人去匹配只会白试一次。
    h.getSubagentRunDetail.mockResolvedValue(codexRun({ title: 'spawn_agent' }));
    const readCodexSubagentRecord = vi.fn().mockResolvedValue({ assignment: TASK });
    registerSubagentRunsIpc({ readCodexSubagentRecord });

    await invokeDetail();
    expect(readCodexSubagentRecord).toHaveBeenCalledWith({
      providerRunIds: ['01a0a830-9616-7f73-991d-74a409ee4d2e'],
    });
  });

  it('never overwrites what the projection already had (V1 rich card keeps its prompt)', async () => {
    h.getSubagentRunDetail.mockResolvedValue(
      codexRun({ description: '库里已有的任务说明', returnedResult: '库里已有的结果' }),
    );
    const readCodexSubagentRecord = vi.fn().mockResolvedValue({
      assignment: TASK,
      returnedResult: ANSWER,
    });
    registerSubagentRunsIpc({ readCodexSubagentRecord });

    const run = await invokeDetail();
    expect(run?.description).toBe('库里已有的任务说明');
    expect(run?.returnedResult).toBe('库里已有的结果');
    // 两段都有就根本不用去读 Server。
    expect(readCodexSubagentRecord).not.toHaveBeenCalled();
  });

  it('does not present a mid-run reply as the returned result', async () => {
    h.getSubagentRunDetail.mockResolvedValue(codexRun({ status: 'running' }));
    const readCodexSubagentRecord = vi.fn().mockResolvedValue({
      assignment: TASK,
      returnedResult: ANSWER,
    });
    registerSubagentRunsIpc({ readCodexSubagentRecord });

    const run = await invokeDetail();
    expect(run?.description).toBe(TASK);
    expect(run?.returnedResult).toBeUndefined();
  });

  it('skips the lookup for a session whose records are not on the server', async () => {
    h.getSubagentRunDetail.mockResolvedValue(codexRun());
    h.getSubagentRunSessionTransport.mockResolvedValue({ workingDir: 'C:/local', remoteHostId: null });
    const readCodexSubagentRecord = vi.fn().mockResolvedValue({ assignment: TASK });
    registerSubagentRunsIpc({ readCodexSubagentRecord });

    const run = await invokeDetail();
    expect(run?.description).toBeUndefined();
    expect(readCodexSubagentRecord).not.toHaveBeenCalled();
  });

  it('treats an ssh project as server-backed too', async () => {
    // SSH 项目也是 AWB 项目:记录同样在 Server 的 scratch 工作区里。
    h.getSubagentRunDetail.mockResolvedValue(codexRun());
    h.getSubagentRunSessionTransport.mockResolvedValue({
      workingDir: 'ssh://host/srv/app',
      remoteHostId: 'ssh-host-1',
    });
    const readCodexSubagentRecord = vi.fn().mockResolvedValue({ assignment: TASK });
    registerSubagentRunsIpc({ readCodexSubagentRecord });

    const run = await invokeDetail();
    expect(run?.description).toBe(TASK);
  });

  it('leaves the detail untouched when the lookup fails', async () => {
    h.getSubagentRunDetail.mockResolvedValue(codexRun());
    const readCodexSubagentRecord = vi.fn().mockRejectedValue(new Error('rpc down'));
    registerSubagentRunsIpc({ readCodexSubagentRecord });

    const run = await invokeDetail();
    expect(run?.description).toBeUndefined();
    expect(run?.provider).toBe('codex');
  });

  it('does not touch claude-code runs', async () => {
    h.getSubagentRunDetail.mockResolvedValue(
      codexRun({ provider: 'claude-code', returnedResult: 'claude 的结果' }),
    );
    const readCodexSubagentRecord = vi.fn().mockResolvedValue({ assignment: TASK });
    registerSubagentRunsIpc({ readCodexSubagentRecord });

    const run = await invokeDetail();
    expect(run?.description).toBeUndefined();
    expect(readCodexSubagentRecord).not.toHaveBeenCalled();
  });

  it('stays inert without an injected resolver', async () => {
    h.getSubagentRunDetail.mockResolvedValue(codexRun());
    registerSubagentRunsIpc();
    const run = await invokeDetail();
    expect(run?.description).toBeUndefined();
    expect(h.getSubagentRunSessionTransport).not.toHaveBeenCalled();
  });
  it('does not present ciphertext already stored on the row, and drops it when nothing replaces it', async () => {
    h.getSubagentRunDetail.mockResolvedValue(
      codexRun({ description: 'gAAAAABq6UKIObvCNavmagdnYG_YvbavYPkks9QkVPLmVfltUYUtoKPgUsJYF5FfmAuETtDY-gTbN-wA-T9cxPCzUSVrt2Ex2AC5pW4v3Kw-zbBPy0Xi_ePZmtUThkTY7TR7nLghGvWYqb8y4Xk8J8R1xV4zAxaErl5pqswf3AACAZ5AO33-ITSv3l0iK1Y2M_D9FndYzo3_jbnGhxMeZAGI7Xk2jDsDaS1YPhvXSCJT6btE8jm6e9vB6vsMAXNZ0fdYmBBIZDSX0zzQyvu4VdXV2Dgi811xeX9B7DEzEdbhrvyEZL7WQawnbR6_KYNDwKYUzc2XmpR-aMIgFtvSiRmMrZ89xjTgkA==', returnedResult: ANSWER }),
    );
    registerSubagentRunsIpc({ readCodexSubagentRecord: vi.fn().mockResolvedValue(null) });

    const run = await invokeDetail();
    expect(run?.description).toBeUndefined();
    expect(run?.assignmentEncrypted).toBe(true);
    expect(run?.returnedResult).toBe(ANSWER);
  });

  it('replaces stored ciphertext with the readable record when one exists', async () => {
    h.getSubagentRunDetail.mockResolvedValue(codexRun({ description: 'gAAAAABq6UKIObvCNavmagdnYG_YvbavYPkks9QkVPLmVfltUYUtoKPgUsJYF5FfmAuETtDY-gTbN-wA-T9cxPCzUSVrt2Ex2AC5pW4v3Kw-zbBPy0Xi_ePZmtUThkTY7TR7nLghGvWYqb8y4Xk8J8R1xV4zAxaErl5pqswf3AACAZ5AO33-ITSv3l0iK1Y2M_D9FndYzo3_jbnGhxMeZAGI7Xk2jDsDaS1YPhvXSCJT6btE8jm6e9vB6vsMAXNZ0fdYmBBIZDSX0zzQyvu4VdXV2Dgi811xeX9B7DEzEdbhrvyEZL7WQawnbR6_KYNDwKYUzc2XmpR-aMIgFtvSiRmMrZ89xjTgkA==' }));
    registerSubagentRunsIpc({
      readCodexSubagentRecord: vi.fn().mockResolvedValue({ assignment: TASK }),
    });

    const run = await invokeDetail();
    expect(run?.description).toBe(TASK);
    expect(run?.assignmentEncrypted).toBeUndefined();
  });

  it('marks the assignment encrypted when the server record only holds ciphertext', async () => {
    h.getSubagentRunDetail.mockResolvedValue(codexRun());
    registerSubagentRunsIpc({
      readCodexSubagentRecord: vi.fn().mockResolvedValue({ assignmentEncrypted: true, returnedResult: ANSWER }),
    });

    const run = await invokeDetail();
    expect(run?.description).toBeUndefined();
    expect(run?.assignmentEncrypted).toBe(true);
    expect(run?.returnedResult).toBe(ANSWER);
  });

  it('does not mark encrypted when the row already has a readable assignment', async () => {
    h.getSubagentRunDetail.mockResolvedValue(codexRun({ description: TASK }));
    registerSubagentRunsIpc({
      readCodexSubagentRecord: vi.fn().mockResolvedValue({ assignmentEncrypted: true, returnedResult: ANSWER }),
    });

    const run = await invokeDetail();
    expect(run?.description).toBe(TASK);
    expect(run?.assignmentEncrypted).toBeUndefined();
  });
});
