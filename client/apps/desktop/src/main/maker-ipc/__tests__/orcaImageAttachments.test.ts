// Modified by the Kwork project.
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveOrcaImageAttachmentInput } from '../orcaImageAttachments';

describe('resolveOrcaImageAttachmentInput', () => {
  it('accepts an existing local image path', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'orca-image-'));
    const file = path.join(dir, 'shot.png');
    await writeFile(file, 'png');
    try {
      expect(resolveOrcaImageAttachmentInput(file)).toMatchObject({ absPath: file, mimeType: 'image/png' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('rejects missing and non-image paths', () => {
    expect(resolveOrcaImageAttachmentInput('/tmp/missing-orca-image.png')).toBeNull();
    expect(resolveOrcaImageAttachmentInput('/tmp/file.txt')).toBeNull();
  });
});
