import { describe, expect, it } from 'vitest';

import {
  forgetCodexThreadCaller,
  isAttestedCodexRootThread,
  recordCodexThreadCaller,
} from '../codexThreadCaller.js';

/** AWB Codex 会话经代理 bundle 回桌面时,只有本会话已证明的根 thread 才算根代理。 */
describe('isAttestedCodexRootThread', () => {
  it('本会话的根 thread 放行;子代理 thread、别的会话、未登记、已注销一律不放行', () => {
    recordCodexThreadCaller('t-root', { agentKind: 'codex', workingDir: '/repo', sessionId: 's-1', mcpCallerKind: 'root', mcpCallerAttested: true });
    recordCodexThreadCaller('t-sub', { agentKind: 'codex', workingDir: '/repo', sessionId: 's-1', mcpCallerKind: 'descendant', mcpCallerAttested: true });

    expect(isAttestedCodexRootThread('t-root', 's-1')).toBe(true);
    expect(isAttestedCodexRootThread('t-sub', 's-1')).toBe(false);
    expect(isAttestedCodexRootThread('t-root', 's-2')).toBe(false);
    expect(isAttestedCodexRootThread('t-unknown', 's-1')).toBe(false);
    expect(isAttestedCodexRootThread(undefined, 's-1')).toBe(false);

    forgetCodexThreadCaller('t-root');
    expect(isAttestedCodexRootThread('t-root', 's-1')).toBe(false);
  });

  it('没有证明的根 thread 不放行', () => {
    recordCodexThreadCaller('t-plain', { agentKind: 'codex', workingDir: '/repo', sessionId: 's-1', mcpCallerKind: 'root' });
    expect(isAttestedCodexRootThread('t-plain', 's-1')).toBe(false);
  });
});
