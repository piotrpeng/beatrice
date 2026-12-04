import { describe, expect, it } from 'vitest';

import { isSessionModelStale, normalizeSessionModelId } from '../sessionModelStale.js';

describe('normalizeSessionModelId', () => {
  it('strips the [1m] context-window marker', () => {
    expect(normalizeSessionModelId('deepseek-v4.1-flash[1m]')).toBe('deepseek-v4.1-flash');
  });

  it('strips the wire-only -codex suffix the app-server normalizes to', () => {
    expect(normalizeSessionModelId('gpt-5.4-codex')).toBe('gpt-5.4');
  });

  it('strips dated / -latest aliases', () => {
    expect(normalizeSessionModelId('claude-opus-5-20260401')).toBe('claude-opus-5');
    expect(normalizeSessionModelId('gpt-5.5-latest')).toBe('gpt-5.5');
  });

  it('keeps dots significant — v4.1-flash and v4-flash are different models', () => {
    expect(normalizeSessionModelId('deepseek-v4.1-flash')).not.toBe(
      normalizeSessionModelId('deepseek-v4-flash'),
    );
  });

  it('is empty-safe', () => {
    expect(normalizeSessionModelId(null)).toBe('');
    expect(normalizeSessionModelId(undefined)).toBe('');
    expect(normalizeSessionModelId('   ')).toBe('');
  });
});

describe('isSessionModelStale', () => {
  it('detects a genuine switch (the reported 2026-09-11 case)', () => {
    expect(
      isSessionModelStale('deepseek-v4-flash-vision-exp', 'deepseek-v4.1-flash'),
    ).toBe(true);
  });

  it('treats wire-normalized spellings of the same model as the same', () => {
    expect(isSessionModelStale('gpt-5.4-codex', 'gpt-5.4')).toBe(false);
    expect(isSessionModelStale('gpt-5.5', 'gpt-5.5[1m]')).toBe(false);
  });

  it('never fires on the gpt-5 server-default sentinel', () => {
    expect(isSessionModelStale('gpt-5', 'gpt-5.4')).toBe(false);
    expect(isSessionModelStale('gpt-5.4', 'gpt-5')).toBe(false);
  });

  it('stays quiet when either side is unknown', () => {
    expect(isSessionModelStale(undefined, 'gpt-5.4')).toBe(false);
    expect(isSessionModelStale('gpt-5.4', null)).toBe(false);
    expect(isSessionModelStale('', '')).toBe(false);
  });
});
