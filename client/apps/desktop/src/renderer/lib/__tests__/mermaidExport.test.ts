// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';

import { buildStandaloneSvg, diagramFilenameStem } from '../mermaidExport';

describe('mermaid export', () => {
  it('names the file after the first non-comment line', () => {
    expect(diagramFilenameStem('%% c\n  graph TD; A-->B')).toBe('graph-td-a-b');
    expect(diagramFilenameStem('')).toBe('diagram');
  });

  it('makes a standalone svg with background, size and xmlns', () => {
    const out = buildStandaloneSvg('<svg viewBox="0 0 120 80" style="max-width: 100%"><g><text>x</text></g></svg>', {
      background: 'rgb(1, 2, 3)',
      fontFamily: 'Arial',
    })!;
    expect(out.startsWith('<?xml')).toBe(true);
    expect(out).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(out).toContain('width="120"');
    expect(out).toContain('height="80"');
    expect(out).toMatch(/<rect[^>]*fill="rgb\(1, 2, 3\)"/);
    expect(out).not.toContain('max-width');
  });

  it('returns null without a usable svg', () => {
    expect(buildStandaloneSvg('<div/>', { background: '#fff', fontFamily: 'x' })).toBeNull();
  });
});
