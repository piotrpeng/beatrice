/** 面板最后提交的完整 Worker 选择；不从各引擎的编辑草稿拼装。 */
// Modified by the Kwork project.
export interface WorkerCreationSelection {
  agent: 'claude-code' | 'codex' | 'pi';
  model: string;
  providerId: string | null;
  agentDeviceId: string | null;
  effort: string;
  fast: boolean;
}

export function normalizeWorkerCreationSelection(raw: unknown): WorkerCreationSelection | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Partial<WorkerCreationSelection>;
  const text = (input: unknown, limit: number) =>
    typeof input === 'string' && input.trim().length > 0 && input.length <= limit
    && !Array.from(input).some((character) => character.charCodeAt(0) < 32);
  if (
    !['claude-code', 'codex', 'pi'].includes(value.agent ?? '')
    || !text(value.model, 1024)
    || typeof value.effort !== 'string' || value.effort.length > 32
    || Array.from(value.effort).some((character) => character.charCodeAt(0) < 32)
    || typeof value.fast !== 'boolean'
    || !(value.providerId === null || text(value.providerId, 128))
    || !(value.agentDeviceId === null || text(value.agentDeviceId, 128))
  ) return null;
  return {
    agent: value.agent!, model: value.model!, providerId: value.providerId!,
    agentDeviceId: value.agentDeviceId!, effort: value.effort, fast: value.fast,
  };
}
