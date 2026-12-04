/**
 * Solo 会话以用户本人身份操作团队空间:`kwork_team` MCP 的令牌与挂载。
 *
 * 引擎起（或接回）时向控制面要一枚绑定（用户, 会话）的短期令牌，经节点 RPC 写进
 * operator 的 `state/team/solo/<会话>.json`；MCP 条目是静态的（`--session <会话>`，每次
 * 调用现读该文件），所以接回旧进程、令牌换新都不用重起引擎。只有开关关了控制面才回 null、
 * 不挂 MCP；用户还没加入团队空间也照挂（工具自己报「先 space_create」，建完同一会话直接可用）。令牌不进日志。
 *
 * 引擎中立：Claude（awb-cc.ts）与 Codex（codex-cc.ts）共用这里。
 */
import { createLogger } from '../logger.js';
import { TeamHttpError, teamRequest } from '../team/teamHttp.js';
import { createAwbNodeClient } from './controlPlane.js';

const log = createLogger('awb/soloTeam');

export const KWORK_TEAM_MCP_SERVER = 'kwork_team';
export const KWORK_TEAM_MCP_COMMAND = 'python3';
export const KWORK_TEAM_MCP_SCRIPT = '/opt/awb/libexec/awb-team-mcp.py';

export function kworkTeamMcpArgs(sessionId: string): string[] {
  return [KWORK_TEAM_MCP_SCRIPT, '--session', sessionId];
}

/** 同一会话的签发 / 吊销排队，避免软关后的吊销晚到把新签的令牌一起作废。 */
const inflight = new Map<string, Promise<unknown>>();

function serialize<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
  const prev = inflight.get(sessionId) ?? Promise.resolve();
  const next = prev.then(task, task);
  inflight.set(sessionId, next);
  void next.finally(() => {
    if (inflight.get(sessionId) === next) inflight.delete(sessionId);
  }).catch(() => {});
  return next;
}

/**
 * 签令牌并写到节点。返回是否该挂 `kwork_team`。
 * 开关关了：清掉可能残留的令牌文件，返回 false。
 * 控制面或节点出错：会话照常可用，只是这次不挂（返回 false）。
 */
export function attachSoloTeamTools(sessionId: string): Promise<boolean> {
  return serialize(sessionId, async () => {
    try {
      const { token } = await teamRequest<{ token: string | null }>('POST', '/team/v1/me/solo-token', {
        session_id: sessionId,
      });
      const client = createAwbNodeClient();
      if (!token) {
        await client.rpc('team_solo_detach', { session_id: sessionId });
        return false;
      }
      await client.rpc('team_solo_attach', { session_id: sessionId, token });
      return true;
    } catch (err) {
      log.warn('solo team tools unavailable for this session', {
        sessionId,
        error: err instanceof TeamHttpError ? err.code : err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  });
}

/** 会话关闭：吊销令牌并删节点上的文件。尽力而为，失败只记日志（令牌自带 7 天绝对过期）。 */
export function revokeSoloTeamTools(sessionId: string): Promise<void> {
  return serialize(sessionId, async () => {
    try {
      await teamRequest('DELETE', `/team/v1/me/solo-token/${encodeURIComponent(sessionId)}`);
    } catch (err) {
      log.warn('solo team token revoke failed', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    try {
      await createAwbNodeClient().rpc('team_solo_detach', { session_id: sessionId });
    } catch {
      /* 节点不可达时文件留着，令牌已在控制面作废 */
    }
  });
}
