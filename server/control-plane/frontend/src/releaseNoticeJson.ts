export const RELEASE_NOTICE_SCHEMA_VERSION = 1 as const;
export const RELEASE_NOTICE_LOCALES = ["zh-CN", "en"] as const;
export const RELEASE_NOTICE_CATEGORIES = ["feature", "improvement", "fix"] as const;

export type ReleaseNoticeLocale = (typeof RELEASE_NOTICE_LOCALES)[number];
export type ReleaseNoticeCategory = (typeof RELEASE_NOTICE_CATEGORIES)[number];

export type ReleaseNoticeTopic = {
  id?: string;
  /** Legacy-only. New notices are title-only; kept so old payloads still parse. */
  emoji?: string;
  title: string;
  /** Legacy-only, same reason as `emoji`. */
  text?: string;
  /** Which group this entry renders under. Absent ⇒ legacy flat list. */
  category?: ReleaseNoticeCategory;
  contributors?: string[];
};

export type ReleaseNoticeLocalizedContent = {
  intro?: string;
  topics: ReleaseNoticeTopic[];
};

export type ReleaseNoticeDocument = {
  schemaVersion: typeof RELEASE_NOTICE_SCHEMA_VERSION;
  contentByLocale: Record<ReleaseNoticeLocale, ReleaseNoticeLocalizedContent>;
};

const ALLOWED_ROOT_KEYS = new Set(["schemaVersion", "contentByLocale"]);
const ALLOWED_CONTENT_KEYS = new Set(["intro", "topics"]);
const ALLOWED_TOPIC_KEYS = new Set(["id", "emoji", "title", "text", "category", "contributors"]);

function parseCategory(value: unknown, path: string): ReleaseNoticeCategory | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !(RELEASE_NOTICE_CATEGORIES as readonly string[]).includes(value)) {
    throw new Error(`${path}.category 只能是 ${RELEASE_NOTICE_CATEGORIES.join(" / ")}`);
  }
  return value as ReleaseNoticeCategory;
}

function objectAt(value: unknown, path: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${path} 必须是对象`);
  }
  return value as Record<string, unknown>;
}

function rejectUnknownKeys(value: Record<string, unknown>, allowed: Set<string>, path: string) {
  const unknown = Object.keys(value).find((key) => !allowed.has(key));
  if (unknown) throw new Error(`${path}.${unknown} 是不支持的字段`);
}

function optionalString(value: unknown, path: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`${path} 必须是字符串`);
  return value.trim() || undefined;
}

function requiredString(value: unknown, path: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${path} 不能为空`);
  return value.trim();
}

function parseTopic(value: unknown, path: string): ReleaseNoticeTopic {
  const topic = objectAt(value, path);
  rejectUnknownKeys(topic, ALLOWED_TOPIC_KEYS, path);
  const contributors = topic.contributors;
  if (contributors !== undefined && !Array.isArray(contributors)) {
    throw new Error(`${path}.contributors 必须是字符串数组`);
  }
  const parsedContributors = (contributors ?? []).map((name, index) => {
    if (typeof name !== "string" || !name.trim()) {
      throw new Error(`${path}.contributors[${index}] 不能为空`);
    }
    return name.trim();
  });
  return {
    id: optionalString(topic.id, `${path}.id`),
    emoji: optionalString(topic.emoji, `${path}.emoji`),
    title: requiredString(topic.title, `${path}.title`),
    text: optionalString(topic.text, `${path}.text`),
    category: parseCategory(topic.category, path),
    contributors: parsedContributors.length ? [...new Set(parsedContributors)] : undefined,
  };
}

function parseLocalizedContent(value: unknown, path: string): ReleaseNoticeLocalizedContent {
  const content = objectAt(value, path);
  rejectUnknownKeys(content, ALLOWED_CONTENT_KEYS, path);
  if (!Array.isArray(content.topics) || content.topics.length === 0) {
    throw new Error(`${path}.topics 必须至少包含一个主题`);
  }
  const topics = content.topics.map((topic, index) => parseTopic(topic, `${path}.topics[${index}]`));
  const ids = topics.map((topic) => topic.id).filter((id): id is string => Boolean(id));
  const duplicateId = ids.find((id, index) => ids.indexOf(id) !== index);
  if (duplicateId) throw new Error(`${path}.topics 存在重复 id：${duplicateId}`);
  return {
    intro: optionalString(content.intro, `${path}.intro`),
    topics,
  };
}

export function parseReleaseNoticeJson(text: string): ReleaseNoticeDocument {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("文件不是合法的 JSON");
  }
  const document = objectAt(raw, "根节点");
  rejectUnknownKeys(document, ALLOWED_ROOT_KEYS, "根节点");
  if (document.schemaVersion !== RELEASE_NOTICE_SCHEMA_VERSION) {
    throw new Error(`schemaVersion 必须是 ${RELEASE_NOTICE_SCHEMA_VERSION}`);
  }
  const localized = objectAt(document.contentByLocale, "contentByLocale");
  return {
    schemaVersion: RELEASE_NOTICE_SCHEMA_VERSION,
    contentByLocale: {
      "zh-CN": parseLocalizedContent(localized["zh-CN"], "contentByLocale.zh-CN"),
      en: parseLocalizedContent(localized.en, "contentByLocale.en"),
    },
  };
}

export function releaseNoticeJson(
  contentByLocale: Record<ReleaseNoticeLocale, ReleaseNoticeLocalizedContent>
): string {
  return `${JSON.stringify(
    { schemaVersion: RELEASE_NOTICE_SCHEMA_VERSION, contentByLocale },
    null,
    2
  )}\n`;
}

export function releaseNoticeTemplate(): ReleaseNoticeDocument {
  return {
    schemaVersion: RELEASE_NOTICE_SCHEMA_VERSION,
    contentByLocale: {
      "zh-CN": {
        intro: "本次更新带来项目文件夹导入，并优化了公告阅读体验。",
        topics: [
          {
            id: "workspace-import",
            title: "支持把本地项目文件夹导入到工作区",
            category: "feature",
            contributors: ["Marcus"],
          },
          {
            id: "notice-readability",
            title: "更新公告按新功能、改进、问题修复分组展示",
            category: "improvement",
          },
          {
            id: "notice-load",
            title: "修复查看更新公告偶尔失败的问题",
            category: "fix",
          },
        ],
      },
      en: {
        intro: "This release brings folder import into the workspace, plus a more readable release notice.",
        topics: [
          {
            id: "workspace-import",
            title: "Import a local project folder into your workspace",
            category: "feature",
            contributors: ["Marcus"],
          },
          {
            id: "notice-readability",
            title: "Release notes are grouped into features, improvements, and fixes",
            category: "improvement",
          },
          {
            id: "notice-load",
            title: "Fixed release notes that occasionally failed to load",
            category: "fix",
          },
        ],
      },
    },
  };
}
