import { describe, expect, it } from 'vitest';

import { isBinaryFileReadError, isFileTooLargeReadError } from '../binaryReadError';

describe('isBinaryFileReadError', () => {
  it('accepts Cindy BINARY_FILE and AWB fs_binary', () => {
    expect(isBinaryFileReadError(Object.assign(new Error('binary'), { code: 'BINARY_FILE' }))).toBe(
      true,
    );
    expect(
      isBinaryFileReadError(
        Object.assign(new Error('binary file rejected (utf-8 only in MVP)'), { code: 'fs_binary' }),
      ),
    ).toBe(true);
  });

  it('rejects other errors', () => {
    expect(isBinaryFileReadError(new Error('read failed'))).toBe(false);
    expect(isBinaryFileReadError(Object.assign(new Error('gone'), { code: 'fs_not_found' }))).toBe(
      false,
    );
    expect(isBinaryFileReadError(null)).toBe(false);
  });
});

describe('isFileTooLargeReadError', () => {
  it('accepts AWB fs_too_large only', () => {
    expect(
      isFileTooLargeReadError(Object.assign(new Error('file too large (3145728 > 2097152)'), { code: 'fs_too_large' })),
    ).toBe(true);
    expect(isFileTooLargeReadError(Object.assign(new Error('binary'), { code: 'fs_binary' }))).toBe(false);
    expect(isFileTooLargeReadError(new Error('file too large'))).toBe(false);
    expect(isFileTooLargeReadError(null)).toBe(false);
  });
});
