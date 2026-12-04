// Modified by the Kwork project.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const chatInputSource = readFileSync(
  resolve(process.cwd(), 'src/renderer/components/new-chat/ChatInput.tsx'),
  'utf8',
).replace(/\r\n?/g, '\n');

describe('effort runtime send guard', () => {
  it('only locks composer mutations during the bounded effort preflight', () => {
    expect(chatInputSource).toContain(
      'const composerEditorLocked = disabled || sendDispatchInFlight;',
    );
    // 语音输入已从 ChatInput 移除,打字锁只剩 disabled 与发送 in-flight(且已乐观清空后放开)。
    expect(chatInputSource).toContain(
      'const composerTypingLocked = disabled || (sendDispatchInFlight && !allowTypeDuringSend);',
    );
    expect(chatInputSource).toContain('editable: !composerTypingLocked');
    expect(chatInputSource).toContain('if (composerMutationLockedRef.current) return true;');
    expect(chatInputSource).toContain("trigger.kind !== 'slash' || composerMutationLockedRef.current");
    expect(chatInputSource).toContain('if (composerEditorLocked) return;');
    expect(chatInputSource).toContain("id: 'attach-files'");
    expect(chatInputSource).toContain(
      'disabled: composerEditorLocked,\n        run: () => suggestionFileInputRef.current?.click(),',
    );
    expect(chatInputSource).toContain('ref={suggestionFileInputRef}');
    expect(chatInputSource).toContain('disabled={composerEditorLocked}');
    expect(chatInputSource).toContain('setSendDispatchInFlight(true);');
    expect(chatInputSource).toContain('setSendDispatchInFlight(false);');
    expect(chatInputSource).not.toContain('coordinator.markRuntimeDirty(sessionId)');
  });
});
