// 添加 / 覆盖模型：显示名、上下文窗口、手工添加、自定义档位。Claude 模型的窗口只有 200K / 1M 两档。
import { FormEvent, useState } from "react";
import { MODEL_EFFORT_IDS, MODEL_EFFORT_LABELS, MODEL_ENGINE_LABELS, type GlobalModelOverride, type ModelEngine } from "../../api";
import Modal from "../../components/Modal";
import { CLAUDE_CONTEXT_1M, CLAUDE_CONTEXT_STANDARD, claudeContextWindow, isClaudeModelId, notifyErr } from "./common";
import { LIMITS, MODEL_ID_RE } from "../../fieldLimits";

export type ModelDraft = { id: string; editing: boolean; displayName: string; contextWindow: string; manual: boolean; efforts: string[] };

export default function ModelFormModal({
  engine,
  draft,
  busy,
  onSave,
  onClose,
}: {
  engine: ModelEngine;
  draft: ModelDraft;
  busy: boolean;
  onSave: (id: string, override: GlobalModelOverride) => void;
  onClose: () => void;
}) {
  const [modelId, setModelId] = useState(draft.id);
  const [displayName, setDisplayName] = useState(draft.displayName);
  const [contextWindow, setContextWindow] = useState(draft.contextWindow);
  const [manual, setManual] = useState(draft.manual);
  const [efforts, setEfforts] = useState<string[]>(draft.efforts);
  const allEfforts = MODEL_EFFORT_IDS[engine];

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const id = modelId.trim();
    const windowSize = Number(contextWindow);
    if (!id) return notifyErr("模型 id 必填");
    if (!MODEL_ID_RE.test(id)) return notifyErr("模型 id 只能用字母、数字和 . _ : / -，最多 128 个字符");
    if (!Number.isInteger(windowSize) || windowSize <= 0) return notifyErr("上下文窗口必须是正整数");
    onSave(id, {
      display_name: displayName.trim() || null,
      context_window: isClaudeModelId(id) ? claudeContextWindow(windowSize) : windowSize,
      manual,
      efforts: efforts.length ? efforts : null,
    });
  };

  return (
    <Modal
      open
      title={draft.editing ? `编辑模型 ${draft.id}（${MODEL_ENGINE_LABELS[engine]}）` : `添加 / 覆盖模型（${MODEL_ENGINE_LABELS[engine]}）`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="secondary" onClick={onClose}>取消</button>
          <button type="submit" form="global-model-form" disabled={busy || !MODEL_ID_RE.test(modelId.trim()) || !contextWindow.trim()}>{busy ? "保存中..." : "保存"}</button>
        </>
      }
    >
      <form id="global-model-form" onSubmit={submit}>
        <div className="row">
          <label className="flex-1">
            模型 id
            <input
              autoFocus
              value={modelId}
              disabled={draft.editing}
              maxLength={LIMITS.modelId}
              onChange={(event) => {
                const next = event.target.value;
                setModelId(next);
                if (isClaudeModelId(next)) setContextWindow(String(claudeContextWindow(Number(contextWindow) || CLAUDE_CONTEXT_STANDARD)));
              }}
            />
            {modelId.trim() && !MODEL_ID_RE.test(modelId.trim()) && <span className="err">只能用字母、数字和 . _ : / -</span>}
          </label>
          <label>
            上下文窗口
            {isClaudeModelId(modelId) ? (
              <select value={String(claudeContextWindow(Number(contextWindow) || CLAUDE_CONTEXT_STANDARD))} onChange={(event) => setContextWindow(event.target.value)}>
                <option value={String(CLAUDE_CONTEXT_STANDARD)}>200,000（标准）</option>
                <option value={String(CLAUDE_CONTEXT_1M)}>1,000,000（1M，需 extra usage）</option>
              </select>
            ) : (
              <input type="number" min="1000" max="10000000" value={contextWindow} onChange={(event) => setContextWindow(event.target.value)} />
            )}
          </label>
          <label>
            显示名
            <input value={displayName} maxLength={LIMITS.modelDisplayName} onChange={(event) => setDisplayName(event.target.value)} />
          </label>
        </div>
        <label className="checkbox-inline mt-8">
          <input type="checkbox" checked={manual} onChange={(event) => setManual(event.target.checked)} />
          <span>手工添加（上游目录没报也算可用，并出现在分组勾选里）</span>
        </label>
        <fieldset className="effort-picker">
          <legend>可用档位 <span className="muted">不勾 = 自动（上报 / 探测 / 按模型名推测）</span></legend>
          {allEfforts.map((effort) => (
            <label key={effort} className="checkbox-inline">
              <input
                type="checkbox"
                checked={efforts.includes(effort)}
                onChange={(event) => setEfforts((prev) => allEfforts.filter((id) => (id === effort ? event.target.checked : prev.includes(id))))}
              />
              <span>{MODEL_EFFORT_LABELS[effort] || effort}</span>
            </label>
          ))}
        </fieldset>
      </form>
    </Modal>
  );
}
