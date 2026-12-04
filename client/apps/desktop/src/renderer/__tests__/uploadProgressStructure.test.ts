import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '../..');
const read = (relative: string) => fs.readFileSync(path.join(root, relative), 'utf8');

describe('upload progress closed-loop structure', () => {
  it('uses one dedicated correlated channel across main, preload, and renderer types', () => {
    const main = read('main/file-browser/index.ts');
    const preload = read('preload/preload.ts');
    const types = read('renderer/vite-env.d.ts');
    for (const source of [main, preload]) {
      expect(source).toContain('maker:file-browser:upload-progress');
    }
    for (const source of [main, preload, types]) {
      expect(source).toContain('uploadId');
      expect(source).toContain('completedBytes');
      expect(source).toContain('currentPath');
      expect(source).toContain('errors');
    }
  });

  it('renders persistent progress in both browser surfaces and gates upload actions', () => {
    const docSidebar = read('renderer/features/cc-agent/workdir-browse/WorkdirBrowseSidebar.tsx');
    const rightSidebar = read('renderer/features/right-sidebar/plugins/file-browser/FileBrowserBody.tsx');
    for (const source of [docSidebar, rightSidebar]) {
      expect(source).toContain('<UploadProgressRow progress={uploadProgress} />');
      expect(source).toContain('disabled={isUploading}');
      expect(source).toContain('onUploadFiles={isUploading || !canWriteRemote ? undefined : handleUploadFiles}');
      expect(source).toContain('onUploadFolder={isUploading || !canWriteRemote ? undefined : handleUploadFolder}');
    }
  });
});
