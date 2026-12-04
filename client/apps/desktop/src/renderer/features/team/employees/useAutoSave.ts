/**
 * 停手自动存（照 Multica use-auto-save）：值和已存的值不一样就等 `delay` 毫秒再存；存的过程中又改了，只排队存最新的一份，
 * 慢的响应盖不掉新的请求。`flush` 立刻存（失焦、离开时用）；存失败不自动重试，等下一次改动或 `flush`。
 */
import { useCallback, useEffect, useRef, useState } from 'react';

export type AutoSaveStatus = 'idle' | 'saving' | 'saved' | 'error';

export function useAutoSave({
  value,
  savedValue,
  onSave,
  enabled = true,
  delay = 650,
}: {
  /** 现在表单里的值（序列化成字符串，好比较） */
  value: string;
  /** 服务端当前的值 */
  savedValue: string;
  onSave: (value: string) => Promise<void>;
  /** false 时不存（比如名称为空 / 重名） */
  enabled?: boolean;
  delay?: number;
}) {
  const [status, setStatus] = useState<AutoSaveStatus>('idle');
  const mounted = useRef(true);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saving = useRef(false);
  const queued = useRef<string | null>(null);
  const latest = useRef(value);
  const persisted = useRef(savedValue);
  const observedSaved = useRef(savedValue);
  const enabledRef = useRef(enabled);
  const onSaveRef = useRef(onSave);

  latest.current = value;
  enabledRef.current = enabled;
  onSaveRef.current = onSave;
  if (savedValue !== observedSaved.current) {
    observedSaved.current = savedValue;
    persisted.current = savedValue;
  }

  const run = useCallback(async (next: string) => {
    if (!enabledRef.current) return;
    if (saving.current) {
      queued.current = next;
      return;
    }
    if (next === persisted.current) return;
    saving.current = true;
    let ok = false;
    if (mounted.current) setStatus('saving');
    try {
      await onSaveRef.current(next);
      persisted.current = next;
      ok = true;
    } catch {
      if (mounted.current) setStatus('error');
    } finally {
      saving.current = false;
      const again = queued.current;
      queued.current = null;
      if (again !== null && again !== persisted.current) void run(again);
      else if (ok && mounted.current && enabledRef.current && next === latest.current) setStatus('saved');
    }
  }, []);

  const flush = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    void run(latest.current);
  }, [run]);

  useEffect(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    if (!enabled) {
      queued.current = null;
      setStatus('idle');
      return;
    }
    if (!saving.current && value === persisted.current) {
      return;
    }
    if (queued.current !== null) queued.current = value;
    setStatus('saving');
    timer.current = setTimeout(() => {
      timer.current = null;
      void run(latest.current);
    }, delay);
    return () => {
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
    };
  }, [delay, enabled, run, value]);

  useEffect(() => {
    // StrictMode 会先 cleanup 再 setup 一遍，每次挂上都要把它拨回 true
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);

  return { status, flush };
}
