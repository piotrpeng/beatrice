/**
 * 冷 lazy-create 时 resume 标识的恢复口径 —— AWB / SSH 两种工作目录都要覆盖。
 *
 * AWB-backed 会话的本地 `sessions.sdk_session_id` 会被写成 `awb:<serverSessionId>`
 * 绑定(attach 每次 send 都写),真正的 Claude `--resume` uuid 只在 Server 的
 * `sessions.resume_id` 上(执行节点记录引擎会话号时写入)。所以这一列停在绑定上时,
 * resume 只能回 Server 取 —— 本地那行 claudeResumeSessionId 必然过滤成 undefined。
 *
 * 这里钉的是「按什么判要不要回 Server 取」:必须是 isAwbBackedSession,不能是
 * `remoteHostId === 'awb'` —— 后者会把 `ssh://host/dir` 项目整类漏掉(它的
 * remoteHostId 是真实 ssh host id)。漏掉的后果是静默的:会话被回收(cc-mgr 默认
 * 30 分钟空闲回收)或客户端重启之后再发消息,开出来的是一条全新对话,之前聊的全部
 * 丢失且不报错。典型触发是额度超限:那一次 send 已经把绑定写回去了,却因为被拒发
 * 而拿不到新的 SDK uuid 覆盖它,等额度恢复回来时这一列正停在绑定上。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { isAwbBackedSession, reconstructSshProjectWorkingDir } from '../../../shared/awbProfile.js';

const registerSource = readFileSync(resolve(__dirname, '..', 'register.ts'), 'utf8').replace(
  /\r\n?/g,
  '\n',
);

function sourceBetween(startNeedle: string, endNeedle: string): string {
  const start = registerSource.indexOf(startNeedle);
  const end = registerSource.indexOf(endNeedle, start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return registerSource.slice(start, end);
}

const AWB_SESSION = { workingDir: 'awb://kwork-repo-only', remoteHostId: 'awb' };
const SSH_SESSION = { workingDir: 'ssh://web-1/srv/app', remoteHostId: 'web-1' };
/** 老会话行的裸绝对路径拼写:workingDir 不带 scheme,靠 remoteHostId 才认得出。 */
const SSH_LEGACY_SESSION = { workingDir: '/srv/app', remoteHostId: 'web-1' };

describe('AWB-backed 判据同时认 awb:// 与 ssh://', () => {
  it('两种工作目录都算 Server 会话', () => {
    expect(isAwbBackedSession(AWB_SESSION.workingDir, AWB_SESSION.remoteHostId)).toBe(true);
    expect(isAwbBackedSession(SSH_SESSION.workingDir, SSH_SESSION.remoteHostId)).toBe(true);
    expect(
      isAwbBackedSession(SSH_LEGACY_SESSION.workingDir, SSH_LEGACY_SESSION.remoteHostId),
    ).toBe(true);
  });

  it('按 host id 判会漏掉 SSH 项目(这就是回归本身)', () => {
    expect(SSH_SESSION.remoteHostId === 'awb').toBe(false);
    expect(SSH_LEGACY_SESSION.remoteHostId === 'awb').toBe(false);
  });

  it('本机会话不算', () => {
    expect(isAwbBackedSession('/home/dev/app', null)).toBe(false);
  });

  it('裸绝对路径归一回 ssh://,scratch 工作区名才算得对', () => {
    expect(
      reconstructSshProjectWorkingDir(
        SSH_LEGACY_SESSION.workingDir,
        SSH_LEGACY_SESSION.remoteHostId,
      ),
    ).toBe('ssh://web-1/srv/app');
    expect(reconstructSshProjectWorkingDir(AWB_SESSION.workingDir, AWB_SESSION.remoteHostId)).toBe(
      null,
    );
  });
});

describe('reconcileCreateOptsAgainstDb 的 resume 恢复', () => {
  const reconcile = sourceBetween(
    'async function reconcileCreateOptsAgainstDb',
    'const agentSwitchDeps:',
  );

  it('回 Server 取 resume 的闸走 AWB-backed 判据,不按 host id', () => {
    expect(reconcile).toContain('isAwbBackedSession(reconcileWorkingDir, effectiveRemote)');
    // `=== 'awb'` 仍然保留,但只用来钉死身份(remoteHostId / providerId),
    // 不能再包住 resolveAwbClaudeResumeId —— 那正是 SSH 项目丢上下文的成因。
    const identityGate = reconcile.slice(reconcile.indexOf("if (effectiveRemote === 'awb') {"));
    const identityBlockEnd = identityGate.indexOf('\n      }\n');
    expect(identityBlockEnd).toBeGreaterThan(0);
    expect(identityGate.slice(0, identityBlockEnd)).not.toContain('resolveAwbClaudeResumeId');
  });

  it('createOpts 没带工作目录时回落 DB 行,不会退化成本机会话', () => {
    // row.workingDir 没进 select 的话这行编译就过不去,所以不另钉 select 本身
    // (辅助对话那段的 select 里本来就有同名列,钉了会误命中)。
    expect(reconcile).toContain("co.workingDir || row.workingDir || ''");
  });

  it('辅助对话取宿主 resume 用同一条判据', () => {
    expect(reconcile).toContain('isAwbBackedSession(host.workingDir, host.remoteHostId)');
    expect(reconcile).not.toContain("(host.remoteHostId ?? '').trim() === 'awb'");
  });
});
