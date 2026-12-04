import { describe, expect, it } from 'vitest';

import { claimFreeName } from '../attachmentNaming';

describe('claimFreeName', () => {
  it('keeps the original name when nothing is in the way', () => {
    expect(claimFreeName('报告.pdf', new Set())).toBe('报告.pdf');
  });

  it('numbers around an occupied name, keeping the extension', () => {
    expect(claimFreeName('shot.png', new Set(['shot.png']))).toBe('shot (2).png');
    expect(claimFreeName('shot.png', new Set(['shot.png', 'shot (2).png']))).toBe('shot (3).png');
  });

  it('registers the claim so a repeated call cannot hand out the same name', () => {
    const taken = new Set<string>();
    expect(claimFreeName('a.txt', taken)).toBe('a.txt');
    expect(claimFreeName('a.txt', taken)).toBe('a (2).txt');
    expect(claimFreeName('a.txt', taken)).toBe('a (3).txt');
  });

  it('treats a leading dot as part of the stem, not an extension', () => {
    expect(claimFreeName('.gitignore', new Set(['.gitignore']))).toBe('.gitignore (2)');
  });

  it('appends the number at the end when there is no extension', () => {
    expect(claimFreeName('README', new Set(['README']))).toBe('README (2)');
  });
});
