import { describe, expect, it } from 'vitest';

import { resolveCodexSideChatFork } from '../side-chat-fork.js';

describe('resolveCodexSideChatFork', () => {
  it('侧边对话首启 + 给了宿主 thread：要分叉，带 turn 数', () => {
    expect(
      resolveCodexSideChatFork({
        ownSdkSessionId: undefined,
        vendorForkFrom: 'host-thread',
        vendorForkTailTurnsToDrop: 2,
      }),
    ).toEqual({ forkFrom: 'host-thread', tailTurnsToDrop: 2 });
  });

  it('本会话已有自己的 thread：不再分叉', () => {
    // 首轮之后 sdkSessionId 落库；再分叉一次会把侧边对话自己聊出来的内容丢掉。
    expect(
      resolveCodexSideChatFork({
        ownSdkSessionId: 'own-thread',
        vendorForkFrom: 'host-thread',
        vendorForkTailTurnsToDrop: 2,
      }),
    ).toEqual({ tailTurnsToDrop: 0 });
  });

  it('没有宿主来源（普通会话）：不分叉', () => {
    expect(
      resolveCodexSideChatFork({ ownSdkSessionId: undefined, vendorForkFrom: undefined }),
    ).toEqual({ tailTurnsToDrop: 0 });
    // 空串与坏类型都按"没有"处理，不给一个坏 threadId 去 fork。
    expect(
      resolveCodexSideChatFork({ ownSdkSessionId: null, vendorForkFrom: '' }),
    ).toEqual({ tailTurnsToDrop: 0 });
    expect(
      resolveCodexSideChatFork({ ownSdkSessionId: null, vendorForkFrom: 123 }),
    ).toEqual({ tailTurnsToDrop: 0 });
  });

  it('没给 turn 数 / 给了坏值：按"从最新处"（裁 0 个）', () => {
    expect(
      resolveCodexSideChatFork({ ownSdkSessionId: null, vendorForkFrom: 'host-thread' }),
    ).toEqual({ forkFrom: 'host-thread', tailTurnsToDrop: 0 });
    expect(
      resolveCodexSideChatFork({
        ownSdkSessionId: null,
        vendorForkFrom: 'host-thread',
        vendorForkTailTurnsToDrop: -3,
      }),
    ).toEqual({ forkFrom: 'host-thread', tailTurnsToDrop: 0 });
    expect(
      resolveCodexSideChatFork({
        ownSdkSessionId: null,
        vendorForkFrom: 'host-thread',
        vendorForkTailTurnsToDrop: Number.NaN,
      }),
    ).toEqual({ forkFrom: 'host-thread', tailTurnsToDrop: 0 });
    // 小数向下取整，负数归零。
    expect(
      resolveCodexSideChatFork({
        ownSdkSessionId: null,
        vendorForkFrom: 'host-thread',
        vendorForkTailTurnsToDrop: 2.9,
      }),
    ).toEqual({ forkFrom: 'host-thread', tailTurnsToDrop: 2 });
  });
});
