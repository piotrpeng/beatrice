// Modified by the Kwork project.
import { describe, expect, it, vi } from 'vitest';
import type { McpAppRecord } from '../../../shared/mcpApps.js';
import { appMessageInput } from '../message.js';
import { createAppMessageSender } from '../messageSender.js';

const record: McpAppRecord = {
  version: 1, serverId: 'example', serverRevision: 'revision', resourceUri: 'ui://example/app',
  tool: { name: 'form', inputSchema: { type: 'object' } }, arguments: {},
};

describe('MCP App message sender', () => {
  it('escapes native commands for the model and keeps the authored text for history', async () => {
    const sendToSession = vi.fn(async () => ({ ok: true }));
    const send = createAppMessageSender({ sendToSession });
    await send('task', record, [{ type: 'text', text: '/compact' }], async () => {});
    expect(sendToSession).toHaveBeenCalledWith({
      sessionId: 'task', message: '\\/compact', persistedContent: '/compact',
    });
  });

  it('never hands a message over once the card grant is revoked', async () => {
    const sendToSession = vi.fn(async () => ({ ok: true }));
    const send = createAppMessageSender({ sendToSession });
    await expect(send('task', record, [{ type: 'text', text: 'hi' }], async () => {
      throw new Error('MCP_APP_CARD_UNAVAILABLE');
    })).rejects.toThrow('MCP_APP_CARD_UNAVAILABLE');
    expect(sendToSession).not.toHaveBeenCalled();
  });

  it('reports a task that refused the message', async () => {
    const send = createAppMessageSender({ sendToSession: async () => ({ ok: false }) });
    await expect(send('task', record, [{ type: 'text', text: 'hi' }], async () => {}))
      .rejects.toThrow('MCP_APP_MESSAGE_NOT_ACCEPTED');
  });

  it('maps resource links to text and rejects binary content', () => {
    expect(appMessageInput([{ type: 'resource_link', name: 'Doc', uri: 'https://example.com/a' }]).text)
      .toBe('Doc: https://example.com/a');
    expect(() => appMessageInput([{ type: 'image', data: '', mimeType: 'image/png' }]))
      .toThrow('MCP_APP_MESSAGE_CONTENT_UNSUPPORTED');
  });
});
