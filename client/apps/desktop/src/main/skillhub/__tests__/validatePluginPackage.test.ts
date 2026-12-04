import { describe, expect, it } from 'vitest';
import JSZip from 'jszip';

import { parsePluginManifestJson, validatePluginZip } from '../validatePluginPackage';

describe('parsePluginManifestJson', () => {
  it('requires name and description', () => {
    expect(() => parsePluginManifestJson('{')).toThrow(/JSON/);
    expect(() => parsePluginManifestJson(JSON.stringify({ name: 'demo-plugin' }))).toThrow(/description/);
    expect(parsePluginManifestJson(JSON.stringify({ name: 'demo-plugin', description: 'D' }))).toEqual({
      name: 'demo-plugin',
      description: 'D',
    });
  });
});

describe('validatePluginZip', () => {
  it('rejects folder name mismatch (claude-code)', async () => {
    const zip = new JSZip();
    zip.file(
      'other/.claude-plugin/plugin.json',
      JSON.stringify({ name: 'demo-plugin', description: 'D' }),
    );
    const buf = Buffer.from(await zip.generateAsync({ type: 'nodebuffer' }));
    await expect(validatePluginZip(buf, 'claude-code')).rejects.toThrow(/不一致/);
  });

  it('reads the codex manifest folder, not the claude one', async () => {
    const zip = new JSZip();
    zip.file(
      'demo-plugin/.codex-plugin/plugin.json',
      JSON.stringify({ name: 'demo-plugin', description: 'D' }),
    );
    const buf = Buffer.from(await zip.generateAsync({ type: 'nodebuffer' }));
    await expect(validatePluginZip(buf, 'codex')).resolves.toEqual({
      name: 'demo-plugin',
      description: 'D',
    });
    // 同一份包用 claude-code 校验时应该视为"没有 plugin.json"(格式不对口)。
    await expect(validatePluginZip(buf, 'claude-code')).rejects.toThrow(/不一致/);
  });
});
