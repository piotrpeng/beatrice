/**
 * Claude 会话的生图工具 `kwork_image`:节点代发,用 Codex 订阅出图,token 不出节点。
 *
 * 只给 Claude 挂(awb-cc.ts):Codex 自带生图工具,再挂一份只会重复。
 * 节点不在 Codex 订阅模式时不挂,不留必失败的工具。
 */
import { createLogger } from '../logger.js';
import { createAwbNodeClient } from './controlPlane.js';

const log = createLogger('awb/imageTool');

export const KWORK_IMAGE_MCP_SERVER = 'kwork_image';
export const KWORK_IMAGE_MCP_COMMAND = 'python3';
export const KWORK_IMAGE_MCP_SCRIPT = '/opt/awb/libexec/awb-image-mcp.py';

/**
 * 让节点备好访问文件,返回 MCP 启动参数;这次不该挂时返回 null。
 * 用量要记到 Server 会话(`sess_*`)上才算进额度,所以传的是 Server 会话号。
 * 查询或节点出错时会话照常可用,只是这次不挂。
 */
export async function attachImageTool(sessionId: string): Promise<string[] | null> {
  try {
    const { readAwbSessionIdBinding } = await import('./chatTransport.js');
    const awbSessionId = await readAwbSessionIdBinding(sessionId);
    if (!awbSessionId) return null;
    const { available } = await createAwbNodeClient().rpc<{ available: boolean }>(
      'image_tool_attach',
      {},
    );
    return available ? [KWORK_IMAGE_MCP_SCRIPT, '--session', awbSessionId] : null;
  } catch (err) {
    log.warn('image tool unavailable for this session', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}
