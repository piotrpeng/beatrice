import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ net: { request: vi.fn() } }));

import { boundedHeader } from '../transport';
import { createStreamingHasher } from '../integrity';

describe('resume validators', () => {
  it('keeps normal ETag / Last-Modified and drops oversized ones', () => {
    const headers = {
      etag: '"abc"',
      'last-modified': 'Wed, 21 Oct 2015 07:28:00 GMT',
      'x-big': 'x'.repeat(1025),
    };
    expect(boundedHeader(headers, 'etag', 1024)).toBe('"abc"');
    expect(boundedHeader(headers, 'last-modified', 256)).toBe('Wed, 21 Oct 2015 07:28:00 GMT');
    expect(boundedHeader({ etag: 'x'.repeat(1025) }, 'etag', 1024)).toBeNull();
    expect(boundedHeader({}, 'etag', 1024)).toBeNull();
  });
});

describe('streaming hasher', () => {
  it('does not leave an unhandled rejection when the part file is unreadable', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const hasher = createStreamingHasher('/nonexistent/missing.part');
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).not.toHaveBeenCalled();
      await expect(hasher.digest()).rejects.toThrow();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});
