import { describe, expect, it } from 'vitest';

import {
  MODEL_UNAVAILABLE_REASON,
  extractModelUnavailableModelId,
  isModelUnavailableErrorMessage,
  resolveModelUnavailableReason,
} from '../modelUnavailableError';

/** New API 系网关「模型没挂在任何渠道上」的真实原文(含 503,正是被判成网络类的那条)。 */
const GATEWAY_503_MESSAGE =
  'API Error: 503 No available channel for model grok-4.6 under group vip (distributor) (request id: 20260914)';

describe('isModelUnavailableErrorMessage', () => {
  it('matches the gateway 503 wording and the raw model_not_found code', () => {
    expect(isModelUnavailableErrorMessage(GATEWAY_503_MESSAGE)).toBe(true);
    expect(isModelUnavailableErrorMessage('{"code":"model_not_found"}')).toBe(true);
  });

  it('does not match an unrelated 503 or unrelated text', () => {
    expect(isModelUnavailableErrorMessage('API Error: 503 Service Unavailable')).toBe(false);
    expect(isModelUnavailableErrorMessage('Connection closed mid-response.')).toBe(false);
    expect(isModelUnavailableErrorMessage(null)).toBe(false);
  });
});

describe('extractModelUnavailableModelId', () => {
  it('pulls the model id out of the gateway wording', () => {
    expect(extractModelUnavailableModelId(GATEWAY_503_MESSAGE)).toBe('grok-4.6');
  });

  it('returns null when the wording carries no model id', () => {
    expect(extractModelUnavailableModelId('model_not_found')).toBeNull();
    expect(extractModelUnavailableModelId(undefined)).toBeNull();
  });
});

describe('resolveModelUnavailableReason', () => {
  it('injects the reason for an AWB-backed session on the gateway wording', () => {
    expect(
      resolveModelUnavailableReason({
        message: GATEWAY_503_MESSAGE,
        existingReason: undefined,
        awbBacked: true,
      }),
    ).toBe(MODEL_UNAVAILABLE_REASON);
  });

  it('stays out of non-AWB sessions — those keep the existing auth/network branches', () => {
    expect(
      resolveModelUnavailableReason({
        message: GATEWAY_503_MESSAGE,
        existingReason: undefined,
        awbBacked: false,
      }),
    ).toBeNull();
  });

  it('never overwrites a reason the translator already set', () => {
    expect(
      resolveModelUnavailableReason({
        message: GATEWAY_503_MESSAGE,
        existingReason: 'turn-failed',
        awbBacked: true,
      }),
    ).toBeNull();
    // 空白 reason 不算「已有」——否则一个 `reason: ' '` 就能把它挡掉。
    expect(
      resolveModelUnavailableReason({
        message: GATEWAY_503_MESSAGE,
        existingReason: '  ',
        awbBacked: true,
      }),
    ).toBe(MODEL_UNAVAILABLE_REASON);
  });

  it('ignores terminal errors that are not this gateway wording', () => {
    expect(
      resolveModelUnavailableReason({
        message: 'API Error: 503 Service Unavailable',
        existingReason: undefined,
        awbBacked: true,
      }),
    ).toBeNull();
  });
});
