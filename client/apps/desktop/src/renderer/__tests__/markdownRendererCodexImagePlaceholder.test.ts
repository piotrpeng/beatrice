/**
 * Codex 生图后的回复里写 `![alt](attachment://generated-image)`。urlTransform 不放行会被清成空
 * src (破图); img 渲染不丢弃则占位引用仍显示成破图。两处缺一都会回归, 与 xdt-audio 同样用源码契约锚定。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const source = readFileSync(resolve(__dirname, '..', 'components', 'chat', 'MarkdownRenderer.tsx'), 'utf8');

describe('MarkdownRenderer — Codex generated-image placeholder', () => {
  it('两个 urlTransform 都放行占位 src, 且 img 渲染直接丢弃它', () => {
    expect(source).toContain("const CODEX_GENERATED_IMAGE_PLACEHOLDER = 'attachment://generated-image'");
    expect(source).toContain("(key === 'src' && url === CODEX_GENERATED_IMAGE_PLACEHOLDER)");
    expect(source).toContain("if (key === 'src' && url === CODEX_GENERATED_IMAGE_PLACEHOLDER) return url;");
    expect(source).toContain('if (src === CODEX_GENERATED_IMAGE_PLACEHOLDER) return null;');
  });
});
