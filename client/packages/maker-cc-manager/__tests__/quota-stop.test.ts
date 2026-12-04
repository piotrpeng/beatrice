import { describe, expect, it } from 'vitest';

import { AWB_QUOTA_STOP_FIELD } from '../src/protocol.js';
import { SessionRegistry, type SdkQueryFactory, type SdkQueryLike } from '../src/session-registry.js';

/** 一轮:收到输入后吐一条 assistant,停在那里直到 interrupt,再吐 result。 */
function buildFactory(calls: { interrupt: number; stopTask: string[] }): SdkQueryFactory {
  return (opts): SdkQueryLike => {
    let release: (() => void) | undefined;
    async function* gen(): AsyncGenerator<unknown> {
      yield { type: 'system', subtype: 'init', session_id: 'sdk-uuid', cwd: opts.cwd, model: opts.model };
      for await (const _ of opts.inputStream) {
        yield { type: 'system', subtype: 'task_started', task_id: 'bg1', session_id: 'sdk-uuid' };
        yield { type: 'assistant', session_id: 'sdk-uuid', message: { id: 'msg_1', content: [] } };
        await new Promise<void>((r) => {
          release = r;
        });
        yield { type: 'result', subtype: 'success', is_error: false, result: 'partial', session_id: 'sdk-uuid' };
      }
    }
    const g = gen();
    return {
      [Symbol.asyncIterator]: () => g,
      async interrupt() {
        calls.interrupt += 1;
        release?.();
      },
      async stopTask(taskId: string) {
        calls.stopTask.push(taskId);
      },
      async setModel() {},
      async setPermissionMode() {},
      async applyFlagSettings() {},
    };
  };
}

const tick = () => new Promise((r) => setTimeout(r, 20));

describe('quotaStop', () => {
  it('停掉在跑的一轮和后台任务,这一轮以额度错误收尾', async () => {
    const calls = { interrupt: 0, stopTask: [] as string[] };
    const registry = new SessionRegistry({ sdkQueryFactory: buildFactory(calls) });
    const session = await registry.create({ sessionId: 's1', cwd: '/repo', model: 'm', env: {} });
    const events: unknown[] = [];
    await registry.attach('s1', (kind, n) => {
      if (kind === 'event') events.push((n as { message: unknown }).message);
    });
    registry.sendMessage('s1', { type: 'user', message: { role: 'user', content: 'go' } });
    await tick();

    const stopped = await registry.quotaStop('s1', { message: '本档 token 额度已用完', resetAt: 1_700_000_000_000 });
    await tick();

    expect(stopped).toBe(true);
    expect(calls).toEqual({ interrupt: 1, stopTask: ['bg1'] });
    const tail = events.slice(-2) as Array<Record<string, unknown>>;
    expect(tail[0]).toMatchObject({
      type: 'assistant',
      error: 'awb_quota_exceeded',
      [AWB_QUOTA_STOP_FIELD]: { code: 'QUOTA_EXCEEDED', resetAt: 1_700_000_000_000 },
      message: { content: [{ type: 'text', text: '本档 token 额度已用完' }] },
    });
    expect(tail[1]).toMatchObject({ type: 'result', is_error: true, subtype: 'error_during_execution' });
    expect(session.alive).toBe(true);
    expect(session.quotaStop).toBeNull();
  });

  it('空闲会话什么都不停', async () => {
    const calls = { interrupt: 0, stopTask: [] as string[] };
    const registry = new SessionRegistry({ sdkQueryFactory: buildFactory(calls) });
    await registry.create({ sessionId: 's2', cwd: '/repo', model: 'm', env: {} });
    await tick();

    expect(await registry.quotaStop('s2', { message: 'x', resetAt: null })).toBe(false);
    expect(calls).toEqual({ interrupt: 0, stopTask: [] });
  });
});
