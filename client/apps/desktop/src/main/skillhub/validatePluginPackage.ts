import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';

const PLUGIN_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,199}$/;

export interface ValidPluginManifest {
  name: string;
  description: string;
}

export type PluginAgent = 'claude-code' | 'codex';

/** manifest 所在的约定子目录名——两个引擎的插件包格式不同,只有这一处不同。 */
function manifestFolderName(agent: PluginAgent): '.claude-plugin' | '.codex-plugin' {
  return agent === 'codex' ? '.codex-plugin' : '.claude-plugin';
}

export function parsePluginManifestJson(text: string): ValidPluginManifest {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new Error(`plugin.json 不是合法 JSON：${err instanceof Error ? err.message : String(err)}`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('plugin.json 必须是对象');
  }
  const rec = data as Record<string, unknown>;
  const name = typeof rec.name === 'string' ? rec.name.trim() : '';
  const description = typeof rec.description === 'string' ? rec.description.trim() : '';
  if (!name || !description) {
    throw new Error('plugin.json 必须包含非空的 name 与 description');
  }
  if (!PLUGIN_NAME_RE.test(name)) {
    throw new Error(`plugin name "${name}" 不符合 ^[a-z0-9][a-z0-9._-]{0,199}$`);
  }
  return { name, description };
}

function folderOfManifest(relPath: string, agent: PluginAgent): string {
  const parts = relPath.replace(/\\/g, '/').split('/').filter(Boolean);
  if (parts.length >= 2 && parts[parts.length - 2] === manifestFolderName(agent)) {
    return parts.length >= 3 ? parts[parts.length - 3]! : '';
  }
  return parts.length >= 2 ? parts[parts.length - 2]! : '';
}

export async function validatePluginZip(
  zipBytes: Buffer,
  agent: PluginAgent,
): Promise<ValidPluginManifest> {
  const zip = await JSZip.loadAsync(zipBytes);
  const manifestDir = manifestFolderName(agent);
  const candidates = Object.keys(zip.files)
    .map((n) => n.replace(/\\/g, '/'))
    .filter((n) => !zip.files[n]?.dir && n.split('/').pop()?.toLowerCase() === 'plugin.json');
  if (candidates.length === 0) {
    throw new Error('压缩包里没有 plugin.json');
  }
  candidates.sort((a, b) => {
    const ap = a.includes(`/${manifestDir}/plugin.json`) ? 0 : 1;
    const bp = b.includes(`/${manifestDir}/plugin.json`) ? 0 : 1;
    return ap - bp || a.split('/').length - b.split('/').length;
  });
  const chosen = candidates[0]!;
  const text = await zip.files[chosen]!.async('string');
  const parsed = parsePluginManifestJson(text);
  const folder = folderOfManifest(chosen, agent);
  if (folder && folder.toLowerCase() !== parsed.name.toLowerCase()) {
    throw new Error(`plugin.json name "${parsed.name}" 与目录名 "${folder}" 不一致`);
  }
  return parsed;
}

export async function validatePluginDirectory(
  rootDir: string,
  agent: PluginAgent,
): Promise<ValidPluginManifest> {
  const abs = path.resolve(rootDir);
  const candidates = [
    path.join(abs, manifestFolderName(agent), 'plugin.json'),
    path.join(abs, 'plugin.json'),
  ];
  const hit = candidates.find((p) => fs.existsSync(p));
  if (!hit) throw new Error('文件夹里没有 plugin.json');
  const text = await fs.promises.readFile(hit, 'utf8');
  const parsed = parsePluginManifestJson(text);
  const folder = path.basename(abs);
  if (folder && folder.toLowerCase() !== parsed.name.toLowerCase()) {
    throw new Error(`plugin.json name "${parsed.name}" 与目录名 "${folder}" 不一致`);
  }
  return parsed;
}
