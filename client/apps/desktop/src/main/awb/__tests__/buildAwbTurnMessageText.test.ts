import { describe, expect, it } from 'vitest';

import { buildAwbTurnMessageText } from '../chatTransport.js';

describe('buildAwbTurnMessageText', () => {
  it('returns plain text when no attachments', () => {
    expect(buildAwbTurnMessageText({ type: 'user', content: 'hello' })).toBe('hello');
    expect(buildAwbTurnMessageText('just string')).toBe('just string');
  });

  it('appends workspace-relative file paths from content blocks', () => {
    const text = buildAwbTurnMessageText({
      type: 'user',
      content: [
        { type: 'text', text: 'please review' },
        { type: 'file', path: 'uploads/a.pdf', mimeType: 'application/pdf' },
        { type: 'image', path: 'uploads/b.png', mimeType: 'image/png' },
      ],
    });
    expect(text).toContain('please review');
    expect(text).toContain('@uploads/a.pdf');
    expect(text).toContain('@uploads/b.png');
    expect(text).toContain('Attached workspace files');
  });

  it('ignores controller-local absolute paths and schemes', () => {
    const text = buildAwbTurnMessageText({
      type: 'user',
      content: [
        { type: 'text', text: 'x' },
        { type: 'file', path: 'C:/Users/me/a.pdf' },
        { type: 'file', path: '/abs/unix.pdf' },
        { type: 'image', path: 'xdt-image://session/1.png' },
        { type: 'file', path: 'uploads/ok.md' },
      ],
    });
    expect(text).toContain('@uploads/ok.md');
    expect(text).not.toContain('C:/Users');
    expect(text).not.toContain('/abs/unix');
    expect(text).not.toContain('xdt-image://');
  });

  it('dedupes paths from content blocks and files[]', () => {
    const text = buildAwbTurnMessageText({
      type: 'user',
      content: [
        { type: 'text', text: 'go' },
        { type: 'file', path: 'uploads/a.txt' },
      ],
      files: [{ name: 'a.txt', path: 'uploads/a.txt' }, { name: 'b.txt', path: 'uploads/b.txt' }],
    });
    expect(text.match(/@uploads\/a\.txt/g)?.length).toBe(1);
    expect(text).toContain('@uploads/b.txt');
  });
});
