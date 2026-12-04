/**
 * Tests for toAppServerInput's awbBacked image-resizer skip.
 *
 * AWB-backed 会话(含 ssh:// 项目)的图片路径在这里已经是 stageAwbLocalAttachments
 * 上传后的 Server 绝对路径, 不是桌面本机路径 —— resizer 对着它 fs.stat 在桌面上
 * 必然落空(白跑一次 IO), 更坏的是桌面若恰好存在同名路径, 会把桌面本地的缩略图
 * 缓存路径塞进 payload, Server 读不到, 模型静默看不见图。见 ../index.ts
 * toAppServerInput 的 awbBacked 分支与 toTurnInput 内的 5 处调用点。
 */

import { describe, expect, it, vi } from 'vitest';

const processMock = vi.fn(async (p: string) => `/desktop/resize-cache/${p.split('/').pop()}`);

vi.mock('../../shared/image-resizer.js', () => ({
  getDefaultImageResizer: () => ({ process: processMock }),
}));

// vi.mock 调用被 vitest 提升到文件顶部, 早于下面这个静态 import 执行 —— index.ts
// 内部 import 的 image-resizer.js 拿到的就是上面这个 mock。
import { toAppServerInput } from '../index.js';

const imagePath = '/data/operators/op1/workspace/w1/uploads/photo.png';
const imageContent = [{ type: 'image' as const, path: imagePath }];

describe('toAppServerInput — awbBacked skips the local image resizer', () => {
  it('awb://default workingDir: does not call the resizer, path passes through unchanged', async () => {
    processMock.mockClear();
    const inputs = await toAppServerInput(imageContent, 'awb://default', true);
    expect(processMock).not.toHaveBeenCalled();
    expect(inputs).toEqual([{ type: 'localImage', path: imagePath }]);
  });

  it('ssh://web-1/srv/app workingDir: does not call the resizer, path passes through unchanged', async () => {
    processMock.mockClear();
    const inputs = await toAppServerInput(imageContent, 'ssh://web-1/srv/app', true);
    expect(processMock).not.toHaveBeenCalled();
    expect(inputs).toEqual([{ type: 'localImage', path: imagePath }]);
  });

  it('sanity: a local (non-awbBacked) session still resizes', async () => {
    processMock.mockClear();
    const inputs = await toAppServerInput(imageContent, '/Users/dev/project', false);
    expect(processMock).toHaveBeenCalledTimes(1);
    expect(inputs).toEqual([{ type: 'localImage', path: `/desktop/resize-cache/photo.png` }]);
  });
});
