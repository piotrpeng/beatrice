import { describe, expect, it } from 'vitest';

import { getChibiVisualDataUri } from '../assets/chibiVisualAssets';

describe('chibiVisualAssets', () => {
  it('loads Kwork PNG data URIs instead of the legacy Cindy webp', () => {
    const success = getChibiVisualDataUri('success');
    const failure = getChibiVisualDataUri('failure');
    const neutral = getChibiVisualDataUri('neutral');

    expect(success.startsWith('data:image/png;base64,')).toBe(true);
    expect(failure.startsWith('data:image/png;base64,')).toBe(true);
    expect(neutral.startsWith('data:image/png;base64,')).toBe(true);
    expect(success).not.toBe(failure);
    expect(success).not.toBe(neutral);
  });
});
