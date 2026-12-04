/**
 * BrandOrbit — Kwork 动态品牌 K / 3D 思考粒子球指示器
 * - 待机态（active=false）：绘制锐利高清矢量 K，静止后完全停止 RAF（0 CPU 开销）。
 * - 思考/解析态（active=true）：以约 4.2 秒一轮持续循环「矢量 K 粒子化展开 → 3D 粒子球透视旋转 → 顺向收拢回正面 K → 短暂停留再展开」；
 *   结束时顺向收拢归位回正面矢量 K。不因系统“减少动态效果”冻结，保证思考动效在 macOS 上始终流畅旋转。
 */
import { useEffect, useRef } from 'react';
import { useIsDarkMode } from '@/components/markdown/useIsDarkMode';
import { HIDDEN_ANIMATION_ATTR } from '@/lib/hiddenAnimationGate';
import { cn } from '@/lib/utils';

export interface BrandOrbitProps {
  /** 是否处于思考/解析/工作态 */
  active?: boolean;
  /** 图标边长（CSS px，默认 15） */
  size?: number;
  /** 所在容器底色明暗；未传时自动跟随当前主题 */
  surface?: 'light' | 'dark';
  /** 无障碍状态说明；未传时作为装饰性图标隐藏 */
  label?: string;
  className?: string;
}

const K_GRID_15 = [
  '#####...#######',
  '#####..##...##.',
  '#####.##...##..',
  '#######...##...',
  '######...##....',
  '#####...##.....',
  '####...##......',
  '###...##.......',
  '##.....##......',
  '#...##..##.....',
  '....###..##....',
  '....###...##...',
  '......##...##..',
  '.......##...##.',
  '........#######',
] as const;

export const K_VECTOR_POLY: ReadonlyArray<readonly [number, number]> = [
  [0, 0],
  [31.2, 0],
  [31.2, 32.3],
  [60.1, 0],
  [100, 0],
  [55.3, 50.0],
  [100, 100],
  [62.0, 100],
  [39.6, 75.0],
  [43.6, 70.5],
  [65.2, 94.6],
  [87.6, 94.6],
  [47.6, 50.0],
  [87.6, 5.4],
  [62.6, 5.4],
  [0, 75.4],
];

export const K_VECTOR_DOT = { cx: 42.5, cy: 73.2, r: 9.2 } as const;

const K_HALF = 0.78;
const SPHERE_R = 0.82;
const SMALL_SPHERE_N = 36;
const T_OPEN = 0.68;
const T_SPHERE_HOLD = 2.1;
const T_CLOSE = 0.72;
const T_K_HOLD = 0.55;
const OMEGA = 2.55;

interface Vec3 {
  sx: number;
  sy: number;
  sz: number;
}

interface ParticleDef {
  kx: number;
  ky: number;
  full: Vec3;
  small: Vec3;
  primarySmall: boolean;
  stagger: number;
}

interface DrawDot {
  screenX: number;
  screenY: number;
  z3: number;
  drawSize: number;
  alpha: number;
  depthNorm: number;
  morphS: number;
}

function makeFibonacciSphere(n: number, radius: number): Vec3[] {
  const pts: Vec3[] = [];
  const golden = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < n; i++) {
    const y = 1 - (2 * (i + 0.5)) / n;
    const rad = Math.sqrt(Math.max(0, 1 - y * y));
    const theta = i * golden;
    pts.push({
      sx: Math.cos(theta) * rad * radius,
      sy: y * radius,
      sz: Math.sin(theta) * rad * radius,
    });
  }
  return pts;
}

const PARTICLES: readonly ParticleDef[] = (() => {
  const rawK: Array<{ kx: number; ky: number }> = [];
  for (let r = 0; r < 15; r++) {
    for (let c = 0; c < 15; c++) {
      if (K_GRID_15[r][c] === '#') {
        rawK.push({
          kx: ((c + 0.5) / 15 - 0.5) * 2 * K_HALF,
          ky: ((r + 0.5) / 15 - 0.5) * 2 * K_HALF,
        });
      }
    }
  }
  const count = rawK.length;
  const sphereFull = makeFibonacciSphere(count, SPHERE_R);
  const usedFull = new Array<boolean>(count).fill(false);

  const order = rawK
    .map((p, idx) => ({ idx, dist: p.kx * p.kx + p.ky * p.ky }))
    .sort((a, b) => b.dist - a.dist)
    .map((o) => o.idx);

  const fullMatch = new Array<Vec3>(count);
  for (const idx of order) {
    const p = rawK[idx];
    let best = 0;
    let bestScore = Infinity;
    for (let j = 0; j < count; j++) {
      if (usedFull[j]) continue;
      const s = sphereFull[j];
      const dx = p.kx - s.sx;
      const dy = p.ky - s.sy;
      const score = dx * dx + dy * dy;
      if (score < bestScore) {
        bestScore = score;
        best = j;
      }
    }
    usedFull[best] = true;
    fullMatch[idx] = sphereFull[best];
  }

  const sphereSmall = makeFibonacciSphere(SMALL_SPHERE_N, SPHERE_R);
  const primaryUsedK = new Array<boolean>(count).fill(false);
  const smallMatch = new Array<Vec3>(count);
  const isPrimarySmall = new Array<boolean>(count).fill(false);

  for (let j = 0; j < SMALL_SPHERE_N; j++) {
    const s = sphereSmall[j];
    let bestIdx = 0;
    let bestD = Infinity;
    for (let i = 0; i < count; i++) {
      if (primaryUsedK[i]) continue;
      const dx = rawK[i].kx - s.sx;
      const dy = rawK[i].ky - s.sy;
      const d = dx * dx + dy * dy;
      if (d < bestD) {
        bestD = d;
        bestIdx = i;
      }
    }
    primaryUsedK[bestIdx] = true;
    isPrimarySmall[bestIdx] = true;
    smallMatch[bestIdx] = s;
  }

  for (let i = 0; i < count; i++) {
    if (isPrimarySmall[i]) continue;
    let bestJ = 0;
    let bestD = Infinity;
    for (let j = 0; j < SMALL_SPHERE_N; j++) {
      const s = sphereSmall[j];
      const dx = rawK[i].kx - s.sx;
      const dy = rawK[i].ky - s.sy;
      const d = dx * dx + dy * dy;
      if (d < bestD) {
        bestD = d;
        bestJ = j;
      }
    }
    smallMatch[i] = sphereSmall[bestJ];
  }

  return rawK.map((p, i) => {
    const normX = (p.kx / K_HALF + 1) * 0.5;
    const radial = Math.min(1, Math.hypot(p.kx, p.ky) / (K_HALF * 1.25));
    return {
      kx: p.kx,
      ky: p.ky,
      full: fullMatch[i],
      small: smallMatch[i],
      primarySmall: isPrimarySmall[i],
      stagger: (normX * 0.55 + radial * 0.45) * 0.2,
    };
  });
})();

const BRAND_RGB: readonly [number, number, number] = [40, 120, 255];
const LIGHT_FRONT_RGB: readonly [number, number, number] = [18, 96, 238];
const LIGHT_BACK_RGB: readonly [number, number, number] = [84, 148, 255];
const DARK_HIGHLIGHT_RGB: readonly [number, number, number] = [135, 195, 255];

function smoothstep(a: number, b: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

function drawVectorK(
  ctx: CanvasRenderingContext2D,
  cxPos: number,
  cyPos: number,
  halfSpan: number,
  alpha: number,
): void {
  if (alpha <= 0.005) return;
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.fillStyle = `rgb(${BRAND_RGB[0]}, ${BRAND_RGB[1]}, ${BRAND_RGB[2]})`;
  const x0 = cxPos - halfSpan;
  const y0 = cyPos - halfSpan;
  const span = halfSpan * 2;

  ctx.beginPath();
  for (let i = 0; i < K_VECTOR_POLY.length; i++) {
    const px = x0 + (K_VECTOR_POLY[i][0] / 100) * span;
    const py = y0 + (K_VECTOR_POLY[i][1] / 100) * span;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
  ctx.fill();

  ctx.beginPath();
  ctx.arc(
    x0 + (K_VECTOR_DOT.cx / 100) * span,
    y0 + (K_VECTOR_DOT.cy / 100) * span,
    (K_VECTOR_DOT.r / 100) * span,
    0,
    Math.PI * 2,
  );
  ctx.fill();
  ctx.restore();
}

function isWindowHidden(): boolean {
  return (
    typeof document !== 'undefined' &&
    document.documentElement.getAttribute(HIDDEN_ANIMATION_ATTR) === 'true'
  );
}

type AnimPhase = 'idle' | 'to_sphere' | 'sphere' | 'cycle_to_k' | 'cycle_k_hold' | 'to_idle';

export function BrandOrbit(props: BrandOrbitProps) {
  const isDark = useIsDarkMode();
  const active = Boolean(props.active);
  const size = props.size ?? 16;
  const surface = props.surface ?? (isDark ? 'dark' : 'light');

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const propsRef = useRef({ active, size, surface });
  propsRef.current = { active, size, surface };

  const animRef = useRef<{
    phase: AnimPhase;
    morph: number;
    rotY: number;
    precess: number;
    openProgress: number;
    sphereElapsed: number;
    kHoldElapsed: number;
    closeProgress: number;
    closeStartMorph: number;
    closeStartRotY: number;
    closeTargetRotY: number;
    rafId: number;
    lastTime: number;
    dpr: number;
    appliedSize: number;
    buffer: DrawDot[];
    drawNow: () => void;
    ensureLoop: () => void;
    stopLoop: () => void;
  } | null>(null);

  if (animRef.current === null) {
    animRef.current = {
      phase: 'idle',
      morph: 0,
      rotY: 0,
      precess: 0,
      openProgress: 0,
      sphereElapsed: 0,
      kHoldElapsed: 0,
      closeProgress: 0,
      closeStartMorph: 0,
      closeStartRotY: 0,
      closeTargetRotY: 0,
      rafId: 0,
      lastTime: 0,
      dpr: 0,
      appliedSize: 0,
      buffer: [],
      drawNow: () => undefined,
      ensureLoop: () => undefined,
      stopLoop: () => undefined,
    };
  }

  useEffect(() => {
    const canvas = canvasRef.current;
    const st = animRef.current;
    if (!canvas || !st) return;
    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = canvas.getContext('2d');
    } catch {
      ctx = null;
    }
    if (!ctx) return;

    const renderFrame = (): void => {
      const { size: cssSize, surface: surf } = propsRef.current;
      const dpr = Math.min((typeof window !== 'undefined' ? window.devicePixelRatio : 1) || 1, 3);
      if (st.dpr !== dpr || st.appliedSize !== cssSize) {
        st.dpr = dpr;
        st.appliedSize = cssSize;
        canvas.width = Math.round(cssSize * dpr);
        canvas.height = Math.round(cssSize * dpr);
      }

      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, cssSize, cssSize);

      const cxPos = cssSize * 0.5;
      const cyPos = cssSize * 0.5;
      const halfUnit = cssSize * 0.5;
      const isSmall = cssSize < 34;
      const morph = st.morph;

      let particleMasterAlpha = 1;
      if (morph < 0.26) {
        const vecAlpha = 1 - smoothstep(0.03, 0.24, morph);
        drawVectorK(ctx, cxPos, cyPos, halfUnit * K_HALF, vecAlpha);
        particleMasterAlpha = smoothstep(0.01, 0.2, morph);
      }

      if (particleMasterAlpha <= 0.005) {
        ctx.restore();
        return;
      }

      const tiltFactor = smoothstep(0.1, 0.85, morph);
      const tiltX = (0.3 + 0.16 * Math.sin(st.precess)) * tiltFactor;
      const tiltZ = 0.15 * Math.cos(st.precess * 0.8) * tiltFactor;

      const cosY = Math.cos(st.rotY);
      const sinY = Math.sin(st.rotY);
      const cosX = Math.cos(tiltX);
      const sinX = Math.sin(tiltX);
      const cosZ = Math.cos(tiltZ);
      const sinZ = Math.sin(tiltZ);

      const kCellSize = (cssSize * K_HALF * 2) / 15;
      const sphereDotBase = isSmall ? Math.max(1.22, cssSize * 0.084) : Math.max(2.0, cssSize * 0.042);

      const buf = st.buffer;
      buf.length = 0;

      for (let i = 0; i < PARTICLES.length; i++) {
        const pt = PARTICLES[i];
        const localP = Math.max(0, Math.min(1, morph * 1.2 - pt.stagger));
        const s = localP * localP * (3 - 2 * localP);

        let mergeFade = 1;
        if (isSmall && !pt.primarySmall) {
          mergeFade = 1 - smoothstep(0.32, 0.82, s);
          if (mergeFade <= 0.01) continue;
        }

        const target = isSmall ? pt.small : pt.full;
        const lx = pt.kx + (target.sx - pt.kx) * s;
        const ly = pt.ky + (target.sy - pt.ky) * s;
        const lz = target.sz * s;

        const x1 = lx * cosY + lz * sinY;
        const y1 = ly;
        const z1 = -lx * sinY + lz * cosY;

        const x2 = x1;
        const y2 = y1 * cosX - z1 * sinX;
        const z2 = y1 * sinX + z1 * cosX;

        const x3 = x2 * cosZ - y2 * sinZ;
        const y3 = x2 * sinZ + y2 * cosZ;
        const z3 = z2;

        const fov = 2.8;
        const persp = fov / (fov - z3 * 0.65);
        const screenX = cxPos + x3 * halfUnit * persp;
        const screenY = cyPos + y3 * halfUnit * persp;

        const depthNorm = Math.max(0, Math.min(1, (z3 / SPHERE_R + 1) * 0.5));
        const flatSize = kCellSize * 0.96;
        const sphereSize = sphereDotBase * (0.68 + 0.5 * depthNorm);
        const drawSize = flatSize + (sphereSize - flatSize) * s;

        const minSphereAlpha = surf === 'light' ? 0.24 : 0.18;
        const sphereAlpha = minSphereAlpha + (1 - minSphereAlpha) * Math.pow(depthNorm, 1.3);
        const alpha = (1 + (sphereAlpha - 1) * s) * mergeFade * particleMasterAlpha;

        buf.push({
          screenX,
          screenY,
          z3,
          drawSize,
          alpha,
          depthNorm,
          morphS: s,
        });
      }

      buf.sort((a, b) => a.z3 - b.z3);

      for (let i = 0; i < buf.length; i++) {
        const d = buf[i];
        let r = BRAND_RGB[0];
        let g = BRAND_RGB[1];
        let b = BRAND_RGB[2];

        if (surf === 'light') {
          if (d.depthNorm >= 0.5) {
            const frontMix = d.morphS * ((d.depthNorm - 0.5) * 2) * 0.85;
            r = Math.round(BRAND_RGB[0] + (LIGHT_FRONT_RGB[0] - BRAND_RGB[0]) * frontMix);
            g = Math.round(BRAND_RGB[1] + (LIGHT_FRONT_RGB[1] - BRAND_RGB[1]) * frontMix);
            b = Math.round(BRAND_RGB[2] + (LIGHT_FRONT_RGB[2] - BRAND_RGB[2]) * frontMix);
          } else {
            const backMix = d.morphS * ((0.5 - d.depthNorm) * 2) * 0.65;
            r = Math.round(BRAND_RGB[0] + (LIGHT_BACK_RGB[0] - BRAND_RGB[0]) * backMix);
            g = Math.round(BRAND_RGB[1] + (LIGHT_BACK_RGB[1] - BRAND_RGB[1]) * backMix);
            b = Math.round(BRAND_RGB[2] + (LIGHT_BACK_RGB[2] - BRAND_RGB[2]) * backMix);
          }
        } else {
          const hiMix = d.morphS * Math.max(0, (d.depthNorm - 0.65) / 0.35) * 0.65;
          r = Math.round(BRAND_RGB[0] + (DARK_HIGHLIGHT_RGB[0] - BRAND_RGB[0]) * hiMix);
          g = Math.round(BRAND_RGB[1] + (DARK_HIGHLIGHT_RGB[1] - BRAND_RGB[1]) * hiMix);
          b = Math.round(BRAND_RGB[2] + (DARK_HIGHLIGHT_RGB[2] - BRAND_RGB[2]) * hiMix);
        }

        ctx.fillStyle = `rgba(${r}, ${g}, ${b}, ${d.alpha.toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(d.screenX, d.screenY, d.drawSize * 0.52, 0, Math.PI * 2);
        ctx.fill();
      }

      ctx.restore();
    };

    const startConvergence = (nextPhase: 'cycle_to_k' | 'to_idle'): void => {
      st.closeStartMorph = st.morph;
      st.closeStartRotY = st.rotY;
      const twoPi = Math.PI * 2;
      st.closeTargetRotY =
        st.closeStartRotY < 0.18 ? 0 : Math.ceil((st.closeStartRotY + 0.65) / twoPi) * twoPi;
      st.closeProgress = 0;
      st.phase = nextPhase;
    };

    const tick = (now: number): void => {
      st.rafId = 0;
      if (isWindowHidden()) {
        st.lastTime = 0;
        return;
      }
      const dt = st.lastTime > 0 ? Math.min(0.05, Math.max(0.001, (now - st.lastTime) / 1000)) : 0.016;
      st.lastTime = now;

      if (st.phase === 'to_sphere') {
        st.openProgress = Math.min(1, st.openProgress + dt / T_OPEN);
        st.morph = st.openProgress;
        const speed = 1.65 + (OMEGA - 1.65) * smoothstep(0, 1, st.openProgress);
        st.rotY += dt * speed;
        st.precess += dt * 1.15;
        if (st.openProgress >= 1) {
          st.morph = 1;
          st.sphereElapsed = 0;
          st.phase = 'sphere';
        }
      } else if (st.phase === 'sphere') {
        st.morph = 1;
        st.rotY += dt * OMEGA;
        st.precess += dt * 1.15;
        st.sphereElapsed += dt;
        if (st.sphereElapsed >= T_SPHERE_HOLD) {
          startConvergence(propsRef.current.active ? 'cycle_to_k' : 'to_idle');
        }
      } else if (st.phase === 'cycle_to_k' || st.phase === 'to_idle') {
        st.closeProgress = Math.min(1, st.closeProgress + dt / T_CLOSE);
        const easeOut = 1 - Math.pow(1 - st.closeProgress, 3);
        st.rotY = st.closeStartRotY + (st.closeTargetRotY - st.closeStartRotY) * easeOut;
        st.morph = st.closeStartMorph * (1 - smoothstep(0.0, 0.9, st.closeProgress));
        st.precess += dt * (1 - easeOut) * 1.15;
        if (st.closeProgress >= 1) {
          st.morph = 0;
          st.rotY = 0;
          if (st.phase === 'cycle_to_k' && propsRef.current.active) {
            st.kHoldElapsed = 0;
            st.phase = 'cycle_k_hold';
          } else {
            st.phase = 'idle';
          }
        }
      } else if (st.phase === 'cycle_k_hold') {
        st.morph = 0;
        st.rotY = 0;
        if (!propsRef.current.active) {
          st.phase = 'idle';
        } else {
          st.kHoldElapsed += dt;
          if (st.kHoldElapsed >= T_K_HOLD) {
            st.openProgress = 0;
            st.phase = 'to_sphere';
          }
        }
      } else {
        st.morph = 0;
        st.rotY = 0;
      }

      renderFrame();

      if (st.phase !== 'idle') {
        st.rafId = window.requestAnimationFrame(tick);
      } else {
        st.lastTime = 0;
      }
    };

    st.drawNow = renderFrame;
    st.ensureLoop = () => {
      if (st.rafId === 0 && st.phase !== 'idle' && !isWindowHidden()) {
        st.lastTime = performance.now();
        st.rafId = window.requestAnimationFrame(tick);
      }
    };
    st.stopLoop = () => {
      if (st.rafId !== 0) {
        window.cancelAnimationFrame(st.rafId);
        st.rafId = 0;
      }
      st.lastTime = 0;
    };

    const onResize = (): void => {
      if (st.rafId === 0) renderFrame();
    };
    window.addEventListener('resize', onResize, { passive: true });

    let hiddenObserver: MutationObserver | null = null;
    if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
      hiddenObserver = new MutationObserver(() => {
        if (isWindowHidden()) {
          st.stopLoop();
        } else if (st.phase !== 'idle') {
          st.ensureLoop();
        }
      });
      hiddenObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: [HIDDEN_ANIMATION_ATTR],
      });
    }

    renderFrame();

    return () => {
      window.removeEventListener('resize', onResize);
      hiddenObserver?.disconnect();
      st.stopLoop();
    };
  }, []);

  useEffect(() => {
    const st = animRef.current;
    if (!st) return;

    if (active) {
      if (st.phase === 'idle' || st.phase === 'to_idle') {
        st.rotY = ((st.rotY % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
        // 首次挂载即处于思考态时从球体起步旋转，随后自然进入「球体旋转 ↔ 收拢成 K」循环
        if (st.phase === 'idle' && st.morph === 0) {
          st.morph = 1;
          st.openProgress = 1;
          st.sphereElapsed = 0;
          st.phase = 'sphere';
        } else {
          st.openProgress = st.morph;
          st.phase = 'to_sphere';
        }
      }
      st.ensureLoop();
    } else {
      if (st.phase === 'sphere' || st.phase === 'to_sphere') {
        st.closeStartMorph = st.morph;
        st.closeStartRotY = st.rotY;
        const twoPi = Math.PI * 2;
        st.closeTargetRotY =
          st.closeStartRotY < 0.18 ? 0 : Math.ceil((st.closeStartRotY + 0.65) / twoPi) * twoPi;
        st.closeProgress = 0;
        st.phase = 'to_idle';
        st.ensureLoop();
      } else if (st.phase === 'cycle_to_k') {
        st.phase = 'to_idle';
        st.ensureLoop();
      } else if (st.phase === 'cycle_k_hold' || st.phase === 'idle') {
        st.morph = 0;
        st.rotY = 0;
        st.phase = 'idle';
        st.stopLoop();
        st.drawNow();
      }
    }
  }, [active, size, surface]);

  return (
    <canvas
      ref={canvasRef}
      data-brand-orbit={active ? 'active' : 'idle'}
      className={cn('inline-block shrink-0 select-none', props.className)}
      style={{ width: size, height: size }}
      role={props.label ? 'status' : undefined}
      aria-label={props.label}
      aria-hidden={props.label ? undefined : true}
    />
  );
}
