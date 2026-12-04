// Modified by the Kwork project.
import { describe, expect, it } from 'vitest';

import { buildRemoteMediaUrl } from '../../../../shared/remoteMediaUrl';
import { isManagedMarkdownVideoUrl, isVideoMediaUrl, markdownMediaFilename } from '../markdownMedia';

describe('managed Markdown media', () => {
  it.each([
    'cindy-media://blobs/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.mp4',
    'xdt-video://local/generated.webm',
    'cindy-remote-media://device/generated.mov?range=0-1',
  ])('recognizes %s as a video target', (url) => {
    expect(isManagedMarkdownVideoUrl(url)).toBe(true);
  });

  it.each([
    'cindy-media://blobs/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png',
    'https://example.com/generated.mp4',
    'cindy-media://blobs/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    undefined,
  ])('does not upgrade %s to a video target', (url) => {
    expect(isManagedMarkdownVideoUrl(url)).toBe(false);
  });

  it('decodes already encoded remote media URLs instead of looking for a visible extension', () => {
    const device = { kind: 'device', deviceId: 'dev-1' } as const;
    const encodedVideo = buildRemoteMediaUrl(device, 'xdt-video://local/generated.webm');
    const encodedImage = buildRemoteMediaUrl(device, 'cindy-media://blobs/aaaa.png');
    expect(isManagedMarkdownVideoUrl(encodedVideo)).toBe(true);
    expect(isManagedMarkdownVideoUrl(encodedImage)).toBe(false);
    expect(markdownMediaFilename(encodedVideo)).toBe('generated.webm');
  });

  it('prefers the Markdown alt text and falls back to the managed filename', () => {
    const url = 'cindy-media://blobs/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.mp4';
    expect(markdownMediaFilename(url, 'Seedance 雪景版 KV 动态预览')).toBe(
      'Seedance 雪景版 KV 动态预览',
    );
    expect(markdownMediaFilename(url)).toBe(
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.mp4',
    );
  });

  it('treats a workspace video referenced by path as a video target', () => {
    const file = 'xdt-file://local/?path=%2Fdata%2Fws%2Fvideo%2F%E7%94%9F%E4%BA%A7.mp4';
    expect(isManagedMarkdownVideoUrl(file)).toBe(true);
    expect(isManagedMarkdownVideoUrl(`${file}&v=123`)).toBe(true);
    expect(isManagedMarkdownVideoUrl('xdt-file://local/?path=%2Fdata%2Fws%2Fa.png')).toBe(false);
    expect(markdownMediaFilename(file)).toBe('生产.mp4');
  });

  it('tells the lightbox host which URLs are videos', () => {
    const awb = { kind: 'awb', workdir: 'awb://default' } as const;
    const video = 'xdt-file://local/?path=awb%3A%2F%2Fdefault%2Fv%2Fa.mp4';
    expect(isVideoMediaUrl(buildRemoteMediaUrl(awb, video))).toBe(true);
    expect(isVideoMediaUrl(video)).toBe(true);
    expect(isVideoMediaUrl('xdt-file://local/?path=%2Ftmp%2Fa.png')).toBe(false);
  });
});
