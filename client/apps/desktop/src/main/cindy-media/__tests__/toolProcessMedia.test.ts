// Unit: native bytes become managed refs, never raw base64 in message history.
// Existing generated-media tests do not cover native tool blocks or owner invalidation.
// Modified by the Kwork project.
import { describe, expect, it, vi } from 'vitest';
import { generatedImageMedia, materializeToolProcessMedia } from '../toolProcessMedia';
import { ingestMedia } from '../ingest';
import type { LedgerDb } from '../ledger';
import fs from 'node:fs/promises';
vi.mock('node:fs/promises', () => ({ default: { readFile: vi.fn() } }));
vi.mock('../../file-browser/awb-media', () => ({ serveAwbRemoteMedia: vi.fn() }));
import { serveAwbRemoteMedia } from '../../file-browser/awb-media';
vi.mock('../ingest', () => ({
  ingestMedia: vi.fn(async () => ({ url: 'cindy-media://blobs/' + 'a'.repeat(64) + '.png' })),
}));
const db = {} as LedgerDb;
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL1kAAAAASUVORK5CYII=',
  'base64',
);
describe('native tool media materialization', () => {
  it('ingests verified bytes and collapses repeated refs', async () => {
    const image = { kind: 'image' as const, data: png.toString('base64'), mimeType: 'image/png' };
    expect(await materializeToolProcessMedia([image, image], db, () => {})).toEqual([
      { kind: 'image', url: 'cindy-media://blobs/' + 'a'.repeat(64) + '.png' },
    ]);
    expect(ingestMedia).toHaveBeenCalledWith(
      expect.objectContaining({ buffer: png, mimeType: 'image/png', refs: [] }),
      db,
    );
  });
  it('rejects false media types without importing them', async () => {
    vi.mocked(ingestMedia).mockClear();
    expect(
      await materializeToolProcessMedia(
        [{ kind: 'video', data: png.toString('base64'), mimeType: 'video/mp4' }],
        db,
        () => {},
      ),
    ).toEqual([]);
    expect(ingestMedia).not.toHaveBeenCalled();
  });
  it('keeps playable video references in the tool step', async () => {
    const video = { kind: 'video' as const, url: 'https://example.com/clip.mp4' };
    expect(await materializeToolProcessMedia([video], db, () => {})).toEqual([video]);
  });
  it('stops before writing when the owner changed', async () => {
    vi.mocked(ingestMedia).mockClear();
    await expect(
      materializeToolProcessMedia([{ kind: 'image', data: png.toString('base64') }], db, () => {
        throw new Error('owner changed');
      }),
    ).rejects.toThrow('owner changed');
    expect(ingestMedia).not.toHaveBeenCalled();
  });
  it('keeps other media after a missing file', async () => {
    vi.mocked(fs.readFile).mockRejectedValueOnce(new Error('missing'));
    const video = { kind: 'video' as const, url: 'https://example.com/video.mp4' };
    expect(
      await materializeToolProcessMedia([{ kind: 'image', path: '/missing' }, video], db, () => {}),
    ).toEqual([video]);
  });
  // AWB = 上游的本地会话:remoteHostId 恒为 'awb',不能被当成 SSH 主机;ssh:// 项目的
  // agent 同样跑在 Server 的 scratch 工作区,路径也在 Server 上。
  it.each([
    ['awb://', { workdir: 'awb://default', remoteHostId: 'awb' }, 'awb://default'],
    ['ssh://', { workdir: 'ssh://lab/home/me/proj', remoteHostId: 'lab' }, 'awb://'],
  ])('reads %s session paths from the Server through awb-media, never local disk', async (_label, origin, workdirPrefix) => {
    vi.mocked(fs.readFile).mockClear();
    vi.mocked(serveAwbRemoteMedia).mockResolvedValueOnce(new Response(png, { status: 200 }));
    const refs = await materializeToolProcessMedia(
      [{ kind: 'image', path: '/data/operators/me/workspaces/default/shot.png' }],
      db,
      () => {},
      origin,
    );
    expect(refs).toHaveLength(1);
    const [awbOrigin, url] = vi.mocked(serveAwbRemoteMedia).mock.calls.at(-1)!;
    expect(awbOrigin.workdir.startsWith(workdirPrefix)).toBe(true);
    expect(url).toContain(encodeURIComponent('/data/operators/me/workspaces/default/shot.png'));
    expect(fs.readFile).not.toHaveBeenCalled();
  });
});

// Unit: only kwork_image results become delivered images; the CLI appends a text line after the JSON.
describe('generatedImageMedia', () => {
  const TOOL = 'mcp__kwork_image__image_generate';
  const line = JSON.stringify({ ok: true, paths: ['/w/generated-images/a.png'] });

  it('reads absolute paths from the first line and marks them delivered', () => {
    expect(generatedImageMedia(TOOL, `${line}\n[Image: source: /x/blob.png]`)).toEqual([
      { kind: 'image', path: '/w/generated-images/a.png', delivered: true },
    ]);
  });

  it('ignores other tools, errors and relative paths', () => {
    expect(generatedImageMedia('mcp__other__image_generate', line)).toEqual([]);
    expect(generatedImageMedia(undefined, line)).toEqual([]);
    expect(generatedImageMedia(TOOL, '<tool_use_error>{"ok":false}</tool_use_error>')).toEqual([]);
    expect(generatedImageMedia(TOOL, JSON.stringify({ paths: ['generated-images/a.png', 1] }))).toEqual([]);
  });
});

it('keeps the delivered mark on stored media', async () => {
  vi.mocked(serveAwbRemoteMedia).mockResolvedValue(new Response(png));
  const media = await materializeToolProcessMedia(
    [{ kind: 'image', path: '/w/generated-images/a.png', delivered: true }],
    db,
    () => undefined,
    { workdir: 'ssh://web-1/srv/app', remoteHostId: 'web-1' },
  );
  expect(media).toEqual([expect.objectContaining({ kind: 'image', delivered: true })]);
});
