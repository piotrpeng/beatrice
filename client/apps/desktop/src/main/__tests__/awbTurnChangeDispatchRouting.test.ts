/**
 * beginTurnChangeSetAtDispatch 的引擎分流(源码契约)。
 *
 * 远程 preimage 通道靠 cc-mgr 协议 v5 的 PreToolUse 钩子回传改前内容，只挂在
 * claudeAgent 上。codex 起远程捕获只会拿走该逻辑工作区的 lease、然后一条 preimage
 * 都收不到：自己的空卡片被过滤掉，同工作区并行的 Claude 会话却因此被标成
 * concurrent-workspace —— 用户看到的是「明明只有一个会话在改，卡片却说并发」。
 *
 * register.ts 引入 Electron，无法在 vitest 里直接 import，所以按本仓既有做法读源码
 * 断言（同 makerSendToSessionOrdering.test.ts）。
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { isAwbBackedSession } from '../../shared/awbProfile';

const source = readFileSync(
  resolve(__dirname, '..', 'maker-ipc', 'register.ts'),
  'utf8',
).replace(/\r\n?/g, '\n');

function dispatchBlock(): string {
  const start = source.indexOf('async function beginTurnChangeSetAtDispatch');
  const end = source.indexOf('async function confirmReviewExternalArtifacts', start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end);
}

describe('beginTurnChangeSetAtDispatch 引擎分流', () => {
  it('codex 不进远程 preimage 通道，不占逻辑工作区 lease', () => {
    const block = dispatchBlock();
    expect(block).toContain("if (awbBacked && session.agentKind !== 'codex') {");
    // 远程捕获必须在那个分支里面，出了分支不许再调一次
    const remoteCall = block.indexOf('beginAwbRemoteTurnChangeCapture');
    const branchEnd = block.indexOf('await beginTurnChangeSet({');
    expect(remoteCall).toBeGreaterThan(-1);
    expect(remoteCall).toBeLessThan(branchEnd);
    expect(block.split('beginAwbRemoteTurnChangeCapture(').length - 1).toBe(1);
  });

  it('codex 仍然做 remote:false 的本地身份登记，turn_diff 才落得了库', () => {
    const block = dispatchBlock();
    expect(block).toContain('await beginTurnChangeSet({');
    expect(block).toContain("provider: session.agentKind,");
    expect(block).toContain('remote: awbBacked ? false : session.remoteHostId !== null,');
  });

  it('分流判据两种前缀同等成立', () => {
    // awb:// 工作区与 ssh:// 项目都要走上面那条 awbBacked 分支;
    // 桌面本机会话不走。
    expect(isAwbBackedSession('awb://demo', 'awb')).toBe(true);
    expect(isAwbBackedSession('ssh://web-1/srv/app', 'web-1')).toBe(true);
    expect(isAwbBackedSession('/home/dev/repo', null)).toBe(false);
  });
});
