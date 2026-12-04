import { beforeEach, describe, expect, it, vi } from 'vitest';

const uploadLocal = vi.fn();
const getFilePath = vi.fn();

beforeEach(() => {
  uploadLocal.mockReset();
  getFilePath.mockReset();
  (globalThis as unknown as { window: unknown }).window = {
    electronAPI: {
      fileBrowser: { uploadLocal },
      getFilePath,
    },
  };
});

describe('uploadComposerFilesToAwbWorkspace', () => {
  it('uploads local paths under uploads/ and returns workspace-relative attachments', async () => {
    getFilePath.mockReturnValue('C:\\\\tmp\\\\note.md');
    uploadLocal.mockResolvedValue({
      ok: true,
      uploaded: [{ relPath: 'uploads/note.md', size: 12 }],
      errors: [],
    });

    const { uploadComposerFilesToAwbWorkspace } = await import('../awbComposerUpload');
    const file = { name: 'note.md' } as File;
    const result = await uploadComposerFilesToAwbWorkspace({
      workdir: 'awb://default',
      files: [file],
    });

    expect(uploadLocal).toHaveBeenCalledWith(
      expect.objectContaining({
        workdir: 'awb://default',
        remoteHostId: 'awb',
        destDir: 'uploads',
        localPaths: ['C:\\\\tmp\\\\note.md'],
      }),
    );
    expect(result.attachments).toHaveLength(1);
    expect(result.attachments[0]?.path).toBe('uploads/note.md');
    expect(result.attachments[0]?.name).toBe('note.md');
    expect(result.errors).toEqual([]);
  });

  it('surfaces upload failures', async () => {
    getFilePath.mockReturnValue('C:\\\\tmp\\\\a.png');
    uploadLocal.mockResolvedValue({ ok: false, message: 'boom' });
    const { uploadComposerFilesToAwbWorkspace } = await import('../awbComposerUpload');
    const result = await uploadComposerFilesToAwbWorkspace({
      workdir: 'awb://default',
      files: [{ name: 'a.png' } as File],
    });
    expect(result.attachments).toEqual([]);
    expect(result.errors[0]?.message).toContain('boom');
  });
});
