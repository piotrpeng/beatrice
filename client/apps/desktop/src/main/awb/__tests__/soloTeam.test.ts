import { beforeEach, describe, expect, it, vi } from 'vitest';

const teamRequest = vi.hoisted(() => vi.fn());
const rpc = vi.hoisted(() => vi.fn());

vi.mock('../../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../team/teamHttp.js', () => ({
  TeamHttpError: class extends Error {
    code = 'X';
  },
  teamRequest,
}));
vi.mock('../controlPlane.js', () => ({ createAwbNodeClient: () => ({ rpc }) }));

import { attachSoloTeamTools, kworkTeamMcpArgs, revokeSoloTeamTools } from '../soloTeam';

beforeEach(() => {
  teamRequest.mockReset();
  rpc.mockReset().mockResolvedValue({});
});

describe('soloTeam', () => {
  it('MCP 条目带 --session', () => {
    expect(kworkTeamMcpArgs('s1')).toEqual(['/opt/awb/libexec/awb-team-mcp.py', '--session', 's1']);
  });

  it('签到令牌: 写进节点并返回 true', async () => {
    teamRequest.mockResolvedValue({ token: 'tst_x' });
    expect(await attachSoloTeamTools('s1')).toBe(true);
    expect(teamRequest).toHaveBeenCalledWith('POST', '/team/v1/me/solo-token', { session_id: 's1' });
    expect(rpc).toHaveBeenCalledWith('team_solo_attach', { session_id: 's1', token: 'tst_x' });
  });

  it('开关关了(token=null): 清掉节点文件, 返回 false', async () => {
    teamRequest.mockResolvedValue({ token: null });
    expect(await attachSoloTeamTools('s1')).toBe(false);
    expect(rpc).toHaveBeenCalledWith('team_solo_detach', { session_id: 's1' });
  });

  it('控制面出错: 不抛, 返回 false', async () => {
    teamRequest.mockRejectedValue(new Error('down'));
    expect(await attachSoloTeamTools('s1')).toBe(false);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('同一会话先后调用串行: 吊销在签发之后才发', async () => {
    const order: string[] = [];
    teamRequest.mockImplementation(async (method: string) => {
      order.push(method);
      return { token: 'tst_x' };
    });
    await Promise.all([attachSoloTeamTools('s2'), revokeSoloTeamTools('s2')]);
    expect(order).toEqual(['POST', 'DELETE']);
    expect(rpc.mock.calls.map((c) => c[0])).toEqual(['team_solo_attach', 'team_solo_detach']);
  });

  it('吊销: 控制面失败仍删节点文件', async () => {
    teamRequest.mockRejectedValue(new Error('down'));
    await revokeSoloTeamTools('s3');
    expect(rpc).toHaveBeenCalledWith('team_solo_detach', { session_id: 's3' });
  });
});
