/** Content search over Kwork Server workspaces (`awb://`, `fs_grep`, spans included). */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { rpcMock } = vi.hoisted(() => ({ rpcMock: vi.fn() }));

vi.mock('../awb/httpClient', () => ({
  AwbHttpClient: class {
    rpc = rpcMock;
  },
  AwbHttpError: class AwbHttpError extends Error {
    code: string;
    constructor(message: string, code = 'unknown') {
      super(message);
      this.code = code;
    }
  },
}));

vi.mock('../awb/store', () => ({
  awbDataOwnerId: () => 'awb-test-owner',
  readAwbSessionCredentials: () => ({
    serverUrl: 'http://127.0.0.1:8788',
    accessToken: 'tok',
    operator: 'bob',
    displayName: 'Bob',
  }),
}));

import { awbGrep } from '../awb/fsBridge';

const OPTS = { caseSensitive: false, maxMatches: 200 };

describe('awbGrep (awb:// workspace)', () => {
  beforeEach(() => {
    rpcMock.mockReset();
  });

  function respond(payload: unknown): void {
    rpcMock.mockImplementation(async (method: string) => {
      if (method === 'workspace_list') return { workspaces: [{ name: 'proj' }] };
      if (method === 'fs_grep') return payload;
      throw new Error(`unexpected rpc ${method}`);
    });
  }

  it('forwards the query and returns matches with the Server spans', async () => {
    respond({
      matches: [
        {
          relPath: 'src/app.ts',
          lineNumber: 12,
          lineText: "const needle = 1",
          submatches: [{ start: 6, end: 12 }],
        },
      ],
      truncated: false,
    });

    const res = await awbGrep('awb://proj', 'needle', OPTS);

    expect(rpcMock).toHaveBeenCalledWith('fs_grep', {
      workspace: 'proj',
      path: '',
      pattern: 'needle',
      case_sensitive: false,
      max_matches: 200,
    });
    expect(res.matches).toEqual([
      {
        relPath: 'src/app.ts',
        lineNumber: 12,
        lineText: 'const needle = 1',
        submatches: [{ start: 6, end: 12 }],
      },
    ]);
    expect(res.truncated).toBe(false);
  });

  it('strips the worktree prefix so paths match the file tree', async () => {
    respond({ matches: [{ relPath: 'wt/src/app.ts', lineNumber: 1, lineText: 'x' }] });
    const res = await awbGrep('awb://proj/wt', 'x', OPTS);
    expect(res.matches[0].relPath).toBe('src/app.ts');
  });

  it('drops rows with no path or line number', async () => {
    respond({
      matches: [
        { relPath: '', lineNumber: 3, lineText: 'x' },
        { relPath: 'a.ts', lineNumber: 0, lineText: 'x' },
        { relPath: 'a.ts', lineNumber: 3, lineText: 'x' },
      ],
    });
    const res = await awbGrep('awb://proj', 'x', OPTS);
    expect(res.matches).toHaveLength(1);
  });

  it('reports truncation when the cap is reached locally', async () => {
    respond({
      matches: [
        { relPath: 'a.ts', lineNumber: 1, lineText: 'x' },
        { relPath: 'b.ts', lineNumber: 1, lineText: 'x' },
      ],
      truncated: false,
    });
    const res = await awbGrep('awb://proj', 'x', { caseSensitive: false, maxMatches: 1 });
    expect(res.matches).toHaveLength(1);
    expect(res.truncated).toBe(true);
  });
});
