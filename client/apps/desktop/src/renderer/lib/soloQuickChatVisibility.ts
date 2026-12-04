// The Solo main layout mounts one quick-chat panel per renderer.
let visibleSessionId: string | null = null;

export function getVisibleSoloQuickChatSessionId(): string | null {
  return visibleSessionId;
}

export function setVisibleSoloQuickChatSessionId(sessionId: string | null): void {
  visibleSessionId = sessionId;
}
