/**
 * 首条消息交接的 AWB 工作区闸。
 *
 * 回归背景:这道闸原本挡在整条 pending 消费前面,于是每条首发消息都要等一次
 * workspace_list 网络往返才出气泡 —— 新建页按回车后页面已经跳过去、却空白几秒。
 * 现在只有渲染进程自己执行副作用的桌面斜杠命令才等,普通正文交给 main 发送边界
 * 的 workspace_get 兜底。
 */

import { describe, expect, it } from 'vitest';
import { shouldDeferPendingFirstMessage } from '../pendingFirstMessageGate';

const loadingAwb = {
  isAwbSession: true,
  workspaceListReady: false,
  workspaceForeign: false,
};

describe('shouldDeferPendingFirstMessage', () => {
  it('普通正文不等 workspace_list —— 气泡不为一次网络往返买单', () => {
    expect(
      shouldDeferPendingFirstMessage({ ...loadingAwb, pendingText: '帮我看下这个 bug' }),
    ).toBe(false);
  });

  it('桌面斜杠命令要等:副作用在渲染进程执行,没有 main 侧兜底', () => {
    expect(shouldDeferPendingFirstMessage({ ...loadingAwb, pendingText: '/learn 这个仓库' })).toBe(
      true,
    );
    expect(shouldDeferPendingFirstMessage({ ...loadingAwb, pendingText: '/review' })).toBe(true);
  });

  it('工作区不在当前 operator 列表里时,斜杠命令同样不放行', () => {
    expect(
      shouldDeferPendingFirstMessage({
        isAwbSession: true,
        workspaceListReady: true,
        workspaceForeign: true,
        pendingText: '/cmd build',
      }),
    ).toBe(true);
    // 普通正文照发:工作区真没了由 main 的 workspace_get fail closed,
    // 用户看到的是「气泡 + 报错」,而不是消息被静默丢弃。
    expect(
      shouldDeferPendingFirstMessage({
        isAwbSession: true,
        workspaceListReady: true,
        workspaceForeign: true,
        pendingText: '继续',
      }),
    ).toBe(false);
  });

  it('列表就绪且工作区正常时不拦任何东西', () => {
    expect(
      shouldDeferPendingFirstMessage({
        isAwbSession: true,
        workspaceListReady: true,
        workspaceForeign: false,
        pendingText: '/learn 这个仓库',
      }),
    ).toBe(false);
  });

  it('非 AWB 会话(本机 / device-link)不受这道闸影响', () => {
    expect(
      shouldDeferPendingFirstMessage({
        isAwbSession: false,
        workspaceListReady: false,
        workspaceForeign: false,
        pendingText: '/learn 这个仓库',
      }),
    ).toBe(false);
  });

  it('没有待交接正文时不拦 —— 拦了会挡住输入框正文恢复', () => {
    expect(shouldDeferPendingFirstMessage({ ...loadingAwb, pendingText: undefined })).toBe(false);
  });

  it('判据与 maybeDispatchDesktopSlashCommand 逐字一致:前导空白不算斜杠命令', () => {
    expect(shouldDeferPendingFirstMessage({ ...loadingAwb, pendingText: ' /learn' })).toBe(false);
    expect(shouldDeferPendingFirstMessage({ ...loadingAwb, pendingText: '/ 不是命令' })).toBe(
      false,
    );
  });
});
