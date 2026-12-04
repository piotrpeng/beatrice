/**
 * 文档工坊的「工作目录在哪台机器上」判定。
 *
 * 这条判定错了不会报错,只会**静默写错地方**:SSH 项目的 root 是
 * `ssh://host/dir`,若不认它就会掉进本机分支,把这串当本机路径解析,在桌面磁盘
 * 上建出一个假目录写进去,然后报告成功。用户去 Server 工作区找文件,找不到。
 */

import { describe, expect, it } from 'vitest';

import { isAwbRoot, prepareOutputPath } from '../cindy-docs/_paths.js';

describe('docs 工作目录归属判定', () => {
  it('awb:// 与 ssh:// 都算 Server 侧工作区', () => {
    expect(isAwbRoot('awb://default')).toBe(true);
    expect(isAwbRoot('awb://default/sub/dir')).toBe(true);
    // SSH 项目的 Claude 跑在 Server 为它建的 scratch 工作区里, 不在那台远程机器上。
    expect(isAwbRoot('ssh://web-1/srv/app')).toBe(true);
  });

  it('本机绝对路径不算', () => {
    expect(isAwbRoot('/repo')).toBe(false);
    expect(isAwbRoot('C:\\repo')).toBe(false);
    expect(isAwbRoot('')).toBe(false);
  });

  it('Server 侧工作区只接受相对路径, 且原样返回(不做本机解析)', async () => {
    for (const root of ['awb://default', 'ssh://web-1/srv/app']) {
      await expect(prepareOutputPath(root, 'documents/report.pdf', false)).resolves.toEqual({
        abs: 'documents/report.pdf',
        authorizedOutsideWorkdir: false,
      });
      // 绝对路径与 `..` 穿越都要挡下 —— 真边界在 Server RPC, 这里是第一道。
      await expect(prepareOutputPath(root, '/etc/passwd', false)).rejects.toThrow();
      await expect(prepareOutputPath(root, '../outside.pdf', false)).rejects.toThrow();
    }
  });
});
