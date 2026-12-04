// @vitest-environment jsdom
import React from 'react';
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrandOrbit } from '../BrandOrbit';

vi.mock('@/components/markdown/useIsDarkMode', () => ({ useIsDarkMode: () => false }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function createMock2dContext(calls: Array<{ type: string; alpha: number }>) {
  let currentAlpha = 1;
  return {
    save: vi.fn(),
    restore: vi.fn(),
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn((_x: number, _y: number) => {
      calls.push({ type: 'vectorK', alpha: currentAlpha });
    }),
    lineTo: vi.fn(),
    closePath: vi.fn(),
    fill: vi.fn(),
    arc: vi.fn(() => {
      calls.push({ type: 'arc', alpha: currentAlpha });
    }),
    set globalAlpha(v: number) {
      currentAlpha = v;
    },
    get globalAlpha() {
      return currentAlpha;
    },
    fillStyle: '',
  } as unknown as CanvasRenderingContext2D;
}

describe('BrandOrbit', () => {
  it('rotates and cycles between sphere and K every ~4s even when macOS prefers-reduced-motion is enabled', () => {
    vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    const calls: Array<{ type: string; alpha: number }> = [];
    const ctx = createMock2dContext(calls);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as never);

    let rafCb: FrameRequestCallback | null = null;
    let rafHandle = 0;
    let nowMs = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => nowMs);
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafCb = cb;
      rafHandle += 1;
      return rafHandle;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {
      rafCb = null;
    });

    const stepMs = (totalMs: number) => {
      const steps = Math.ceil(totalMs / 40);
      for (let i = 0; i < steps; i++) {
        if (!rafCb) break;
        const cb = rafCb;
        rafCb = null;
        nowMs += 40;
        cb(nowMs);
      }
    };

    const { rerender } = render(<BrandOrbit active size={20} />);
    expect(rafCb).not.toBeNull();

    // 1) Starts spinning as a 3D particle sphere (no vectorK polygon drawn at morph=1)
    calls.length = 0;
    stepMs(400);
    expect(calls.some((c) => c.type === 'vectorK')).toBe(false);
    expect(calls.filter((c) => c.type === 'arc').length).toBeGreaterThan(20);

    // 2) After ~2.5s total (~2.1s sphere hold + ~0.72s convergence), morphs into frontal vector K
    calls.length = 0;
    stepMs(2600);
    expect(calls.some((c) => c.type === 'vectorK')).toBe(true);
    expect(rafCb).not.toBeNull();

    // 3) Continues the loop and expands back into rotating 3D sphere (~1.4s later)
    stepMs(1400);
    calls.length = 0;
    stepMs(100);
    expect(calls.some((c) => c.type === 'vectorK')).toBe(false);
    expect(calls.filter((c) => c.type === 'arc').length).toBeGreaterThan(20);
    expect(rafCb).not.toBeNull();

    // 4) When thinking finishes (active=false), converges to frontal K and stops RAF
    rerender(<BrandOrbit active={false} size={20} />);
    stepMs(1000);
    expect(rafCb).toBeNull();
  });
});
