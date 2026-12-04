import { describe, expect, it, vi } from 'vitest';
import { createFileSaveCoordinator } from '../features/cc-agent/workdir-browse/lib/fileSaveCoordinator';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
function fixture(initial = 'before') {
  let value = initial;
  let baseline = initial;
  let external = initial;
  let dirty = false;
  const requests: Array<{ content: string; done: ReturnType<typeof deferred<{ ok: true; size: number; mtimeMs: number }>> }> = [];
  const committed = vi.fn((content: string, changed: boolean) => { baseline = content; external = content; dirty = changed; });
  const failed = vi.fn();
  const coordinator = createFileSaveCoordinator({
    read: () => ({ value, baseline, external }),
    write: (content) => {
      const done = deferred<{ ok: true; size: number; mtimeMs: number }>();
      requests.push({ content, done });
      return done.promise;
    },
    committed,
    failed,
    externalChangeMessage: () => 'external change',
    saving: vi.fn(),
  });
  return { coordinator, requests, committed, failed, edit: (next: string) => { value = next; dirty = next !== baseline; }, external: (next: string) => { external = next; }, state: () => ({ value, baseline, dirty }) };
}
const tick = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };
const finish = (request: ReturnType<typeof fixture>['requests'][number]) => request.done.resolve({ ok: true, size: request.content.length, mtimeMs: 1 });

describe('file save coordinator (the FileBodyView save path)', () => {
  it('keeps edits made during an awaited write dirty instead of reverting them', async () => {
    const f = fixture(); f.edit('A');
    const save = f.coordinator.save(); await tick();
    f.edit('A+B'); finish(f.requests[0]);
    expect(await save).toBe(false);
    expect(f.state()).toEqual({ value: 'A+B', baseline: 'A', dirty: true });
    expect(f.committed).toHaveBeenCalledWith('A', true, expect.objectContaining({ size: 1 }), {});
  });
  it('serializes concurrent save callers and writes the latest input after the first response', async () => {
    const f = fixture(); f.edit('A');
    const first = f.coordinator.save(); await tick();
    f.edit('B'); const second = f.coordinator.save(); await tick();
    expect(f.requests).toHaveLength(1);
    finish(f.requests[0]); await first; await tick();
    expect(f.requests.map((r) => r.content)).toEqual(['A', 'B']);
    finish(f.requests[1]); expect(await second).toBe(true);
    expect(f.state().dirty).toBe(false);
  });
  it('does not skip a queued revert to the pre-save baseline', async () => {
    const f = fixture(); f.edit('A');
    const first = f.coordinator.save(); await tick();
    f.edit('before'); const second = f.coordinator.save();
    finish(f.requests[0]); await first; await tick();
    expect(f.requests[1].content).toBe('before');
    finish(f.requests[1]); expect(await second).toBe(true);
  });
  it('retains CRLF when saving LF editor values and ignores equivalent clean values', async () => {
    const f = fixture('a\r\nb\r\n'); f.edit('a\nb\n');
    expect(await f.coordinator.save()).toBe(true); expect(f.requests).toHaveLength(0);
    f.edit('a\nc\n'); const save = f.coordinator.save(); await tick();
    expect(f.requests[0].content).toBe('a\r\nc\r\n');
    finish(f.requests[0]); expect(await save).toBe(true);
  });
  it('keeps guardExternalChange fail-closed and allows a later explicit retry', async () => {
    const f = fixture(); f.edit('A'); f.external('other writer');
    expect(await f.coordinator.save({ guardExternalChange: true })).toBe(false);
    expect(f.requests).toHaveLength(0); expect(f.failed).toHaveBeenCalledWith('external change');
    const retry = f.coordinator.save(); await tick(); finish(f.requests[0]); expect(await retry).toBe(true);
  });
  it('flushes markdown trailing input through the same queue even after its editor unmounts', async () => {
    const f = fixture(); f.edit('# A');
    const first = f.coordinator.save({ guardExternalChange: true }); await tick();
    f.edit('# A\ntrailing'); const flush = f.coordinator.save({ guardExternalChange: true });
    finish(f.requests[0]); await first; await tick();
    expect(f.requests[1].content).toBe('# A\ntrailing'); finish(f.requests[1]);
    expect(await flush).toBe(true);
  });
});
