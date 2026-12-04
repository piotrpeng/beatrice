import { describe, expect, it } from 'vitest';
import { parseControlResponse, parseControlSession } from '../controlPlane';

const session = {
  node: {
    id: 'node-1',
    url: 'https://node.example.test/',
    status: 'online',
  },
  node_token: 'node-token',
  node_token_expires_at: '2027-01-15T07:00:00Z',
  user: {
    id: 'user-1',
    username: 'alice',
    display_name: 'Alice',
  },
};

describe('control plane session contract', () => {
  it('parses the strict control and node credential response', () => {
    expect(parseControlSession(session)).toEqual({
      user: 'user-1',
      operator: 'alice',
      displayName: 'Alice',
      nodeId: 'node-1',
      nodeUrl: 'https://node.example.test',
      nodeAccessToken: 'node-token',
      nodeExpiresAt: Date.parse('2027-01-15T07:00:00Z'),
    });
  });

  it('parses the strict HTTP result envelope', () => {
    expect(parseControlResponse({ result: session })).toMatchObject({
      operator: 'alice',
      nodeId: 'node-1',
      nodeUrl: 'https://node.example.test',
    });
    expect(() => parseControlResponse(session)).toThrow(/envelope|control plane response/);
  });

  it('rejects the legacy single-server login response', () => {
    expect(() =>
      parseControlSession({
        access_token: 'legacy-token',
        operator: 'alice',
        display_name: 'Alice',
      }),
    ).toThrow(/control plane response/);
  });
});
