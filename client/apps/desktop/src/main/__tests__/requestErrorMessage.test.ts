import { describe, expect, it } from 'vitest';

import { requestErrorMessage } from '../requestErrorMessage';

describe('requestErrorMessage', () => {
  it('keeps nested causes, strips URL paths and redacts credentials', () => {
    const error = new Error('fetch failed https://cp.example.com/api/users/u-42?token=abc123', {
      cause: Object.assign(new Error('Authorization: Bearer sk-live-SECRETSECRETSECRET password=hunter2'), {
        code: 'ECONNRESET',
      }),
    });
    const message = requestErrorMessage(error);
    expect(message).toContain('fetch failed https://cp.example.com');
    expect(message).toContain('Caused by:');
    expect(message).not.toContain('/api/users');
    expect(message).not.toContain('abc123');
    expect(message).not.toContain('SECRETSECRETSECRET');
    expect(message).not.toContain('hunter2');
  });

  it('never echoes JSON parse errors, which quote the response body', () => {
    let error: unknown;
    try { JSON.parse('{"refresh_token":"private body'); } catch (e) { error = e; }
    expect(requestErrorMessage(error)).toBe('SyntaxError');
  });
});
