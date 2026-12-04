// Modified by the Kwork project.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const chatInputSource = readFileSync(
  resolve(__dirname, '..', 'components', 'new-chat', 'ChatInput.tsx'),
  'utf8',
).replace(/\r\n?/g, '\n');

/**
 * ChatInput 列表接续接线契约:
 * - 换行键交给 handleComposerListEnter:结构化列表优先，再兼容旧纯文本列表;
 * - 发送键不由列表接续拦截,发送或原生换行由共享快捷键 resolver 决定;
 * - 守住 IME composition 边界。
 * 结构化与旧纯文本接续行为由各自的编辑器测试覆盖。
 */
describe('ChatInput list continuation wiring contract', () => {
  it('imports the structured-list commands and the legacy plain-text backspace fallback', () => {
    expect(chatInputSource).toContain('handleStructuredListBackspace');
    expect(chatInputSource).toContain('handleComposerListEnter');
    expect(chatInputSource).toContain('applyListBackspace');
  });

  // #7248:换行键(Shift/Alt+Enter,以及「Enter 换行」偏好下的 Enter)统一交给
  // handleComposerListEnter 判断,结构化列表优先、旧纯文本列表兜底,IME 与修饰键守卫在函数里。
  it('routes newline keys through the shared list handler with the send preference', () => {
    const block = extractBetween(
      chatInputSource,
      '// Newline keys follow the send preference for both structured lists',
      '// Resolve the configurable send shortcut after structured list handling.',
    );
    expect(block).toContain(
      'if (handleComposerListEnter(view, event, getComposerSendShortcutPreference())) {',
    );
    expect(block).not.toContain('resolveComposerEnterIntent');
  });

  it('intercepts bare Backspace for empty-item deletion, leaving modified backspace alone', () => {
    const block = extractBetween(
      chatInputSource,
      '// Backspace — structured list items exit through the schema command;',
      '// Newline keys follow the send preference for both structured lists',
    );
    expect(block).toContain("event.key === 'Backspace'");
    expect(block).toContain('!event.metaKey');
    expect(block).toContain('!event.ctrlKey');
    expect(block).toContain('!event.altKey');
    expect(block).toContain('!event.shiftKey');
    expect(block).toContain('!event.isComposing');
    // 三段 fallback 依次尝试:结构化列表 → 旧纯文本列表 → 意识指令胶囊整体删。
    // 顺序即优先级:意识指令排最后,只在自身命中时接管,不抢列表的退格语义。
    expect(block).toContain('handleStructuredListBackspace(view) ||');
    expect(block).toContain('applyListBackspace(view) ||');
    expect(block).toContain('applyGhostCommandBackspace(view)');
    expect(block.indexOf('handleStructuredListBackspace(view)')).toBeLessThan(
      block.indexOf('applyListBackspace(view)'),
    );
    expect(block.indexOf('applyListBackspace(view)')).toBeLessThan(
      block.indexOf('applyGhostCommandBackspace(view)'),
    );
  });

  it('keeps plain Enter outside list continuation — the resolver owns its semantics', () => {
    const plainEnterBlock = extractBetween(
      chatInputSource,
      '// Resolve the configurable send shortcut after structured list handling.',
      "if (enterIntent === 'queue' || enterIntent === 'steer') {",
    );
    expect(plainEnterBlock).not.toContain('handleStructuredListBreak');
    expect(plainEnterBlock).not.toContain('applyListContinuation');
    expect(plainEnterBlock).toContain('resolveComposerEnterIntent(');
  });

  it('keeps tabular-nums on the editor so multi-line list prefixes align', () => {
    const attributesBlock = extractBetween(
      chatInputSource,
      "'w-full min-h-[22px] max-h-[186px] overflow-y-auto py-[3px] -my-[3px] pr-[11px]',",
      "'focus:outline-none',",
    );
    expect(attributesBlock).toContain('tabular-nums');
  });
});

function extractBetween(source: string, start: string, end: string): string {
  const startIdx = source.indexOf(start);
  expect(startIdx).toBeGreaterThan(-1);
  const endIdx = source.indexOf(end, startIdx);
  expect(endIdx).toBeGreaterThan(startIdx);
  return source.slice(startIdx, endIdx);
}
