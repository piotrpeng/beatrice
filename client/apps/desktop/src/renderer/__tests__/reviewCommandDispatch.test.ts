// Modified by the Kwork project.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const sessionViewSource = readFileSync(
  resolve(__dirname, '..', 'features', 'cc-agent', 'CCAgentSessionView.tsx'),
  'utf8',
).replace(/\r\n/g, '\n');
const dispatchStart = sessionViewSource.indexOf('const maybeDispatchDesktopSlashCommand');
const dispatchEnd = sessionViewSource.indexOf('const maybeShowContextUsage', dispatchStart);
const dispatchSource = sessionViewSource.slice(dispatchStart, dispatchEnd);
const handleSendStart = sessionViewSource.indexOf('const handleSend = useCallback');
const handleSendEnd = sessionViewSource.indexOf('const handleStopSession', handleSendStart);
const handleSendSource = sessionViewSource.slice(handleSendStart, handleSendEnd);

describe('/review command dispatch', () => {
  it('crosses the Main boundary with this invocation attachment snapshot before returning', () => {
    expect(dispatchSource).toContain("if (hit.name === 'review')");
    expect(dispatchSource).toContain('serializeAttachedFiles(files)');
    expect(dispatchSource).toContain('.startReview({');
    expect(dispatchSource).toContain('await window.electronAPI.maker.startReview({');
    expect(dispatchSource).toContain('return { handled: true, accepted: true, message }');
    expect(dispatchSource).toContain('return { handled: true, accepted: false, message }');
    // handled 之后必须原地返回 accepted,不能落到后面的普通发送路径。
    // 自动跟随接入后这一段里多了 requestFollowLatest,不再是单行写法。
    expect(sessionViewSource).toMatch(
      /if \(slashDispatch\.handled\) \{[\s\S]{0,800}?return slashDispatch\.accepted;/,
    );
    expect(dispatchSource.indexOf('.startReview({')).toBeLessThan(
      dispatchSource.indexOf('void dispatchCommand(hit'),
    );
  });

  it('does not hand Review attachments through a shared mutable ref or renderer event', () => {
    expect(sessionViewSource).not.toContain('pendingReviewFilesRef');
    expect(sessionViewSource).not.toContain("payload.command !== 'review'");
  });

  it('does not surface coded Main Review failures as untranslated internal messages', () => {
    expect(dispatchSource).toMatch(/ipcError\s+\? t\('review\.toast\.failed'\)/);
    expect(dispatchSource).not.toContain('ipcError?.message ||');
  });

  it('restores a rejected pending first Review with both text and attachments', () => {
    expect(sessionViewSource).toContain('if (!slashDispatch.accepted)');
    expect(sessionViewSource).toContain('restoreRemoteOptimisticDraft(sessionId, {');
    expect(sessionViewSource).toContain('text: plainTextToTiptapDoc(pending.text)');
    expect(sessionViewSource).toContain('attachments: pending.files ?? []');
  });

  it('consumes the handoff copy after a rejected Review is restored to the composer', () => {
    const pendingReviewBranch = sessionViewSource.slice(
      sessionViewSource.indexOf(
        'if (slashDispatch.handled) {',
        sessionViewSource.indexOf('const pending = consumePending(sessionId);'),
      ),
      sessionViewSource.indexOf(
        'const pendingAgentReferences',
        sessionViewSource.indexOf('const pending = consumePending(sessionId);'),
      ),
    );

    expect(pendingReviewBranch).toContain('restoreRemoteOptimisticDraft(sessionId, {');
    expect(pendingReviewBranch).toContain(
      'await deliverRecoverableHandoff(sessionId, () => true);',
    );
    expect(pendingReviewBranch).not.toContain('() => slashDispatch.accepted');
  });

  it('only clears a deferred composer after Main accepts the Review', () => {
    // 清空延迟 composer 必须锁在 accepted 分支里(自动跟随接入后同分支里还有
    // requestFollowLatest,不再是单行写法)。
    expect(dispatchSource).toMatch(
      /if \(slashDispatch\.accepted\) \{?\s*pending\.onDeferredAccepted\?\.\(\);/,
    );
  });

  it('re-consumes an accepted desktop command without overwriting newer input', () => {
    expect(handleSendSource).toMatch(
      /if \(slashDispatch\.handled\) \{\s+if \(slashDispatch\.accepted\) \{\s+\/\/ Desktop commands[\s\S]*?opts\?\.onDeferredAccepted\?\.\(\);/,
    );
    expect(handleSendSource.indexOf('opts?.onDeferredAccepted?.();')).toBeLessThan(
      handleSendSource.indexOf('return slashDispatch.accepted;'),
    );
    expect(handleSendSource).toMatch(
      /const commandFollowGeneration = readSendFollowCancelGeneration\(sessionId\);[\s\S]*?await maybeDispatchDesktopSlashCommand[\s\S]*?requestFollowLatest\(sessionId, commandFollowGeneration\);/,
    );
  });
});
