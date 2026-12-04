// 客户端发版：类型、常量和不碰 React 的纯函数。
import {
  RELEASE_NOTICE_CATEGORIES,
  type ReleaseNoticeCategory,
  type ReleaseNoticeLocalizedContent,
} from "../../releaseNoticeJson";
import type { Tone } from "../../components/ui";
import { LIMITS, SEMVER_RE } from "../../fieldLimits";

export const PLATFORMS = ["win32-x64", "win32-arm64", "darwin-arm64", "darwin-x64"] as const;
// 和 awb_cp/app.py 里 client_releases 的 max_upload_bytes 一致；超了服务端只回 413 就断开，浏览器只报网络错误
export const MAX_ASSET_BYTES = 500 * 1024 * 1024;
export const NOTICE_LOCALES = ["zh-CN", "en"] as const;
export type Platform = (typeof PLATFORMS)[number];
export type NoticeLocale = (typeof NOTICE_LOCALES)[number];

export const LOCALE_LABELS: Record<NoticeLocale, string> = { "zh-CN": "简体中文", en: "English" };

export const CATEGORY_LABELS: Record<ReleaseNoticeCategory, string> = {
  feature: "新功能",
  improvement: "改进",
  fix: "问题修复",
};
export const CATEGORY_ORDER = RELEASE_NOTICE_CATEGORIES;

export type Asset = {
  platform?: string;
  file?: string;
  filename?: string;
  name?: string;
  size?: number;
  sha256?: string;
  [key: string]: unknown;
};

export type NoticeTopic = {
  id?: string;
  emoji?: string;
  title: string;
  text?: string;
  category?: ReleaseNoticeCategory;
  contributors?: string[];
};

export type LocalizedContent = {
  intro?: string;
  topics?: NoticeTopic[];
  [key: string]: unknown;
};

export type Assets = Partial<Record<Platform, Asset>>;
export type NoticeContent = Record<NoticeLocale, LocalizedContent>;

export type Release = {
  version: string;
  date: string;
  status: "draft" | "published" | "withdrawn";
  assets: Assets;
  contentByLocale: Record<string, LocalizedContent>;
};

export function emptyTopic(index = 0): NoticeTopic {
  return { id: `topic-${index + 1}`, title: "", category: "feature", contributors: [] };
}

/**
 * 按 topics.length 生成 id 在「新增一个 → 删除较早一个 → 再新增」时会跟幸存的旧
 * topic 撞号(导出/导入往返因此失败、React key 也会重复)。避开已有 id 找一个
 * 没用过的编号,不重编号已有 topic(那会改掉已发布公告里的既有 id)。
 */
export function nextTopicId(existing: readonly NoticeTopic[]): string {
  const used = new Set(existing.map((topic) => topic.id));
  let n = existing.length + 1;
  while (used.has(`topic-${n}`)) n += 1;
  return `topic-${n}`;
}

export function emptyContent(): NoticeContent {
  return { "zh-CN": { intro: "", topics: [emptyTopic()] }, en: { intro: "", topics: [emptyTopic()] } };
}

export function editableContent(content?: LocalizedContent): LocalizedContent {
  const topics = Array.isArray(content?.topics)
    ? content.topics.map((topic, index) => ({
        ...topic,
        id: topic.id || `topic-${index + 1}`,
        emoji: topic.emoji || "",
        title: topic.title || "",
        text: topic.text || "",
        category: topic.category || "feature",
        contributors: Array.isArray(topic.contributors) ? topic.contributors : [],
      }))
    : [];
  return {
    ...content,
    intro: typeof content?.intro === "string" ? content.intro : "",
    topics: topics.length ? topics : [emptyTopic()],
  };
}

export function editableAll(byLocale?: Record<string, LocalizedContent>): NoticeContent {
  return { "zh-CN": editableContent(byLocale?.["zh-CN"]), en: editableContent(byLocale?.en) };
}

/** 只要有标题就能渲染；旧公告里的 text / emoji 原样保留，打开老草稿不丢数据。 */
export function renderableTopics(content?: LocalizedContent): NoticeTopic[] {
  return (content?.topics ?? []).filter((topic) => topic.title.trim());
}

export function serializeContent(content: LocalizedContent): ReleaseNoticeLocalizedContent {
  return {
    intro: content.intro?.trim() || undefined,
    topics: (content.topics ?? []).map((topic, index) => ({
      id: topic.id || `topic-${index + 1}`,
      emoji: topic.emoji?.trim() || undefined,
      title: topic.title.trim(),
      text: topic.text?.trim() || undefined,
      category: topic.category,
      contributors: topic.contributors?.map((name) => name.trim()).filter(Boolean) || undefined,
    })),
  };
}

export function serializeAll(content: NoticeContent) {
  return { "zh-CN": serializeContent(content["zh-CN"]), en: serializeContent(content.en) };
}

/** 一种语言的公告是否填写完整：至少一个主题，且每个主题都有标题（与服务端发布校验一致）。 */
export function noticeComplete(content: LocalizedContent): boolean {
  const topics = content.topics ?? [];
  return topics.length > 0 && topics.every((topic) => topic.title.trim());
}

export function downloadJson(filename: string, content: string) {
  const url = URL.createObjectURL(new Blob([content], { type: "application/json;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

export function releaseFrom(value: unknown): Release | null {
  if (!value || typeof value !== "object") return null;
  const body = value as Record<string, unknown>;
  const candidate = (body.release && typeof body.release === "object" ? body.release : body) as Release;
  return typeof candidate.version === "string" ? candidate : null;
}

export function releaseList(value: unknown): { items: Release[]; currentVersion: string | null } {
  if (!value || typeof value !== "object") return { items: [], currentVersion: null };
  const body = value as Record<string, unknown>;
  return {
    items: Array.isArray(body.items) ? body.items.map(releaseFrom).filter((item): item is Release => Boolean(item)) : [],
    currentVersion: typeof body.current_version === "string" ? body.current_version : null,
  };
}

export function formatBytes(value?: number): string {
  if (!Number.isFinite(value)) return "-";
  const size = Number(value);
  if (size < 1024) return `${size} B`;
  if (size < 1024 ** 2) return `${(size / 1024).toFixed(1)} KB`;
  if (size < 1024 ** 3) return `${(size / 1024 ** 2).toFixed(1)} MB`;
  return `${(size / 1024 ** 3).toFixed(2)} GB`;
}

export function statusOf(release: Pick<Release, "status">, isCurrent: boolean): { label: string; tone: Tone } {
  if (release.status === "withdrawn") return { label: "已撤回", tone: "off" };
  if (release.status === "published") return isCurrent ? { label: "当前版本", tone: "ok" } : { label: "已发布", tone: "ok" };
  return { label: "草稿", tone: "warn" };
}

export type Check = { key: string; ok: boolean; label: string; detail?: string; blocking: boolean };

export const isSemver = (version: string) => SEMVER_RE.test(version.trim());

/** 公告里超出服务端上限的字段（JSON 导入或旧草稿可能带进来）。返回空数组 = 都在上限内。 */
export function noticeOverLimits(content: LocalizedContent): string[] {
  const out: string[] = [];
  if ((content.intro || "").length > LIMITS.releaseIntro) out.push(`导语超过 ${LIMITS.releaseIntro} 字`);
  for (const topic of content.topics ?? []) {
    if ((topic.title || "").length > LIMITS.releaseTopicTitle) out.push(`主题「${topic.title.slice(0, 12)}…」的标题超过 ${LIMITS.releaseTopicTitle} 字`);
    if ((topic.text || "").length > LIMITS.releaseTopicText) out.push(`主题「${topic.title.slice(0, 12)}…」的正文超过 ${LIMITS.releaseTopicText} 字`);
    if ((topic.contributors ?? []).some((name) => name.length > LIMITS.releaseContributor)) out.push(`主题「${topic.title.slice(0, 12)}…」的贡献者名字超过 ${LIMITS.releaseContributor} 字`);
  }
  return out;
}

/** 发布前检查。blocking 的项不满足就不能发布；非 blocking 只是提醒（服务端也只要求至少一个平台包）。 */
export function publishChecks(input: { version: string; assets: Assets; content: NoticeContent; uploading: boolean }): Check[] {
  const have = PLATFORMS.filter((p) => input.assets[p]);
  const missing = PLATFORMS.filter((p) => !input.assets[p]);
  const overLimits = NOTICE_LOCALES.flatMap((locale) => noticeOverLimits(input.content[locale]));
  return [
    {
      key: "version",
      ok: isSemver(input.version),
      label: input.version.trim() ? "版本号是严格 SemVer（如 1.2.3）" : "已填写版本号",
      blocking: true,
    },
    { key: "limits", ok: overLimits.length === 0, label: "公告内容在长度上限内", detail: overLimits[0], blocking: true },
    {
      key: "assets",
      ok: have.length > 0,
      label: have.length > 0 ? `已上传 ${have.length}/${PLATFORMS.length} 个平台安装包` : "至少上传一个平台的安装包",
      detail: have.length > 0 && missing.length ? `${missing.join("、")} 未上传，这些平台的客户端不会收到本次更新` : undefined,
      blocking: true,
    },
    ...NOTICE_LOCALES.map((locale) => ({
      key: `notice-${locale}`,
      ok: noticeComplete(input.content[locale]),
      label: `${LOCALE_LABELS[locale]}公告填写完整`,
      detail: noticeComplete(input.content[locale]) ? undefined : "至少一个主题，且每个主题都要有标题",
      blocking: true,
    })),
    { key: "uploading", ok: !input.uploading, label: "安装包上传已结束", blocking: true },
  ];
}
