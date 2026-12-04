import { describe, expect, it } from 'vitest';

import {
  InvalidAwbControlPlaneUrlError,
  normalizeAwbControlPlaneUrl,
  tryNormalizeAwbControlPlaneUrl,
} from '../controlPlaneUrl';

describe('normalizeAwbControlPlaneUrl', () => {
  it('accepts http and https URLs and strips a trailing slash', () => {
    expect(normalizeAwbControlPlaneUrl('http://kwork.example.com/')).toBe(
      'http://kwork.example.com',
    );
    expect(normalizeAwbControlPlaneUrl('https://cp.example.test:8443/awb')).toBe(
      'https://cp.example.test:8443/awb',
    );
  });

  it('fills in http when the protocol is omitted', () => {
    expect(normalizeAwbControlPlaneUrl('127.0.0.1:8788')).toBe('http://127.0.0.1:8788');
  });

  it('rejects empty, non-http, and credential-bearing URLs', () => {
    expect(() => normalizeAwbControlPlaneUrl('')).toThrow(InvalidAwbControlPlaneUrlError);
    expect(() => normalizeAwbControlPlaneUrl('ftp://cp.example.test')).toThrow(
      InvalidAwbControlPlaneUrlError,
    );
    expect(() => normalizeAwbControlPlaneUrl('http://user:pass@cp.example.test')).toThrow(
      InvalidAwbControlPlaneUrlError,
    );
    expect(tryNormalizeAwbControlPlaneUrl('not a url')).toBeNull();
  });
});
