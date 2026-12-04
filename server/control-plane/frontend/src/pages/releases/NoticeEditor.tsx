// 更新公告：语言切换、主题编辑、客户端预览、JSON 导入导出。
import { ChangeEvent, useState } from "react";
import { Segmented } from "../../components/ui";
import { LIMITS } from "../../fieldLimits";
import { IconDownload, IconPlus, IconUpload, IconX } from "../../icons";
import {
  parseReleaseNoticeJson,
  releaseNoticeJson,
  releaseNoticeTemplate,
  type ReleaseNoticeCategory,
} from "../../releaseNoticeJson";
import { errText } from "../insights/format";
import {
  CATEGORY_LABELS,
  CATEGORY_ORDER,
  LOCALE_LABELS,
  NOTICE_LOCALES,
  downloadJson,
  editableContent,
  emptyTopic,
  nextTopicId,
  noticeComplete,
  renderableTopics,
  serializeAll,
  type LocalizedContent,
  type NoticeContent,
  type NoticeLocale,
  type NoticeTopic,
} from "./model";

function TopicHead({ topic }: { topic: NoticeTopic }) {
  return (
    <div className="release-preview-topic-head">
      {topic.emoji?.trim() && <span>{topic.emoji.trim()}</span>}
      <strong>{topic.title.trim()}</strong>
      {Boolean(topic.contributors?.length) && (
        <span className="release-preview-contributors">{topic.contributors?.filter(Boolean).join(" · ")}</span>
      )}
    </div>
  );
}

function Preview({ version, date, content }: { version: string; date: string; content: LocalizedContent }) {
  const topics = renderableTopics(content);
  const categorized = topics.length > 0 && topics.every((topic) => topic.category);
  // Mirrors the client: pre-1.2 notices already carry an emoji marker per
  // entry, so only title-only entries get the list bullet.
  const topicNode = (topic: NoticeTopic, index: number) => {
    const marked = !topic.emoji?.trim();
    return (
      <section
        className={marked ? "release-preview-topic release-preview-topic--marked" : "release-preview-topic"}
        key={topic.id || index}
      >
        {marked && (
          <span className="release-preview-bullet" aria-hidden="true">
            •
          </span>
        )}
        <div className="release-preview-topic-body">
          <TopicHead topic={topic} />
          {topic.text?.trim() && <p>{topic.text.trim()}</p>}
        </div>
      </section>
    );
  };
  return (
    <div className="release-preview-shell">
      <div className="release-preview-title">更新公告</div>
      <div className="release-preview-content">
        <div className="release-preview-meta">
          <span className="release-preview-version">v{version.trim() || "0.0.0"}</span>
          <span>{date || "发布日期"}</span>
        </div>
        {content.intro?.trim() && <p className="release-preview-intro">{content.intro.trim()}</p>}
        {categorized
          ? CATEGORY_ORDER.map((category) => {
              const group = topics.filter((topic) => topic.category === category);
              if (!group.length) return null;
              return (
                <div key={category} className="release-preview-group">
                  <div className="release-preview-group-title">{CATEGORY_LABELS[category]}</div>
                  {group.map(topicNode)}
                </div>
              );
            })
          : topics.map(topicNode)}
        {!topics.length && <div className="release-preview-empty">填写主题标题后可预览。</div>}
      </div>
    </div>
  );
}

export default function NoticeEditor({
  version,
  date,
  content,
  onChange,
  readOnly = false,
}: {
  version: string;
  date: string;
  content: NoticeContent;
  onChange: (next: NoticeContent) => void;
  readOnly?: boolean;
}) {
  const [locale, setLocale] = useState<NoticeLocale>("zh-CN");
  // 主区窄时编辑和预览二选一（样式里按容器宽度切换），宽时并排
  const [pane, setPane] = useState<"edit" | "preview">("edit");
  const [importMsg, setImportMsg] = useState("");
  const [importErr, setImportErr] = useState("");
  const active = content[locale];
  const exportable = NOTICE_LOCALES.every((l) => noticeComplete(content[l]));

  const update = (fn: (c: LocalizedContent) => LocalizedContent) => onChange({ ...content, [locale]: fn(active) });
  const updateTopic = (index: number, patch: Partial<NoticeTopic>) =>
    update((c) => ({ ...c, topics: (c.topics ?? []).map((t, i) => (i === index ? { ...t, ...patch } : t)) }));
  const addTopic = () =>
    update((c) => {
      const topics = c.topics ?? [];
      return { ...c, topics: [...topics, { ...emptyTopic(), id: nextTopicId(topics) }] };
    });
  const removeTopic = (index: number) =>
    update((c) => {
      const topics = (c.topics ?? []).filter((_, i) => i !== index);
      return { ...c, topics: topics.length ? topics : [emptyTopic()] };
    });

  const importJson = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setImportErr("");
    setImportMsg("");
    if (!file.name.toLowerCase().endsWith(".json")) return setImportErr("导入失败：请选择 JSON 文件");
    if (file.size > 1024 * 1024) return setImportErr("导入失败：JSON 文件不能超过 1 MB");
    try {
      const doc = parseReleaseNoticeJson(await file.text());
      onChange({
        "zh-CN": editableContent(doc.contentByLocale["zh-CN"]),
        en: editableContent(doc.contentByLocale.en),
      });
      setLocale("zh-CN");
      setImportMsg(
        `已导入 ${doc.contentByLocale["zh-CN"].topics.length} 个中文主题和 ${doc.contentByLocale.en.topics.length} 个英文主题，请确认预览后保存草稿。`
      );
    } catch (error) {
      setImportErr(`导入失败：${errText(error)}`);
    }
  };

  return (
    <div className="rel-notice">
      <div className="rel-notice-bar">
        <div className="release-notice-tabs" role="tablist" aria-label="公告语言">
          {NOTICE_LOCALES.map((l) => (
            <button
              type="button"
              role="tab"
              aria-selected={locale === l}
              className={locale === l ? "active" : ""}
              onClick={() => setLocale(l)}
              key={l}
            >
              {LOCALE_LABELS[l]}
              <span>{renderableTopics(content[l]).length}</span>
            </button>
          ))}
        </div>
        <div className="release-notice-tools">
          <button
            type="button"
            className="secondary sm"
            onClick={() => downloadJson("kwork-release-notice-template.json", releaseNoticeJson(releaseNoticeTemplate().contentByLocale))}
          >
            <IconDownload />
            下载 JSON 模板
          </button>
          {!readOnly && (
            <label className="btn secondary sm file-button" title="文件不超过 1 MB；导入后请确认预览再保存草稿">
              <IconUpload />
              导入 JSON
              <input type="file" accept=".json,application/json" onChange={(e) => void importJson(e)} />
            </label>
          )}
          <button
            type="button"
            className="secondary sm"
            onClick={() => downloadJson(`kwork-release-notice-${version.trim() || "draft"}.json`, releaseNoticeJson(serializeAll(content)))}
            disabled={!exportable}
            title={!exportable ? "中英文主题填写完整后可导出" : undefined}
          >
            <IconDownload />
            导出当前公告
          </button>
        </div>
      </div>
      {importMsg && <p className="ok release-notice-feedback">{importMsg}</p>}
      {importErr && <p className="err release-notice-feedback">{importErr}</p>}

      <div className="rel-pane-switch">
        <Segmented options={[{ value: "edit", label: "编辑" }, { value: "preview", label: "预览" }]} value={pane} onChange={setPane} />
      </div>
      <div className="release-notice-workspace" data-pane={pane}>
        <fieldset className="release-notice-editor rel-fieldset" disabled={readOnly}>
          <label>
            版本导语 <span className="faint">可选</span>
            <textarea
              value={active.intro || ""}
              onChange={(e) => update((c) => ({ ...c, intro: e.target.value }))}
              maxLength={LIMITS.releaseIntro}
              rows={3}
              placeholder={locale === "zh-CN" ? "概括本次更新最重要的变化" : "Summarize the most important changes"}
            />
          </label>
          <div className="release-topic-list">
            {(active.topics ?? []).map((topic, index) => (
              <fieldset className="release-topic-editor" key={topic.id || index}>
                <legend>主题 {index + 1}</legend>
                {!readOnly && (
                  <button
                    type="button"
                    className="icon-btn release-topic-remove"
                    aria-label={`删除主题 ${index + 1}`}
                    title="删除主题"
                    onClick={() => removeTopic(index)}
                  >
                    <IconX />
                  </button>
                )}
                <div className="release-topic-title-row">
                  <label>
                    分类
                    <select
                      value={topic.category || "feature"}
                      onChange={(e) => updateTopic(index, { category: e.target.value as ReleaseNoticeCategory })}
                    >
                      {CATEGORY_ORDER.map((c) => (
                        <option key={c} value={c}>
                          {CATEGORY_LABELS[c]}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    标题
                    <input
                      value={topic.title}
                      maxLength={LIMITS.releaseTopicTitle}
                      onChange={(e) => updateTopic(index, { title: e.target.value })}
                      placeholder={locale === "zh-CN" ? "用户能感知的变化" : "User-facing change"}
                    />
                  </label>
                </div>
                <label>
                  贡献者 <span className="faint">可选，用逗号分隔</span>
                  <input
                    value={(topic.contributors ?? []).join(", ")}
                    onChange={(e) => updateTopic(index, { contributors: e.target.value.split(/[,，]/).map((n) => n.trim()) })}
                    placeholder="例如：Alex, Morgan"
                  />
                </label>
                {(topic.contributors ?? []).some((name) => name.length > LIMITS.releaseContributor) && (
                  <p className="err">每个贡献者的名字不能超过 {LIMITS.releaseContributor} 个字，超过的发布前会被拦住</p>
                )}
              </fieldset>
            ))}
          </div>
          {!readOnly && (
            <button type="button" className="secondary release-add-topic" onClick={addTopic}>
              <IconPlus />
              添加主题
            </button>
          )}
        </fieldset>
        <div className="release-notice-preview" aria-label={`${LOCALE_LABELS[locale]}公告预览`}>
          <div className="release-preview-label">客户端预览 · {LOCALE_LABELS[locale]}</div>
          <Preview version={version} date={date} content={active} />
        </div>
      </div>
    </div>
  );
}
