import { beforeEach, describe, expect, it, vi } from 'vitest';

const awbReadFile = vi.fn();
const ingestRemoteTurnChangeSet = vi.fn(async (..._args: unknown[]) => undefined);
const beginLogicalWorkspace = vi.fn((..._args: unknown[]) => ({
  finish: () => [] as string[],
}));

vi.mock('../../turn-change-set/store.js', () => ({
  beginLogicalTurnChangeSetWorkspace: (...args: unknown[]) => beginLogicalWorkspace(...args),
  ingestRemoteTurnChangeSet: (...args: unknown[]) => ingestRemoteTurnChangeSet(...args),
}));

vi.mock('../fsBridge.js', () => ({
  parseAwbWorkdir: (workdir: string | null | undefined) => {
    const raw = (workdir ?? '').trim();
    if (raw.startsWith('awb://')) {
      return raw.slice('awb://'.length).split('/')[0] || 'default';
    }
    return raw || 'default';
  },
  awbReadFile: (...args: unknown[]) => awbReadFile(...args),
}));

/** 当前登录身份(operator + node 的指纹)。换账号 = 换这个值,token 续期不动它。 */
const identity = vi.hoisted(() => ({ current: 'awb:test' }));

vi.mock('../store.js', () => {
  const credentials = {
    user: 'user-bob',
    operator: 'bob',
    displayName: 'Bob',
    nodeId: 'node-b',
    nodeUrl: 'https://node-b.example',
    nodeAccessToken: 'node-token',
    nodeExpiresAt: 4_102_444_800_000,
  };
  return {
    readAwbSessionCredentials: () => credentials,
    captureAwbCredentialsContext: () => ({
      credentials,
      endpointId: identity.current,
      generation: 1,
    }),
    isAwbCredentialsIdentityCurrent: (context: { endpointId: string }) =>
      context.endpointId === identity.current,
  };
});

vi.mock('../../security/sensitivePath.js', () => ({
  detectSensitivePath: () => false,
}));

import {
  beginAwbRemoteTurnChangeCapture,
  clearAwbRemoteTurnChangeCapture,
  finalizeAwbRemoteTurnChangeCapture,
  noteAwbRemoteOpaqueWrite,
  recordAwbRemotePreimage,
} from '../remoteTurnChangeCapture.js';

describe('remoteTurnChangeCapture (per-path, original semantics)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    identity.current = 'awb:test';
    clearAwbRemoteTurnChangeCapture('sess-1');
  });

  it('begin does not read any workspace files', async () => {
    await beginAwbRemoteTurnChangeCapture({
      sessionId: 'sess-1',
      workDir: 'awb://agentim-recon-3',
      anchorClientId: 'client-1',
      agentKind: 'claude-code',
    });
    expect(awbReadFile).not.toHaveBeenCalled();
    expect(beginLogicalWorkspace).toHaveBeenCalled();
  });

  it('daemon preimage captures only that path, finalize diffs after', async () => {
    await beginAwbRemoteTurnChangeCapture({
      sessionId: 'sess-1',
      workDir: 'awb://agentim-recon-3',
      anchorClientId: 'client-1',
      agentKind: 'claude-code',
    });

    awbReadFile.mockResolvedValueOnce({ content: 'new\n', size: 4 }); // after

    recordAwbRemotePreimage('sess-1', 'src/main.go', { exists: true, text: 'old\n' });
    // preimage 来自 daemon,桌面不再回读 —— 回读会输给节点上的写盘。
    expect(awbReadFile).not.toHaveBeenCalled();

    await finalizeAwbRemoteTurnChangeCapture('sess-1', 'complete', 'turn-1');
    expect(awbReadFile).toHaveBeenCalledTimes(1);
    expect(awbReadFile).toHaveBeenCalledWith('awb://agentim-recon-3', 'src/main.go');
    expect(ingestRemoteTurnChangeSet).toHaveBeenCalledTimes(1);
    const ingested = ingestRemoteTurnChangeSet.mock.calls[0]?.[0] as unknown as {
      unifiedDiff: string;
      terminalState: string;
    };
    expect(ingested.terminalState).toBe('complete');
    expect(ingested.unifiedDiff).toContain('src/main.go');
    expect(ingested.unifiedDiff).toContain('old');
    expect(ingested.unifiedDiff).toContain('new');
  });

  it('reads after-images four at a time and keeps the diff in capture order', async () => {
    await beginAwbRemoteTurnChangeCapture({
      sessionId: 'sess-1',
      workDir: 'awb://agentim-recon-3',
      anchorClientId: 'client-1',
      agentKind: 'codex',
    });
    const names = ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt', 'f.txt'];
    for (const name of names) recordAwbRemotePreimage('sess-1', name, { exists: true, text: 'old\n' });

    let inFlight = 0;
    let peak = 0;
    awbReadFile.mockImplementation(async (_workdir: string, rel: string) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      // 后发的先回来：拼出来的 diff 仍要按记录顺序
      await new Promise((resolve) => setTimeout(resolve, 20 - names.indexOf(rel) * 3));
      inFlight -= 1;
      return { content: `new ${rel}\n`, size: 10 };
    });

    await finalizeAwbRemoteTurnChangeCapture('sess-1', 'complete', 'turn-1');
    expect(awbReadFile).toHaveBeenCalledTimes(6);
    expect(peak).toBe(4);
    const { unifiedDiff } = ingestRemoteTurnChangeSet.mock.calls[0]?.[0] as unknown as { unifiedDiff: string };
    const order = names.map((name) => unifiedDiff.indexOf(`diff --git a/${name}`));
    expect(order.every((pos) => pos >= 0)).toBe(true);
    expect([...order].sort((x, y) => x - y)).toEqual(order);
  });

  it('opaque write marks the turn incomplete without reading files', async () => {
    await beginAwbRemoteTurnChangeCapture({
      sessionId: 'sess-1',
      workDir: 'awb://agentim-recon-3',
      anchorClientId: 'client-1',
      agentKind: 'claude-code',
    });
    noteAwbRemoteOpaqueWrite('sess-1');
    expect(awbReadFile).not.toHaveBeenCalled();
    await finalizeAwbRemoteTurnChangeCapture('sess-1', 'complete', null);
    expect(ingestRemoteTurnChangeSet).toHaveBeenCalled();
    const ingested = ingestRemoteTurnChangeSet.mock.calls[0]?.[0] as unknown as {
      incompleteReasons: string[];
    };
    expect(ingested.incompleteReasons).toContain('opaque-tool');
  });

  // node token TTL 15 分钟,续期只 bump credentialsGeneration、不换身份。以前
  // finalize 按 generation 判,跨越一次续期的长回合整轮被静默丢掉 —— 用户看到
  // "明明编辑了,消息末尾的改动文件列表却没有它"。
  it('keeps the turn across a mid-turn node token refresh', async () => {
    await beginAwbRemoteTurnChangeCapture({
      sessionId: 'sess-1',
      workDir: 'awb://agentim-recon-3',
      anchorClientId: 'client-1',
      agentKind: 'claude-code',
    });
    awbReadFile.mockResolvedValueOnce({ content: 'new\n', size: 4 });
    recordAwbRemotePreimage('sess-1', 'src/main.go', { exists: true, text: 'old\n' });

    await finalizeAwbRemoteTurnChangeCapture('sess-1', 'complete', null);

    expect(ingestRemoteTurnChangeSet).toHaveBeenCalledTimes(1);
    const ingested = ingestRemoteTurnChangeSet.mock.calls[0]?.[0] as unknown as {
      unifiedDiff: string;
    };
    expect(ingested.unifiedDiff).toContain('src/main.go');
  });

  // register.ts 的 beginTurnChangeSetAtDispatch 把 session.agentKind 转发给这里,
  // 改动集的引擎归属只认这个值。
  it('tags the ingested change set with the caller-supplied agentKind', async () => {
    await beginAwbRemoteTurnChangeCapture({
      sessionId: 'sess-1',
      workDir: 'awb://agentim-recon-3',
      anchorClientId: 'client-1',
      agentKind: 'pi',
    });
    awbReadFile.mockResolvedValueOnce({ content: 'new\n', size: 4 });
    recordAwbRemotePreimage('sess-1', 'src/main.go', { exists: true, text: 'old\n' });

    await finalizeAwbRemoteTurnChangeCapture('sess-1', 'complete', 'turn-1');

    const ingested = ingestRemoteTurnChangeSet.mock.calls[0]?.[0] as unknown as {
      provider: string;
    };
    expect(ingested.provider).toBe('pi');
  });

  // SSH 项目也跑在 Server 的 scratch 工作区里,preimage 走同一条路。
  it('records preimage for an ssh:// project workdir', async () => {
    await beginAwbRemoteTurnChangeCapture({
      sessionId: 'sess-1',
      workDir: 'ssh://box/srv/app',
      anchorClientId: 'client-1',
      agentKind: 'claude-code',
    });
    awbReadFile.mockResolvedValueOnce({ content: 'new\n', size: 4 });
    recordAwbRemotePreimage('sess-1', 'Readme.md', { exists: true, text: 'old\n' });

    await finalizeAwbRemoteTurnChangeCapture('sess-1', 'complete', null);

    expect(ingestRemoteTurnChangeSet).toHaveBeenCalledTimes(1);
    const ingested = ingestRemoteTurnChangeSet.mock.calls[0]?.[0] as unknown as {
      unifiedDiff: string;
    };
    expect(ingested.unifiedDiff).toContain('Readme.md');
  });

  // 读不到的文件必须显式标出来,不能像以前那样静默少一行。
  it('marks the turn incomplete when the daemon could not read a preimage', async () => {
    await beginAwbRemoteTurnChangeCapture({
      sessionId: 'sess-1',
      workDir: 'awb://agentim-recon-3',
      anchorClientId: 'client-1',
      agentKind: 'claude-code',
    });
    recordAwbRemotePreimage('sess-1', 'src/big.bin', { unreadable: 'file-too-large' });

    await finalizeAwbRemoteTurnChangeCapture('sess-1', 'complete', null);

    const ingested = ingestRemoteTurnChangeSet.mock.calls[0]?.[0] as unknown as {
      incompleteReasons: string[];
    };
    expect(ingested.incompleteReasons).toContain('file-too-large');
  });

  // 换账号必须丢:AWB 的 workspace 路径随身份变,after 读到的会是另一个账号
  // 同名 workspace 的内容,不能落进旧会话的卡片。
  it('drops the turn when the logged-in operator changed mid-turn', async () => {
    await beginAwbRemoteTurnChangeCapture({
      sessionId: 'sess-1',
      workDir: 'awb://agentim-recon-3',
      anchorClientId: 'client-1',
      agentKind: 'claude-code',
    });
    awbReadFile.mockResolvedValueOnce({ content: 'new\n', size: 4 });
    recordAwbRemotePreimage('sess-1', 'src/main.go', { exists: true, text: 'old\n' });

    identity.current = 'awb:someone-else';
    await finalizeAwbRemoteTurnChangeCapture('sess-1', 'complete', null);

    expect(ingestRemoteTurnChangeSet).not.toHaveBeenCalled();
  });

  // 工作区外的文件（~/.claude 下的计划、/tmp、同前缀的另一个工作区）不能进卡片：
  // 记进来会把工作区外内容存进明细，撤销时还会写进本项目。
  it.each([
    '/data/operators/bob/home/.claude/settings.json',
    '/tmp/x.txt',
    '/data/operators/bob/workspaces/app-2/src/config.ts',
    'awb://app-2/src/config.ts',
    '../escape.txt',
  ])('ignores %s, which is outside workspace app', async (target) => {
    await beginAwbRemoteTurnChangeCapture({
      sessionId: 'sess-1',
      workDir: 'awb://app',
      anchorClientId: 'client-1',
      agentKind: 'claude-code',
    });
    recordAwbRemotePreimage('sess-1', target, { exists: true, text: 'SECRET\n' });
    await finalizeAwbRemoteTurnChangeCapture('sess-1', 'complete', null);

    expect(awbReadFile).not.toHaveBeenCalled();
    const ingested = ingestRemoteTurnChangeSet.mock.calls[0]?.[0] as unknown as {
      unifiedDiff: string;
      incompleteReasons: string[];
    };
    expect(ingested.incompleteReasons).toContain('outside-workspace');
    expect(ingested.unifiedDiff ?? '').not.toContain('SECRET');
  });

  it.each([
    ['/data/operators/bob/workspaces/app/src/main.go', 'src/main.go'],
    ['awb://app/src/main.go', 'src/main.go'],
    ['./src/main.go', 'src/main.go'],
  ])('maps %s to %s inside workspace app', async (target, rel) => {
    await beginAwbRemoteTurnChangeCapture({
      sessionId: 'sess-1',
      workDir: 'awb://app',
      anchorClientId: 'client-1',
      agentKind: 'claude-code',
    });
    awbReadFile.mockResolvedValueOnce({ content: 'new\n', size: 4 });
    recordAwbRemotePreimage('sess-1', target, { exists: true, text: 'old\n' });
    await finalizeAwbRemoteTurnChangeCapture('sess-1', 'complete', null);
    expect(awbReadFile).toHaveBeenCalledWith('awb://app', rel);
  });

  // 排队的下一条消息不能在上一轮还在读改后内容时就开跑：否则上一张卡会读到下一轮写的内容。
  it('next begin on the same workspace waits for the previous finalize to finish reading', async () => {
    awbReadFile.mockReset();
    await beginAwbRemoteTurnChangeCapture({
      sessionId: 'sess-1',
      workDir: 'awb://app',
      anchorClientId: 'client-1',
      agentKind: 'claude-code',
    });
    recordAwbRemotePreimage('sess-1', 'a.txt', { exists: true, text: 'old\n' });
    let releaseRead: (value: unknown) => void = () => {};
    awbReadFile.mockImplementationOnce(
      () => new Promise((resolve) => { releaseRead = resolve; }),
    );
    void finalizeAwbRemoteTurnChangeCapture('sess-1', 'complete', null);

    let begun = false;
    const nextBegin = beginAwbRemoteTurnChangeCapture({
      sessionId: 'sess-1',
      workDir: 'awb://app',
      anchorClientId: 'client-2',
      agentKind: 'claude-code',
    }).then(() => { begun = true; });
    await new Promise((r) => setTimeout(r, 10));
    expect(begun).toBe(false);

    releaseRead({ content: 'new\n', size: 4 });
    await nextBegin;
    expect(begun).toBe(true);
    expect(ingestRemoteTurnChangeSet).toHaveBeenCalledTimes(1);
    clearAwbRemoteTurnChangeCapture('sess-1');
  });

  it('a whole-file rewrite too slow to diff is skipped instead of freezing the main process', async () => {
    await beginAwbRemoteTurnChangeCapture({
      sessionId: 'sess-1',
      workDir: 'awb://agentim-recon-3',
      anchorClientId: 'client-1',
      agentKind: 'claude-code',
    });
    // 1 万行整个重写：不设上限时 jsdiff 要算几十秒
    const before = Array.from({ length: 10_000 }, (_, i) => `old line ${i}\n`).join('');
    const after = Array.from({ length: 10_000 }, (_, i) => `new line ${i}\n`).join('');
    recordAwbRemotePreimage('sess-1', 'big.txt', { exists: true, text: before });
    recordAwbRemotePreimage('sess-1', 'small.txt', { exists: true, text: 'old\n' });
    awbReadFile.mockImplementation(async (_workdir: string, rel: string) =>
      rel === 'big.txt' ? { content: after, size: after.length } : { content: 'new\n', size: 4 },
    );
    const started = performance.now();
    await finalizeAwbRemoteTurnChangeCapture('sess-1', 'complete', 'turn-1');
    expect(performance.now() - started).toBeLessThan(3_000);
    const ingested = ingestRemoteTurnChangeSet.mock.calls[0]?.[0] as unknown as {
      unifiedDiff: string;
      incompleteReasons: string[];
    };
    expect(ingested.incompleteReasons).toContain('diff-too-large');
    expect(ingested.unifiedDiff).not.toContain('big.txt');
    expect(ingested.unifiedDiff).toContain('small.txt');
  });
});
