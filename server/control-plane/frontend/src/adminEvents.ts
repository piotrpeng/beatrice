import { useEffect, useRef, useState } from "react";

type AdminEvent = { type: "ready" } | { type: "changed"; topic: string; id: string | null };
type Subscriber = (event: AdminEvent) => void;
type Matcher = (topic: string, id: string | null) => boolean;

const feeds = new Map<string, { listeners: Set<Subscriber>; abort: AbortController }>();

async function consume(token: string, signal: AbortSignal, notify: Subscriber): Promise<void> {
  let delay = 500;
  while (!signal.aborted) {
    try {
      const response = await fetch("/admin/events", {
        headers: { Authorization: `Bearer ${token}`, Accept: "text/event-stream" }, signal,
      });
      if (response.status === 401 || response.status === 403) return;
      if (!response.ok || !response.body) throw new Error("Admin event stream unavailable");
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "";
      try {
        while (!signal.aborted) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += value;
          let end = buffer.indexOf("\n\n");
          while (end >= 0) {
            const frame = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            if (frame.startsWith("data: ")) {
              const event = JSON.parse(frame.slice(6)) as AdminEvent;
              if (event.type === "ready" || event.type === "changed") {
                delay = 500;
                notify(event);
              }
            }
            end = buffer.indexOf("\n\n");
          }
        }
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    } catch {
      if (signal.aborted) return;
    }
    if (signal.aborted) return;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, delay);
      signal.addEventListener("abort", done, { once: true });
    });
    delay = Math.min(delay * 2, 10_000);
  }
}

function listen(token: string, listener: Subscriber): () => void {
  let feed = feeds.get(token);
  if (!feed) {
    const listeners = new Set<Subscriber>();
    const abort = new AbortController();
    feed = { listeners, abort };
    feeds.set(token, feed);
    void consume(token, abort.signal, (event) => {
      for (const subscriber of listeners) subscriber(event);
    });
  }
  const current = feed;
  current.listeners.add(listener);
  return () => {
    current.listeners.delete(listener);
    if (!current.listeners.size) {
      current.abort.abort();
      feeds.delete(token);
    }
  };
}

export function useAdminEvents(token: string | null, matches: Matcher, update: () => void): void {
  const ref = useRef({ matches, update });
  ref.current = { matches, update };
  useEffect(() => {
    if (!token) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = listen(token, (event) => {
      if (event.type === "changed" && !ref.current.matches(event.topic, event.id)) return;
      if (timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        ref.current.update();
      }, 120);
    });
    return () => {
      off();
      clearTimeout(timer);
    };
  }, [token]);
}

export function useAdminRevision(token: string | null, ...topics: string[]): number {
  const [revision, setRevision] = useState(0);
  useAdminEvents(token, (topic) => topics.includes(topic), () => setRevision((previous) => previous + 1));
  return revision;
}

/** 等特定变化，包含订阅前已完成、读取期间又变化、断线恢复与截止时间。 */
export function waitForAdminState<T>(
  token: string,
  matches: Matcher,
  read: () => Promise<T>,
  complete: (snapshot: T) => boolean,
  timeoutMs: number,
): Promise<T> {
  return new Promise((resolve, reject) => {
    let busy = false;
    let requested = false;
    let expired = false;
    let done = false;
    const check = async () => {
      requested = true;
      if (busy || done) return;
      busy = true;
      try {
        while (requested && !done) {
          requested = false;
          const finalRead = expired;
          const snapshot = await read();
          if (complete(snapshot) || finalRead) {
            finish();
            resolve(snapshot);
          }
        }
      } catch (error) {
        if (expired) {
          finish();
          reject(error);
        }
      } finally {
        busy = false;
        if (requested && !done) void check();
      }
    };
    const off = listen(token, (event) => {
      if (event.type === "ready" || matches(event.topic, event.id)) void check();
    });
    const timer = setTimeout(() => {
      expired = true;
      void check();
    }, timeoutMs);
    function finish() {
      done = true;
      off();
      clearTimeout(timer);
    }
    void check();
  });
}
