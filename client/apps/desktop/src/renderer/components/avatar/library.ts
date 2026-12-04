/**
 * 数字员工头像库：`assets/avatars/<系列>/<序号>-<名字>.webp`，一个文件夹是一个系列（选择器里的一个页签），
 * 序号只管排序。存进员工的值是 `preset:<系列>/<名字>`；上传的图存 data URL。
 * 库里都是 AI 角色，只给数字员工用；人只能上传自己的图。
 */
const FILES = import.meta.glob<string>('../../assets/avatars/*/*.webp', {
  eager: true,
  query: '?url',
  import: 'default',
});

export interface AvatarPreset {
  /** `<系列>/<名字>` */
  key: string;
  series: string;
  name: string;
  url: string;
}

export const PRESET_PREFIX = 'preset:';

export const AVATAR_PRESETS: AvatarPreset[] = Object.entries(FILES)
  .sort(([a], [b]) => a.localeCompare(b))
  .map(([path, url]) => {
    const [series, file] = path.split('/').slice(-2);
    const name = file.replace(/^\d+-/, '').replace(/\.webp$/, '');
    return { key: `${series}/${name}`, series, name, url };
  });

export const AVATAR_SERIES: string[] = [...new Set(AVATAR_PRESETS.map((p) => p.series))];

const BY_KEY = new Map(AVATAR_PRESETS.map((p) => [p.key, p]));

export function presetValue(preset: AvatarPreset): string {
  return PRESET_PREFIX + preset.key;
}

/** 值指向库里的哪张图；不是 `preset:` 或库里已经没有这张时为 undefined */
export function presetOf(value: string | null | undefined): AvatarPreset | undefined {
  return value?.startsWith(PRESET_PREFIX) ? BY_KEY.get(value.slice(PRESET_PREFIX.length)) : undefined;
}

/** 没设头像的数字员工按名字取一张（整串名字参与，前缀相同的 acc-ux-… 也会散开），同一个名字到处是同一张 */
export function fallbackPreset(name: string): AvatarPreset {
  let h = 0;
  for (const ch of name || '') h = (h * 31 + ch.codePointAt(0)!) >>> 0;
  return AVATAR_PRESETS[h % AVATAR_PRESETS.length];
}

/** 预览里显示的角色名：文件名首字母大写（专有名词，各语言一样） */
export function presetLabel(preset: AvatarPreset): string {
  return preset.name.charAt(0).toUpperCase() + preset.name.slice(1);
}
