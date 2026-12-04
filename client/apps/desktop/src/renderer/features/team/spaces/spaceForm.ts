/**
 * 团队空间表单的公共规则，与控制面 awb_cp/team/spaces.py 保持一致。
 */
import type { TFunction } from 'i18next';
import { pinyin } from 'pinyin-pro';

import { decodeTeamError } from '../api';

export const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const MAX_SLUG = 64;

/** 连续的汉字（含扩展 A 和兼容区）。 */
const HAN_RUN = /[㐀-䶿一-鿿豈-﫿]+/g;
/** 平假名 / 片假名（含半角片假名）：有它说明不是中文名，汉字读音不同，不转拼音。 */
const KANA = /[ぁ-ゖ゛-ヿｦ-ﾟ]/;

/** 名称按汉语读才转拼音：日语 / 韩语界面或带假名的名称不转（东京是 tokyo 不是 dongjing），留空让用户自己填。 */
function romanizes(name: string, language?: string): boolean {
  return !/^(ja|ko)\b/.test(language ?? '') && !KANA.test(name);
}

/**
 * 名称 → slug（照 Multica nameToWorkspaceSlug）：汉字整段转拼音再拼起来（长沙 → changsha，多音字靠词库），
 * 其余非字母数字折成连字符。拼音转不出的字符（表情、假名、日韩名称）仍然丢掉。
 */
export function nameToSlug(name: string, language?: string): string {
  const latin = romanizes(name, language)
    ? name.replace(HAN_RUN, (run) => ` ${pinyin(run, { toneType: 'none', type: 'array', v: true }).join('')} `)
    : name;
  return latin
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, MAX_SLUG)
    .replace(/-$/, '');
}

/** 自动生成的 URL 是否丢掉了名称里的字符（汉字转了拼音不算丢）。 */
export function slugDropsChars(name: string, language?: string): boolean {
  return /[^\p{ASCII}]/u.test(romanizes(name, language) ? name.replace(HAN_RUN, '') : name);
}

/** slug → 默认任务前缀：字母数字取前 4 位转大写（服务端 default_prefix）。 */
export function prefixFromSlug(slug: string): string {
  return slug.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 4).toUpperCase();
}

/** 输入框里的任务前缀：只留大写字母数字，最多 10 位。 */
export function normalizePrefix(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10);
}

/** 服务端错误码 → 文案；没有对应文案时用服务端原话。 */
export function spaceErrorText(t: TFunction, error: unknown): string {
  const e = decodeTeamError(error);
  return t(`errors.${e.code}`, { defaultValue: e.message || t('errors.generic') });
}
