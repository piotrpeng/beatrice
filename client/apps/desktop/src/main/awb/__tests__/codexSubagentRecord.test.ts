/**
 * Codex 子代理记录的提取与回读。
 *
 * fixture 按 rust-v0.145.0 的真实落盘形状构造(2026-09-16 远程 lab 实测):
 * 子线程 rollout 第一条 `agent_message` 的 `encrypted_content` 就是 spawn 的任务说明
 * 原文,最后一条 assistant `message` 是子代理的答复。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const listTranscripts = vi.fn();
const readTranscriptChunk = vi.fn();

vi.mock('../fsBridge.js', () => ({
  awbListTranscripts: (...args: unknown[]) => listTranscripts(...args),
  awbReadTranscriptChunk: (...args: unknown[]) => readTranscriptChunk(...args),
}));

vi.mock('../../logger.js', () => ({
  createLogger: () => ({ warn: () => {}, info: () => {}, error: () => {}, debug: () => {} }),
}));

type Mod = typeof import('../codexSubagentRecord');

const THREAD = '01a0a830-9616-7f73-991d-74a409ee4d2e';
const PATH = `/data/operators/marcus/home/.xdt-server/v1/codex-home/sessions/2026/09/16/rollout-2026-09-16T03-09-11-${THREAD}.jsonl`;
const TASK = '彻底摸清「测试报告」后端模块的现有实现。';
const ANSWER = '报告已给出：见 6 个小节。';

function line(value: unknown): string {
  return JSON.stringify(value);
}

/** 子线程 rollout:spawn 任务说明 + 收口答复。 */
function childRollout(): string {
  return [
    line({ timestamp: 't', type: 'session_meta', payload: { id: THREAD } }),
    line({
      timestamp: 't',
      type: 'response_item',
      payload: {
        type: 'agent_message',
        author: '/root',
        recipient: '/root/explore_test_report',
        content: [
          {
            type: 'input_text',
            text: 'Message Type: NEW_TASK\nTask name: /root/explore_test_report\nSender: /root\nPayload:\n',
          },
          { type: 'encrypted_content', encrypted_content: TASK },
        ],
      },
    }),
    line({
      timestamp: 't',
      type: 'response_item',
      payload: {
        type: 'message',
        id: 'item_1',
        role: 'assistant',
        content: [{ type: 'output_text', text: ANSWER }],
      },
    }),
  ].join('\n');
}

let mod: Mod;

beforeEach(async () => {
  vi.resetModules();
  listTranscripts.mockReset();
  readTranscriptChunk.mockReset();
  mod = await import('../codexSubagentRecord');
  mod.__resetCodexSubagentRecordCacheForTests();
});

afterEach(() => {
  mod.__resetCodexSubagentRecordCacheForTests();
});

describe('agentMessageBody', () => {
  it('takes the plaintext body out of encrypted_content', () => {
    expect(
      mod.agentMessageBody([
        { type: 'input_text', text: 'Message Type: NEW_TASK\nPayload:\n' },
        { type: 'encrypted_content', encrypted_content: TASK },
      ]),
    ).toBe(TASK);
  });

  it('falls back to an input_text body that follows the Payload marker', () => {
    expect(
      mod.agentMessageBody([
        { type: 'input_text', text: `Message Type: NEW_TASK\nTask name: x\nPayload:\n${TASK}` },
      ]),
    ).toBe(TASK);
  });

  it('returns nothing when only the envelope was written', () => {
    // 加密内容真被剥掉时只剩信封。把信封当任务内容比留空更糟:用户会以为子代理收到的就是它。
    expect(
      mod.agentMessageBody([
        { type: 'input_text', text: 'Message Type: NEW_TASK\nTask name: x\nPayload:\n' },
      ]),
    ).toBeUndefined();
  });

  it('rejects an OpenAI ciphertext payload instead of showing it as the task', () => {
    // 上游下发的 gAAAAA 密文本地解不开,展示出来会让用户以为子代理收到的就是它。
    expect(
      mod.agentMessageBody([
        { type: 'input_text', text: 'Message Type: NEW_TASK\nPayload:\n' },
        { type: 'encrypted_content', encrypted_content: 'gAAAAABq6UKIObvCNavmagdnYG_YvbavYPkks9QkVPLmVfltUYUtoKPgUsJYF5FfmAuETtDY-gTbN-wA-T9cxPCzUSVrt2Ex2AC5pW4v3Kw-zbBPy0Xi_ePZmtUThkTY7TR7nLghGvWYqb8y4Xk8J8R1xV4zAxaErl5pqswf3AACAZ5AO33-ITSv3l0iK1Y2M_D9FndYzo3_jbnGhxMeZAGI7Xk2jDsDaS1YPhvXSCJT6btE8jm6e9vB6vsMAXNZ0fdYmBBIZDSX0zzQyvu4VdXV2Dgi811xeX9B7DEzEdbhrvyEZL7WQawnbR6_KYNDwKYUzc2XmpR-aMIgFtvSiRmMrZ89xjTgkA==' },
      ]),
    ).toBeUndefined();
  });

  it('rejects content that decoded into replacement characters', () => {
    expect(
      mod.agentMessageBody([{ type: 'encrypted_content', encrypted_content: '\uFFFD'.repeat(40) }]),
    ).toBeUndefined();
    expect(mod.agentMessageBody([{ type: 'encrypted_content', encrypted_content: '   ' }])).toBeUndefined();
    expect(mod.agentMessageBody('not-an-array')).toBeUndefined();
  });
});

describe('extractAssignmentFromRollout', () => {
  it('reads the spawn task from the first agent message', () => {
    expect(mod.extractAssignmentFromRollout(childRollout())).toBe(TASK);
  });

  it('prefers the message addressed to this agent path', () => {
    const extra = line({
      type: 'response_item',
      payload: {
        type: 'agent_message',
        author: '/root',
        recipient: '/root/other',
        content: [{ type: 'encrypted_content', encrypted_content: '别的子代理的任务' }],
      },
    });
    const fixture = `${childRollout()}\n${extra}`;
    expect(mod.extractAssignmentFromRollout(fixture, '/root/explore_test_report')).toBe(TASK);
  });

  it('ignores non-agent messages and unparseable lines', () => {
    // 尾读从半行开始是常态,半行不能把结果打成 undefined。
    const fixture = `{"type":"response_item","payload":{"type":"agent_message"\n${childRollout()}`;
    expect(mod.extractAssignmentFromRollout(fixture)).toBe(TASK);
  });
});

describe('isAssignmentEncryptedInRollout', () => {
  function rolloutWith(encrypted: string, recipient = '/root/explore_test_report'): string {
    return line({
      timestamp: 't',
      type: 'response_item',
      payload: {
        type: 'agent_message',
        author: '/root',
        recipient,
        content: [
          { type: 'input_text', text: 'Message Type: NEW_TASK\nPayload:\n' },
          { type: 'encrypted_content', encrypted_content: encrypted },
        ],
      },
    });
  }

  it('flags a spawn task that was only recorded as OpenAI ciphertext', () => {
    expect(mod.isAssignmentEncryptedInRollout(rolloutWith('gAAAAABq6UKIObvCNavmagdnYG_YvbavYPkks9QkVPLmVfltUYUtoKPgUsJYF5FfmAuETtDY-gTbN-wA-T9cxPCzUSVrt2Ex2AC5pW4v3Kw-zbBPy0Xi_ePZmtUThkTY7TR7nLghGvWYqb8y4Xk8J8R1xV4zAxaErl5pqswf3AACAZ5AO33-ITSv3l0iK1Y2M_D9FndYzo3_jbnGhxMeZAGI7Xk2jDsDaS1YPhvXSCJT6btE8jm6e9vB6vsMAXNZ0fdYmBBIZDSX0zzQyvu4VdXV2Dgi811xeX9B7DEzEdbhrvyEZL7WQawnbR6_KYNDwKYUzc2XmpR-aMIgFtvSiRmMrZ89xjTgkA=='))).toBe(true);
  });

  it('does not flag a plaintext spawn task (gateway mode)', () => {
    expect(mod.isAssignmentEncryptedInRollout(childRollout())).toBe(false);
  });

  it('judges the message addressed to this agent path, not an earlier one', () => {
    const content = [rolloutWith(TASK, '/root/other'), rolloutWith('gAAAAABq6UKIObvCNavmagdnYG_YvbavYPkks9QkVPLmVfltUYUtoKPgUsJYF5FfmAuETtDY-gTbN-wA-T9cxPCzUSVrt2Ex2AC5pW4v3Kw-zbBPy0Xi_ePZmtUThkTY7TR7nLghGvWYqb8y4Xk8J8R1xV4zAxaErl5pqswf3AACAZ5AO33-ITSv3l0iK1Y2M_D9FndYzo3_jbnGhxMeZAGI7Xk2jDsDaS1YPhvXSCJT6btE8jm6e9vB6vsMAXNZ0fdYmBBIZDSX0zzQyvu4VdXV2Dgi811xeX9B7DEzEdbhrvyEZL7WQawnbR6_KYNDwKYUzc2XmpR-aMIgFtvSiRmMrZ89xjTgkA==')].join('\n');
    expect(mod.isAssignmentEncryptedInRollout(content, '/root/explore_test_report')).toBe(true);
    expect(mod.isAssignmentEncryptedInRollout(content, '/root/other')).toBe(false);
  });
});

describe('extractReturnedResultFromRollout', () => {
  it('takes the last assistant reply', () => {
    expect(mod.extractReturnedResultFromRollout(childRollout())).toBe(ANSWER);
  });

  it('keeps the later reply when the child answered more than once', () => {
    const later = line({
      type: 'response_item',
      payload: {
        type: 'message',
        id: 'item_2',
        role: 'assistant',
        content: [{ type: 'output_text', text: '第二版答复' }],
      },
    });
    expect(mod.extractReturnedResultFromRollout(`${childRollout()}\n${later}`)).toBe('第二版答复');
  });

  it('has nothing before the child answered', () => {
    const spawnOnly = childRollout().split('\n').slice(0, 2).join('\n');
    expect(mod.extractReturnedResultFromRollout(spawnOnly)).toBeUndefined();
  });
});

describe('readCodexSubagentRecord', () => {
  beforeEach(() => {
    listTranscripts.mockResolvedValue({
      files: [{ path: PATH, sizeBytes: 4096, mtimeMs: 1 }],
      truncated: false,
    });
  });

  it('looks the child rollout up by thread id and returns both fields', async () => {
    readTranscriptChunk.mockImplementation(async (_agent: string, _path: string, offset: number) => ({
      path: PATH,
      sizeBytes: 4096,
      mtimeMs: 1,
      offset,
      nextOffset: 4096,
      eof: true,
      reset: false,
      content: childRollout(),
    }));

    const record = await mod.readCodexSubagentRecord({
      providerRunIds: [THREAD],
      agentPath: '/root/explore_test_report',
    });
    expect(record).toEqual({ assignment: TASK, returnedResult: ANSWER });
    expect(listTranscripts).toHaveBeenCalledWith('codex');
  });

  it('reports an encrypted assignment instead of returning the ciphertext', async () => {
    const encrypted = childRollout().replace(JSON.stringify(TASK), JSON.stringify('gAAAAABq6UKIObvCNavmagdnYG_YvbavYPkks9QkVPLmVfltUYUtoKPgUsJYF5FfmAuETtDY-gTbN-wA-T9cxPCzUSVrt2Ex2AC5pW4v3Kw-zbBPy0Xi_ePZmtUThkTY7TR7nLghGvWYqb8y4Xk8J8R1xV4zAxaErl5pqswf3AACAZ5AO33-ITSv3l0iK1Y2M_D9FndYzo3_jbnGhxMeZAGI7Xk2jDsDaS1YPhvXSCJT6btE8jm6e9vB6vsMAXNZ0fdYmBBIZDSX0zzQyvu4VdXV2Dgi811xeX9B7DEzEdbhrvyEZL7WQawnbR6_KYNDwKYUzc2XmpR-aMIgFtvSiRmMrZ89xjTgkA=='));
    listTranscripts.mockResolvedValue({ files: [{ path: PATH, sizeBytes: encrypted.length, mtimeMs: 1 }], truncated: false });
    readTranscriptChunk.mockResolvedValue({ path: PATH, sizeBytes: encrypted.length, mtimeMs: 1, offset: 0, nextOffset: encrypted.length, eof: true, reset: false, content: encrypted });

    const record = await mod.readCodexSubagentRecord({ providerRunIds: [THREAD] });
    expect(record).toEqual({ assignmentEncrypted: true, returnedResult: ANSWER });
  });

  it('returns null when no rollout matches the thread id', async () => {
    listTranscripts.mockResolvedValue({
      files: [{ path: '/x/rollout-2026-01-01T00-00-00-ffffffff-ffff-ffff-ffff-ffffffffffff.jsonl', sizeBytes: 10, mtimeMs: 1 }],
      truncated: false,
    });
    expect(await mod.readCodexSubagentRecord({ providerRunIds: [THREAD] })).toBeNull();
    expect(readTranscriptChunk).not.toHaveBeenCalled();
  });

  it('does not read anything without a thread id', async () => {
    expect(await mod.readCodexSubagentRecord({ providerRunIds: [] })).toBeNull();
    expect(listTranscripts).not.toHaveBeenCalled();
  });

  it('swallows a Server failure instead of breaking the detail read', async () => {
    listTranscripts.mockRejectedValue(new Error('AWB_NOT_CONFIGURED'));
    expect(await mod.readCodexSubagentRecord({ providerRunIds: [THREAD] })).toBeNull();
  });

  it('reads head and tail separately for a large rollout', async () => {
    const sizeBytes = 8 * 1024 * 1024;
    listTranscripts.mockResolvedValue({ files: [{ path: PATH, sizeBytes, mtimeMs: 1 }], truncated: false });
    readTranscriptChunk.mockImplementation(async (_a: string, _p: string, offset: number) => ({
      path: PATH,
      sizeBytes,
      mtimeMs: 1,
      offset,
      nextOffset: sizeBytes,
      eof: offset > 0,
      reset: false,
      content: offset === 0 ? childRollout() : `\n${line({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: ANSWER }] } })}`,
    }));

    const record = await mod.readCodexSubagentRecord({ providerRunIds: [THREAD] });
    expect(record).toEqual({ assignment: TASK, returnedResult: ANSWER });
    expect(readTranscriptChunk).toHaveBeenCalledTimes(2);
    expect(readTranscriptChunk.mock.calls[0]?.[2]).toBe(0);
    expect(readTranscriptChunk.mock.calls[1]?.[2]).toBeGreaterThan(0);
  });

  it('reuses the finished record instead of re-reading on every poll', async () => {
    readTranscriptChunk.mockImplementation(async (_a: string, _p: string, offset: number) => ({
      path: PATH,
      sizeBytes: 4096,
      mtimeMs: 1,
      offset,
      nextOffset: 4096,
      eof: true,
      reset: false,
      content: childRollout(),
    }));

    await mod.readCodexSubagentRecord({ providerRunIds: [THREAD] });
    await mod.readCodexSubagentRecord({ providerRunIds: [THREAD] });
    expect(listTranscripts).toHaveBeenCalledTimes(1);
  });
});
