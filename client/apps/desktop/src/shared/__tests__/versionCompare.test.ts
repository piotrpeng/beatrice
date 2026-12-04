import { describe, expect, it } from 'vitest';

import { isVersionStrictlyGreater } from '../versionCompare';

describe('isVersionStrictlyGreater', () => {
  it('only accepts stable semver versions above the current version', () => {
    expect(isVersionStrictlyGreater('1.2.4', '1.2.3')).toBe(true);
    expect(isVersionStrictlyGreater('1.2.3', '1.2.3')).toBe(false);
    expect(isVersionStrictlyGreater('1.2.2', '1.2.3')).toBe(false);
    expect(isVersionStrictlyGreater('1.2.4-beta.1', '1.2.3')).toBe(false);
    expect(isVersionStrictlyGreater('invalid', '1.2.3')).toBe(false);
  });
});
