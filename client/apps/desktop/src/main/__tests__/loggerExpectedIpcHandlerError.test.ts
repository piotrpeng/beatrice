import { describe, expect, it } from 'vitest';

import { isExpectedIpcHandlerError } from '../logger';

// Electron 打 handler 错误的原样形状：console.error(`Error occurred in handler for '<channel>':`, err)
describe('isExpectedIpcHandlerError', () => {
  it('Pi 未注册的能力查询是预期拒绝', () => {
    expect(
      isExpectedIpcHandlerError([
        "Error occurred in handler for 'maker:get-capabilities':",
        new Error("Agent 'pi' is not registered (available: claude-code, codex)"),
      ]),
    ).toBe(true);
  });

  it('同一 channel 的其它错误、其它 channel 的同文本都照旧按 ERROR', () => {
    expect(
      isExpectedIpcHandlerError([
        "Error occurred in handler for 'maker:get-capabilities':",
        new Error("Agent 'codex' is not registered"),
      ]),
    ).toBe(false);
    expect(
      isExpectedIpcHandlerError([
        "Error occurred in handler for 'maker:create-session':",
        new Error("Agent 'pi' is not registered"),
      ]),
    ).toBe(false);
  });
});
