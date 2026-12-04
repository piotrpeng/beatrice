import { describe, expect, it } from 'vitest';

import { isEncryptedPayload } from '../encryptedPayload';

const CIPHER = 'gAAAAABq6UKIObvCNavmagdnYG_YvbavYPkks9QkVPLmVfltUYUtoKPgUsJYF5FfmAuETtDY-gTbN-wA-T9cxPCzUSVrt2Ex2AC5pW4v3Kw-zbBPy0Xi_ePZmtUThkTY7TR7nLghGvWYqb8y4Xk8J8R1xV4zAxaErl5pqswf3AACAZ5AO33-ITSv3l0iK1Y2M_D9FndYzo3_jbnGhxMeZAGI7Xk2jDsDaS1YPhvXSCJT6btE8jm6e9vB6vsMAXNZ0fdYmBBIZDSX0zzQyvu4VdXV2Dgi811xeX9B7DEzEdbhrvyEZL7WQawnbR6_KYNDwKYUzc2XmpR-aMIgFtvSiRmMrZ89xjTgkA==';

describe('isEncryptedPayload', () => {
  it('recognizes an OpenAI gAAAAA payload', () => {
    expect(isEncryptedPayload(CIPHER)).toBe(true);
  });

  it('does not treat readable Chinese task text as ciphertext', () => {
    expect(isEncryptedPayload('彻底摸清「测试报告」后端模块的现有实现。')).toBe(false);
  });

  it('does not treat a short gAAAAA-prefixed word as ciphertext', () => {
    expect(isEncryptedPayload('gAAAAA-foreign')).toBe(false);
  });

  it('does not treat a gAAAAA-prefixed sentence with spaces as ciphertext', () => {
    expect(isEncryptedPayload(`gAAAAA ${CIPHER.slice(6)}`)).toBe(false);
  });
});
