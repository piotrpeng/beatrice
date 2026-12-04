// @vitest-environment jsdom
// Modified by the Kwork project.
import React from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WallpaperVideo } from '../WallpaperVideo';
import { HIDDEN_ANIMATION_ATTR } from '@/lib/hiddenAnimationGate';
import { parse } from 'postcss';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import '@/styles/globals.css';

const state = vi.hoisted(() => ({ reduced: false }));
vi.mock('@/hooks/useReducedMotion', () => ({ useReducedMotion: () => state.reduced }));

const CUSTOM_MP4 = `cindy-media://client-wallpaper/${'a'.repeat(64)}.mp4`;

describe('dynamic wallpaper lifecycle', () => {
  it('keeps visibility on the video over an opaque theme backing without an independent veil', () => {
    const css = parse(readFileSync(resolve(__dirname, '../../../styles/globals.css'), 'utf8'));
    const declarations = (selector: string) => {
      const values: Record<string, string> = {};
      css.walkRules(selector, (rule) => {
        rule.walkDecls((decl) => {
          values[decl.prop] = decl.value;
        });
      });
      return values;
    };
    expect(declarations('.app-wallpaper-video').background).toBe('var(--surface)');
    expect(declarations('.app-wallpaper-video').opacity).toBeUndefined();
    expect(declarations('.app-wallpaper-video video').opacity).toBe(
      'calc(100% - var(--app-wallpaper-veil))',
    );
    css.walkRules((rule) => {
      if (/\.app-wallpaper-video[^,{]*::?(before|after)/.test(rule.selector)) {
        rule.walkDecls('content', (decl) => {
          expect(['none', 'normal']).toContain(decl.value);
        });
      }
    });
  });

  beforeEach(() => {
    state.reduced = false;
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    document.documentElement.removeAttribute(HIDDEN_ANIMATION_ATTR);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('does not create a decoder when wallpaper is none or custom image', () => {
    const { rerender } = render(<WallpaperVideo wallpaperId="none" motion="dynamic" />);
    expect(document.querySelector('video')).toBeNull();
    rerender(
      <WallpaperVideo
        wallpaperId="custom"
        motion="dynamic"
        customWallpaperUrl={`cindy-media://client-wallpaper/${'a'.repeat(64)}.webp`}
      />,
    );
    expect(document.querySelector('video')).toBeNull();
  });

  it('plays custom videos silently, freezes in static/reduced motion, and releases the replaced source', () => {
    const src = CUSTOM_MP4;
    const { rerender, unmount } = render(
      <WallpaperVideo wallpaperId="custom" motion="static" customWallpaperUrl={src} />,
    );
    const video = document.querySelector('video')!;
    expect(video.getAttribute('src')).toBe(src);
    expect(video.play).not.toHaveBeenCalled();
    fireEvent.loadedData(video);
    expect(video.parentElement!.style.opacity).toBe('1');
    rerender(<WallpaperVideo wallpaperId="custom" motion="dynamic" customWallpaperUrl={src} />);
    expect(document.querySelectorAll('video')).toHaveLength(1);
    expect(video.play).toHaveBeenCalledOnce();
    expect(video.muted && video.loop).toBe(true);
    state.reduced = true;
    rerender(<WallpaperVideo wallpaperId="custom" motion="dynamic" customWallpaperUrl={src} />);
    expect(document.querySelector('video')).toBe(video);
    expect(video.pause).toHaveBeenCalled();
    const next = src.replace('a'.repeat(64), 'b'.repeat(64));
    rerender(<WallpaperVideo wallpaperId="custom" motion="dynamic" customWallpaperUrl={next} />);
    expect(video.getAttribute('src')).toBeNull();
    expect(document.querySelector('video')!.getAttribute('src')).toBe(next);
    unmount();
    expect(document.documentElement.dataset.wallpaperMotion).toBeUndefined();
  });

  it('reports an unplayable custom video and releases its decoder', () => {
    const onFailure = vi.fn();
    render(
      <WallpaperVideo
        wallpaperId="custom"
        motion="dynamic"
        customWallpaperUrl={CUSTOM_MP4}
        onFailure={onFailure}
      />,
    );
    const video = document.querySelector('video')!;
    fireEvent.error(video);
    expect(onFailure).toHaveBeenCalledOnce();
    expect(document.querySelector('video')).toBeNull();
    expect(video.getAttribute('src')).toBeNull();
  });

  it('pauses custom video with the shared hidden gate and resumes when visible', async () => {
    render(
      <WallpaperVideo wallpaperId="custom" motion="dynamic" customWallpaperUrl={CUSTOM_MP4} />,
    );
    const video = document.querySelector('video')!;
    fireEvent.playing(video);
    expect(document.documentElement.dataset.wallpaperMotion).toBe('dynamic');
    await act(async () => document.documentElement.setAttribute(HIDDEN_ANIMATION_ATTR, 'true'));
    expect(video.pause).toHaveBeenCalled();
    await act(async () => document.documentElement.removeAttribute(HIDDEN_ANIMATION_ATTR));
    expect(video.play).toHaveBeenCalledTimes(2);
  });

  it('retains a decoded paused custom frame when buffering stalls with current data', () => {
    vi.useFakeTimers();
    render(
      <WallpaperVideo
        wallpaperId="custom"
        motion="static"
        customWallpaperUrl={CUSTOM_MP4}
      />,
    );
    const video = document.querySelector('video')!;
    Object.defineProperty(video, 'readyState', { configurable: true, value: 4 });
    fireEvent.loadedData(video);
    fireEvent.stalled(video);
    act(() => vi.advanceTimersByTime(15_000));
    expect(video.parentElement!.style.opacity).toBe('1');
    expect(video.load).not.toHaveBeenCalled();
    expect(video.play).not.toHaveBeenCalled();
  });
});
