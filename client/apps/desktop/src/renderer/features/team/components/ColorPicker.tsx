/**
 * 取色器（照 Multica common/color-picker）：饱和度 / 明度方块 + 色相条 + 十六进制输入框，值始终是 `#rrggbb`。
 * 触发器是一个圆形色块；色板由调用方自己摆（标签弹窗里色板在它旁边）。
 * 差别：没有「吸管」和「随机」（吸管依赖 Chromium 的 EyeDropper，Electron 里有但 Multica 只在支持时才显示，这里先不放）。
 */
import { useState, type PointerEvent as ReactPointerEvent } from 'react';

import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Input } from '@/components/ui/input';

interface Hsv {
  h: number;
  s: number;
  v: number;
}

const clamp01 = (n: number) => Math.min(1, Math.max(0, n));
const HUE_GRADIENT = 'linear-gradient(to right, #f00, #ff0 17%, #0f0 33%, #0ff 50%, #00f 67%, #f0f 83%, #f00)';

/** 规整成小写 `#rrggbb`，不是 6 位十六进制就返回 null */
export function normalizeHex(input: string): string | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(input.trim());
  return m ? `#${m[1].toLowerCase()}` : null;
}

export function hexToHsv(hex: string): Hsv | null {
  const n = normalizeHex(hex);
  if (!n) return null;
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(n.slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b);
  const delta = max - Math.min(r, g, b);
  let h = 0;
  if (delta !== 0) {
    if (max === r) h = ((g - b) / delta) % 6;
    else if (max === g) h = (b - r) / delta + 2;
    else h = (r - g) / delta + 4;
    h = (h * 60 + 360) % 360;
  }
  return { h, s: max === 0 ? 0 : delta / max, v: max };
}

export function hsvToHex({ h, s, v }: Hsv): string {
  const channel = (n: number) => {
    const k = (n + h / 60) % 6;
    return Math.round((v - v * s * Math.max(0, Math.min(k, 4 - k, 1))) * 255).toString(16).padStart(2, '0');
  };
  return `#${channel(5)}${channel(3)}${channel(1)}`;
}

function Panel({ value, onChange, labels }: { value: string; onChange: (hex: string) => void; labels: ColorPickerLabels }) {
  const [hsv, setHsv] = useState<Hsv>(() => hexToHsv(value) ?? { h: 217, s: 0.72, v: 0.96 });
  const [hexDraft, setHexDraft] = useState<string | null>(null);
  // 外面改了颜色（点色板、输入十六进制）就跟着走；纯黑 / 灰没有色相，保留原来的色相免得方块跳
  const outside = hexToHsv(value);
  if (outside && hsvToHex(hsv) !== normalizeHex(value)) {
    setHsv({ h: outside.s === 0 || outside.v === 0 ? hsv.h : outside.h, s: outside.v === 0 ? hsv.s : outside.s, v: outside.v });
  }
  const hex = normalizeHex(value) ?? hsvToHex(hsv);
  const commit = (next: Hsv) => {
    setHsv(next);
    setHexDraft(null);
    onChange(hsvToHex(next));
  };
  const area = (e: ReactPointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    commit({ h: hsv.h, s: clamp01((e.clientX - r.left) / r.width), v: 1 - clamp01((e.clientY - r.top) / r.height) });
  };
  const hue = (e: ReactPointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    commit({ ...hsv, h: 360 * clamp01((e.clientX - r.left) / r.width) });
  };
  const grab = (e: ReactPointerEvent<HTMLDivElement>, move: (e: ReactPointerEvent<HTMLDivElement>) => void) => {
    e.currentTarget.setPointerCapture?.(e.pointerId);
    move(e);
  };
  const thumb = 'pointer-events-none absolute size-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow-[0_0_0_1px_rgba(0,0,0,0.2)]';
  return (
    <div className="flex flex-col gap-2.5">
      <div
        role="slider"
        tabIndex={0}
        aria-label={labels.area}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(hsv.v * 100)}
        aria-valuetext={`${Math.round(hsv.s * 100)}%, ${Math.round(hsv.v * 100)}%`}
        className="relative h-36 w-full cursor-crosshair touch-none rounded-md ring-1 ring-inset ring-black/10"
        style={{
          backgroundColor: `hsl(${hsv.h} 100% 50%)`,
          backgroundImage: 'linear-gradient(to top, #000, transparent), linear-gradient(to right, #fff, transparent)',
        }}
        onPointerDown={(e) => grab(e, area)}
        onPointerMove={(e) => e.buttons & 1 && area(e)}
        onKeyDown={(e) => {
          const step = e.shiftKey ? 0.1 : 0.02;
          if (e.key === 'ArrowLeft') commit({ ...hsv, s: clamp01(hsv.s - step) });
          else if (e.key === 'ArrowRight') commit({ ...hsv, s: clamp01(hsv.s + step) });
          else if (e.key === 'ArrowUp') commit({ ...hsv, v: clamp01(hsv.v + step) });
          else if (e.key === 'ArrowDown') commit({ ...hsv, v: clamp01(hsv.v - step) });
          else return;
          e.preventDefault();
        }}
      >
        <span className={thumb} style={{ left: `${hsv.s * 100}%`, top: `${(1 - hsv.v) * 100}%`, backgroundColor: hex }} />
      </div>
      <div
        role="slider"
        tabIndex={0}
        aria-label={labels.hue}
        aria-valuemin={0}
        aria-valuemax={360}
        aria-valuenow={Math.round(hsv.h)}
        className="relative h-3 w-full cursor-pointer touch-none rounded-full ring-1 ring-inset ring-black/10"
        style={{ background: HUE_GRADIENT }}
        onPointerDown={(e) => grab(e, hue)}
        onPointerMove={(e) => e.buttons & 1 && hue(e)}
        onKeyDown={(e) => {
          const step = e.shiftKey ? 15 : 3;
          if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') commit({ ...hsv, h: Math.max(0, hsv.h - step) });
          else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') commit({ ...hsv, h: Math.min(360, hsv.h + step) });
          else return;
          e.preventDefault();
        }}
      >
        <span className={`${thumb} top-1/2`} style={{ left: `${(hsv.h / 360) * 100}%`, backgroundColor: `hsl(${hsv.h} 100% 50%)` }} />
      </div>
      <div className="flex items-center gap-2.5">
        <span className="size-6 shrink-0 rounded-full ring-1 ring-inset ring-black/10" style={{ backgroundColor: hex }} />
        <Input
          className="min-w-0 flex-1"
          mono
          size="sm"
          ariaLabel={labels.hex}
          value={hexDraft ?? hex.toUpperCase()}
          onChange={(v) => {
            setHexDraft(v);
            const n = normalizeHex(v);
            if (n) onChange(n);
          }}
          onBlur={() => setHexDraft(null)}
        />
      </div>
    </div>
  );
}

export interface ColorPickerLabels {
  /** 触发器的名字（也是它的无障碍名） */
  trigger: string;
  area: string;
  hue: string;
  hex: string;
}

export function ColorPicker({ value, onChange, labels }: { value: string; onChange: (hex: string) => void; labels: ColorPickerLabels }) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={labels.trigger}
          className="size-7 rounded-full border border-[var(--border-default)] outline-none ring-offset-2 ring-offset-[var(--surface-elevated)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]"
          style={{ background: HUE_GRADIENT }}
        />
      </PopoverTrigger>
      <PopoverContent align="start" className="z-[10001] w-64 p-3">
        <Panel value={value} onChange={onChange} labels={labels} />
      </PopoverContent>
    </Popover>
  );
}
