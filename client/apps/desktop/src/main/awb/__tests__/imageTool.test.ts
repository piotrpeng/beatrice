import { beforeEach, describe, expect, it, vi } from 'vitest';

const rpc = vi.hoisted(() => vi.fn());
const readAwbSessionIdBinding = vi.hoisted(() => vi.fn());

vi.mock('../../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../controlPlane.js', () => ({ createAwbNodeClient: () => ({ rpc }) }));
vi.mock('../chatTransport.js', () => ({ readAwbSessionIdBinding }));

import { attachImageTool } from '../imageTool';

beforeEach(() => {
  rpc.mockReset().mockResolvedValue({ available: true });
  readAwbSessionIdBinding.mockReset().mockResolvedValue('sess_1');
});

describe('attachImageTool', () => {
  it('节点能出图: MCP 参数带 Server 会话号,用量才记得到会话上', async () => {
    await expect(attachImageTool('desktop-1')).resolves.toEqual([
      '/opt/awb/libexec/awb-image-mcp.py',
      '--session',
      'sess_1',
    ]);
    expect(readAwbSessionIdBinding).toHaveBeenCalledWith('desktop-1');
    expect(rpc).toHaveBeenCalledWith('image_tool_attach', {});
  });

  it('节点不在 Codex 订阅模式: 不挂', async () => {
    rpc.mockResolvedValue({ available: false });
    await expect(attachImageTool('desktop-1')).resolves.toBeNull();
  });

  it('没有 Server 会话绑定: 不挂,也不问节点', async () => {
    readAwbSessionIdBinding.mockResolvedValue(null);
    await expect(attachImageTool('desktop-1')).resolves.toBeNull();
    expect(rpc).not.toHaveBeenCalled();
  });

  it('节点出错: 会话照常起,只是不挂', async () => {
    rpc.mockRejectedValue(new Error('down'));
    await expect(attachImageTool('desktop-1')).resolves.toBeNull();
  });
});
