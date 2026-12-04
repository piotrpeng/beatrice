// Modified by the Kwork project.
import { McpUiResourceTeardownResultSchema } from '@modelcontextprotocol/ext-apps';

const key = 'cindy/composer-attachment';
const failure = code => Object.assign(new Error(code), { code });

/** Add one resource to the local task composer without sending it to the model. */
export function addToComposer(app, input) {
  const capability = app?.getHostCapabilities?.()?.experimental?.[key];
  if (!capability) return Promise.reject(failure('COMPOSER_ATTACHMENT_UNSUPPORTED'));
  if (!input || typeof input !== 'object' || typeof input.uri !== 'string' ||
      typeof input.name !== 'string' || !input.uri || !input.name) {
    return Promise.reject(failure('COMPOSER_ATTACHMENT_INVALID'));
  }
  return app.request({
    method: 'cindy/composer-attachment/add',
    params: { uri: input.uri, name: input.name, requestId: globalThis.crypto?.randomUUID?.() },
  }, McpUiResourceTeardownResultSchema);
}

export function bindComposerAttachmentDrag(app, element, { uri, name }) {
  if (app?.getHostCapabilities?.()?.experimental?.['cindy/composer-attachment']?.drag?.version !== 1)
    return () => {};
  const previous = element.draggable;
  const events = new AbortController();
  let ticket;
  let pending = false;
  async function prepare() {
    if (pending || (ticket && ticket.until > performance.now())) return;
    pending = true;
    try {
      const response = await app.request({
        method: 'cindy/composer-attachment/drag-ticket', params: { uri, name },
      }, McpUiResourceTeardownResultSchema);
      if (!events.signal.aborted && typeof response.ticket === 'string') {
        ticket = { id: response.ticket, until: performance.now() + 29_000 };
      }
    } catch { ticket = undefined; }
    finally { pending = false; }
  }
  element.draggable = true;
  element.addEventListener('pointerenter', prepare, { signal: events.signal });
  element.addEventListener('pointerdown', prepare, { signal: events.signal });
  element.addEventListener('dragstart', (event) => {
    if (!ticket || ticket.until <= performance.now() || !event.dataTransfer) {
      event.preventDefault();
      return;
    }
    event.dataTransfer.clearData();
    event.dataTransfer.setData('application/x-cindy-composer-attachment-v1', ticket.id);
    event.dataTransfer.effectAllowed = 'copy';
    ticket = undefined;
  }, { signal: events.signal });
  return () => {
    events.abort();
    element.draggable = previous;
  };
}
