import { describe, expect, it } from 'vitest';

import type { Session } from '@/lib/ccAgent.types';
import { toUsageHistoryPayload, toUsageTaskRows } from '../useAwbUsageHistory';

const raw = {
  daily: [],
  daily_by_engine_model: [
    { day: '2026-10-08', engine: 'claude', model: 'claude-x', input_tokens: 100, output_tokens: 10, cache_read_tokens: 50, cache_creation_tokens: 5 },
    { day: '2026-10-09', engine: 'codex', model: 'gpt-y', input_tokens: 40, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 },
    { day: '2026-10-09', engine: 'claude', model: 'claude-x', input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 },
  ],
  tasks: [
    { session_id: 'sess_cc', total_tokens: 2, title: 'server cc', engine: 'claude', auth_mode: 'claude_subscription', resume_id: 'uuid-cc', model: 'claude-x', last_active_at: '2026-10-09T10:00:00+08:00' },
    { session_id: 'sess_cx', total_tokens: 40, title: 'server cx', engine: 'codex', auth_mode: 'claude_subscription', resume_id: 'thread-cx', model: 'gpt-y', last_active_at: '2026-10-09T11:00:00+08:00' },
    { session_id: 'sess_far', total_tokens: 7, title: '别的电脑', engine: 'claude', auth_mode: 'gateway', resume_id: null, model: 'claude-x', last_active_at: '2026-10-09T09:00:00+08:00' },
    // 桌面建的 Server 会话 title 就是桌面会话 id。
    { session_id: 'sess_byid', total_tokens: 3, title: '11111111-2222-3333-4444-555555555555', engine: 'codex', resume_id: 'thread-new', model: 'gpt-y', last_active_at: '2026-10-09T08:00:00+08:00' },
    { session_id: 'sess_gone', total_tokens: 1, title: '99999999-2222-3333-4444-555555555555', engine: 'claude', resume_id: null, model: 'claude-x', last_active_at: '2026-10-09T08:00:00+08:00' },
  ],
};

function session(over: Partial<Session>): Session {
  return { title: '', model: '', contextTokens: 0, contextWindow: 0, ...over } as Session;
}

describe('toUsageHistoryPayload', () => {
  const sessions = [
    // Claude 会话本地落的是 awb:<sess> 绑定；Codex 会话这一列被 threadId 覆盖。
    session({ id: 'local-cc', sdkSessionId: 'awb:sess_cc', title: '本机 cc', contextTokens: 50, contextWindow: 200 }),
    session({ id: 'local-cx', sdkSessionId: 'thread-cx', title: '本机 cx' }),
    session({ id: '11111111-2222-3333-4444-555555555555', sdkSessionId: null, title: '按 id 对上' }),
  ];
  const payload = toUsageHistoryPayload(raw, '2026-10-09')!;
  const tasks = toUsageTaskRows(raw.tasks, sessions);

  it('maps engines to agent kinds and keeps token components', () => {
    expect(payload.modelDaily.map((r) => [r.day, r.agentKind, r.model, r.tokens])).toEqual([
      ['2026-10-08', 'claude-code', 'claude-x', 165],
      ['2026-10-09', 'codex', 'gpt-y', 40],
      ['2026-10-09', 'claude-code', 'claude-x', 2],
    ]);
    expect(payload.days).toEqual([
      expect.objectContaining({ day: '2026-10-08', tokens: 165 }),
      expect.objectContaining({ day: '2026-10-09', tokens: 42 }),
    ]);
    expect(payload.totals.todayTokens).toBe(42);
    const cc = payload.models.find((m) => m.agentKind === 'claude-code')!;
    expect([cc.inputTokens, cc.outputTokens, cc.cacheReadTokens, cc.cacheCreateTokens]).toEqual([101, 11, 50, 5]);
  });

  it('matches server sessions to local ones by binding or resume id', () => {
    const byKey = new Map(tasks.map((t) => [t.taskKey, t]));
    expect(byKey.get('sess_cc')).toMatchObject({ deviceId: 'local', sessionId: 'local-cc', title: '本机 cc', contextTokens: 50, contextWindow: 200 });
    expect(byKey.get('sess_cx')).toMatchObject({ deviceId: 'local', sessionId: 'local-cx', title: '本机 cx' });
    expect(byKey.get('sess_far')).toMatchObject({ deviceId: 'server', sessionId: 'sess_far', title: '别的电脑' });
    expect(byKey.get('sess_byid')).toMatchObject({ deviceId: 'local', sessionId: '11111111-2222-3333-4444-555555555555', title: '按 id 对上' });
    // 本机没有的桌面会话：Server title 只是会话 id，不显示。
    expect(byKey.get('sess_gone')).toMatchObject({ deviceId: 'server', title: '' });
    expect(byKey.get('sess_cx')!.lastActiveAt).toBe(Date.parse('2026-10-09T11:00:00+08:00'));
    expect(byKey.get('sess_cx')!.tokens).toBe(40);
  });

  it('labels the provider by the auth mode recorded with the last turn', () => {
    const provider = new Map(tasks.map((t) => [t.taskKey, t.provider]));
    expect(provider.get('sess_cc')).toBe('Anthropic');
    expect(provider.get('sess_cx')).toBe('ChatGPT');
    expect(provider.get('sess_far')).toBe('Kwork');
    // 记认证模式之前的老用量：不知道当时走的哪条通道。
    expect(provider.get('sess_gone')).toBeNull();
  });

  it('rejects payloads without the history fields (old Server)', () => {
    expect(toUsageHistoryPayload({ daily: [] }, '2026-10-09')).toBeNull();
  });
});
