import { describe, expect, it } from 'vitest';
import { ANSWER_DELIVERY_PROMPT } from '../richAnswerGuide';
import { RICH_ANSWER_LANGUAGE, splitRichAnswer } from '../richAnswer';

// 回答呈现协议直接进两个引擎的系统提示词:面向模型的品牌必须是 Kwork,围栏名保持
// 与上游协议兼容的 cindy-ui,且写明不顶替 Artifact / 可视化等已有呈现工具。
describe('answer delivery prompt', () => {
  it('names Kwork, keeps the cindy-ui fence and coexists with other presentation tools', () => {
    expect(ANSWER_DELIVERY_PROMPT).toContain('Kwork');
    expect(ANSWER_DELIVERY_PROMPT.replaceAll(RICH_ANSWER_LANGUAGE, '')).not.toMatch(/cindy/i);
    expect(ANSWER_DELIVERY_PROMPT).toContain('```' + RICH_ANSWER_LANGUAGE);
    expect(ANSWER_DELIVERY_PROMPT).toMatch(/never replace, other presentation tools/);
    expect(ANSWER_DELIVERY_PROMPT).not.toMatch(/companion/i);
  });

  it('its fenced example is itself a renderable answer', () => {
    const example = ANSWER_DELIVERY_PROMPT.slice(ANSWER_DELIVERY_PROMPT.lastIndexOf('\n```' + RICH_ANSWER_LANGUAGE));
    expect(splitRichAnswer(example).some((part) => part.kind === 'rich')).toBe(true);
  });
});
