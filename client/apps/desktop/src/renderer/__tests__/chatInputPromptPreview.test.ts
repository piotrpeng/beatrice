// Modified by the Kwork project.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const chatInputSource = readFileSync(
  resolve(__dirname, '..', 'components', 'new-chat', 'ChatInput.tsx'),
  'utf8',
);
const globalsSource = readFileSync(resolve(__dirname, '..', 'styles', 'globals.css'), 'utf8');

describe('ChatInput draft-suggestion prompt preview', () => {
  it('never lets a keystroke edit or send the draft hidden behind the preview', () => {
    const keyDown = chatInputSource.slice(chatInputSource.indexOf('handleKeyDown(view, event) {'));
    // The preview guard runs before every other key handler (palette, Tab, Enter/send).
    expect(keyDown.indexOf('promptPreviewInputGuardRef.current()')).toBeLessThan(
      keyDown.indexOf('panelBridgeRef.current'),
    );
    expect(chatInputSource).toContain('setDismissedPreviewPrompt(previewPrompt ?? null);');
    expect(chatInputSource).toContain(
      '!!previewPrompt && previewPrompt !== dismissedPreviewPrompt && !composerEditorLocked;',
    );
  });

  it('hides the real text under the preview without resizing the composer', () => {
    expect(chatInputSource).toContain(
      "data-prompt-preview-active={showPromptPreview ? 'true' : undefined}",
    );
    expect(globalsSource).toMatch(/\[data-prompt-preview-active='true'\] \.ProseMirror \{\s*opacity: 0;/);
    expect(chatInputSource).toContain('style={{ WebkitLineClamp: promptPreviewLines }}');
    expect(chatInputSource).toContain('{showRecommendationOverlay && !showPromptPreview && (');
  });
});
