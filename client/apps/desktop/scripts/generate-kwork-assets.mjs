#!/usr/bin/env node
/**
 * Rebuild all Kwork visual brand assets from crisp vector SVGs via Sharp + macOS iconutil.
 * Produces pixel-sharp icons (ICNS/ICO/PNG), New Chat circular medallion + wordmark,
 * Login/Splash stage composition, OAuth callback visuals, and built-in avatars.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(SCRIPT_DIR, '..');
const RES = path.join(DESKTOP, 'resources');
const ASSETS = path.join(DESKTOP, 'src/renderer/assets');
const REPO_ROOT = path.resolve(DESKTOP, '../../..');
const CP = path.join(REPO_ROOT, 'server/control-plane');

const K_POINTS =
  '0,0 31.2,0 31.2,32.3 60.1,0 100,0 55.3,50 100,100 62,100 39.6,75 43.6,70.5 65.2,94.6 87.6,94.6 47.6,50 87.6,5.4 62.6,5.4 0,75.4';
const K_DOT = { cx: 42.5, cy: 73.2, r: 9.2 };

function kMarkGroup({ x, y, size, fill = '#FFFFFF', filter = '' }) {
  const s = (size / 100).toFixed(5);
  const filterAttr = filter ? ` filter="${filter}"` : '';
  return `<g transform="translate(${x.toFixed(2)} ${y.toFixed(2)}) scale(${s})" fill="${fill}"${filterAttr}>
    <polygon points="${K_POINTS}" />
    <circle cx="${K_DOT.cx}" cy="${K_DOT.cy}" r="${K_DOT.r}" />
  </g>`;
}

/**
 * Full-bleed square tile (for Windows ICO master & square surfaces) or rounded squircle tile.
 */
function buildTileSvg({
  canvasSize = 1024,
  inset = 0,
  rounded = true,
  topColor = '#3D8BFF',
  midColor = '#2573FA',
  bottomColor = '#1556DA',
  withShadow = false,
  status = null,
}) {
  const tileSize = canvasSize - inset * 2;
  const rx = rounded ? +(tileSize * 0.225).toFixed(2) : 0;
  const markSize = tileSize * 0.54;
  // Optical center: K is slightly left-weighted, nudge +1.5% right
  const markX = inset + (tileSize - markSize) / 2 + tileSize * 0.012;
  const markY = inset + (tileSize - markSize) / 2;

  const shadowDef = withShadow
    ? `<filter id="drop" x="-15%" y="-12%" width="130%" height="132%">
        <feDropShadow dx="0" dy="${(canvasSize * 0.014).toFixed(1)}" stdDeviation="${(canvasSize * 0.018).toFixed(1)}" flood-color="#091E4A" flood-opacity="0.28"/>
      </filter>`
    : '';
  const markShadowDef = `<filter id="markDrop" x="-20%" y="-15%" width="140%" height="140%">
      <feDropShadow dx="0" dy="${(tileSize * 0.008).toFixed(2)}" stdDeviation="${(tileSize * 0.012).toFixed(2)}" flood-color="#082154" flood-opacity="0.22"/>
    </filter>`;

  let badgeSvg = '';
  if (status === 'success' || status === 'failure') {
    const bCx = inset + tileSize * 0.80;
    const bCy = inset + tileSize * 0.80;
    const bR = tileSize * 0.175;
    const badgeFill = status === 'success' ? '#12B76A' : '#F04438';
    const strokeW = Math.max(2, tileSize * 0.032);
    const glyphW = Math.max(2.5, tileSize * 0.038);
    const glyph =
      status === 'success'
        ? `<path d="M ${(bCx - bR * 0.42).toFixed(1)} ${(bCy + bR * 0.02).toFixed(1)} L ${(bCx - bR * 0.10).toFixed(1)} ${(bCy + bR * 0.34).toFixed(1)} L ${(bCx + bR * 0.45).toFixed(1)} ${(bCy - bR * 0.28).toFixed(1)}" fill="none" stroke="#FFFFFF" stroke-width="${glyphW.toFixed(1)}" stroke-linecap="round" stroke-linejoin="round"/>`
        : `<path d="M ${(bCx - bR * 0.32).toFixed(1)} ${(bCy - bR * 0.32).toFixed(1)} L ${(bCx + bR * 0.32).toFixed(1)} ${(bCy + bR * 0.32).toFixed(1)} M ${(bCx + bR * 0.32).toFixed(1)} ${(bCy - bR * 0.32).toFixed(1)} L ${(bCx - bR * 0.32).toFixed(1)} ${(bCy + bR * 0.32).toFixed(1)}" fill="none" stroke="#FFFFFF" stroke-width="${glyphW.toFixed(1)}" stroke-linecap="round"/>`;
    badgeSvg = `<g>
      <circle cx="${bCx.toFixed(1)}" cy="${bCy.toFixed(1)}" r="${bR.toFixed(1)}" fill="${badgeFill}" stroke="#FFFFFF" stroke-width="${strokeW.toFixed(1)}"/>
      ${glyph}
    </g>`;
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${canvasSize}" height="${canvasSize}" viewBox="0 0 ${canvasSize} ${canvasSize}">
    <defs>
      <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="${topColor}"/>
        <stop offset="52%" stop-color="${midColor}"/>
        <stop offset="100%" stop-color="${bottomColor}"/>
      </linearGradient>
      <radialGradient id="sheen" cx="28%" cy="14%" r="72%">
        <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.22"/>
        <stop offset="60%" stop-color="#FFFFFF" stop-opacity="0.03"/>
        <stop offset="100%" stop-color="#FFFFFF" stop-opacity="0"/>
      </radialGradient>
      <linearGradient id="rim" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.34"/>
        <stop offset="100%" stop-color="#FFFFFF" stop-opacity="0.06"/>
      </linearGradient>
      ${shadowDef}
      ${markShadowDef}
    </defs>
    <g${withShadow ? ' filter="url(#drop)"' : ''}>
      <rect x="${inset}" y="${inset}" width="${tileSize}" height="${tileSize}" rx="${rx}" fill="url(#bg)"/>
      <rect x="${inset}" y="${inset}" width="${tileSize}" height="${tileSize}" rx="${rx}" fill="url(#sheen)"/>
      ${
        rounded
          ? `<rect x="${(inset + tileSize * 0.006).toFixed(2)}" y="${(inset + tileSize * 0.006).toFixed(2)}" width="${(tileSize * 0.988).toFixed(2)}" height="${(tileSize * 0.988).toFixed(2)}" rx="${Math.max(0, rx - tileSize * 0.006).toFixed(2)}" fill="none" stroke="url(#rim)" stroke-width="${Math.max(1, tileSize * 0.012).toFixed(2)}"/>`
          : ''
      }
    </g>
    ${kMarkGroup({ x: markX, y: markY, size: markSize, fill: '#FFFFFF', filter: 'url(#markDrop)' })}
    ${badgeSvg}
  </svg>`;
}

/**
 * Circular medallion specifically designed for ThemeBrandLockup (50x50 rounded-full) and circular avatars.
 */
function buildCircularMedallionSvg({ size = 512, dark = false }) {
  const cx = size / 2;
  const cy = size / 2;
  const r = size / 2;
  const markSize = size * 0.51;
  const markX = (size - markSize) / 2 + size * 0.012;
  const markY = (size - markSize) / 2;
  const topColor = dark ? '#408EFF' : '#3B8AFF';
  const midColor = dark ? '#2673FA' : '#2471F8';
  const bottomColor = dark ? '#1655D6' : '#1657DC';
  const rimTop = dark ? '0.42' : '0.32';

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
    <defs>
      <linearGradient id="cbg" x1="0.15" y1="0" x2="0.85" y2="1">
        <stop offset="0%" stop-color="${topColor}"/>
        <stop offset="52%" stop-color="${midColor}"/>
        <stop offset="100%" stop-color="${bottomColor}"/>
      </linearGradient>
      <radialGradient id="csheen" cx="30%" cy="18%" r="68%">
        <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.24"/>
        <stop offset="100%" stop-color="#FFFFFF" stop-opacity="0"/>
      </radialGradient>
      <linearGradient id="crim" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#FFFFFF" stop-opacity="${rimTop}"/>
        <stop offset="100%" stop-color="#FFFFFF" stop-opacity="0.08"/>
      </linearGradient>
      <filter id="cmDrop" x="-20%" y="-15%" width="140%" height="140%">
        <feDropShadow dx="0" dy="${(size * 0.008).toFixed(2)}" stdDeviation="${(size * 0.012).toFixed(2)}" flood-color="#082052" flood-opacity="0.22"/>
      </filter>
    </defs>
    <circle cx="${cx}" cy="${cy}" r="${r}" fill="url(#cbg)"/>
    <circle cx="${cx}" cy="${cy}" r="${r}" fill="url(#csheen)"/>
    <circle cx="${cx}" cy="${cy}" r="${(r - size * 0.008).toFixed(2)}" fill="none" stroke="url(#crim)" stroke-width="${(size * 0.016).toFixed(2)}"/>
    ${kMarkGroup({ x: markX, y: markY, size: markSize, fill: '#FFFFFF', filter: 'url(#cmDrop)' })}
  </svg>`;
}

/**
 * Horizontal wordmark ("Kwork") for New Chat lockup (150x39 -> 800x208) and docs-site.
 * Left-aligned with clean optical balance alongside the circular medallion.
 */
function buildLockupWordmarkSvg({ width = 800, height = 208, dark = false }) {
  const restColor = dark ? '#F3F5FA' : '#181B22';
  // Cap-height centered vertically in 208px frame
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
    <text x="12" y="156" font-family="-apple-system, 'SF Pro Display', 'Helvetica Neue', Arial, sans-serif" font-size="154" font-weight="700" letter-spacing="-3.5">
      <tspan fill="#2878FF">K</tspan><tspan fill="${restColor}" dx="-8">work</tspan>
    </text>
  </svg>`;
}

/**
 * Centered wordmark ("Kwork") for Login & Splash stage (WORDMARK.inner = 607x145 @1x, 1214x290 @2x).
 * Leaves 36px bottom breathing room in the 145px frame so LoginPage's snapToWordmark
 * maintains a clean ~18 CSS px visual gap above the login card!
 */
function buildLoginWordmarkSvg({ scale = 1, dark = false }) {
  const w = 607 * scale;
  const h = 145 * scale;
  const restColor = dark ? '#F3F5FA' : '#181B22';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 607 145">
    <text x="303.5" y="96" text-anchor="middle" font-family="-apple-system, 'SF Pro Display', 'Helvetica Neue', Arial, sans-serif" font-size="94" font-weight="700" letter-spacing="-2.2">
      <tspan fill="#2878FF">K</tspan><tspan fill="${restColor}" dx="-5">work</tspan>
    </text>
  </svg>`;
}

/**
 * Login & Splash Hero composition (934x934 @1x, 1868x1868 @2x).
 * Placed on stage at HERO(443, 275, 934) right above WORDMARK(606, 1046, 607x145 -> hero_y=771).
 * Emblem is a sleek 212x212 (= 106 CSS px) squircle centered at (467, 606) [hero_y 500..712],
 * framed by a soft ambient glow and delicate orbital rings.
 */
function buildLoginHeroSvg({ scale = 1 }) {
  const size = 934 * scale;
  const cx = 467;
  const cy = 606;
  const emblem = 212;
  const ex = cx - emblem / 2;
  const ey = cy - emblem / 2;
  const rx = 48;
  const markSize = 114;
  const markX = cx - markSize / 2 + 2.5;
  const markY = cy - markSize / 2;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 934 934">
    <defs>
      <radialGradient id="halo" cx="50%" cy="50%" r="50%">
        <stop offset="0%" stop-color="#2878FF" stop-opacity="0.18"/>
        <stop offset="48%" stop-color="#2878FF" stop-opacity="0.06"/>
        <stop offset="100%" stop-color="#2878FF" stop-opacity="0"/>
      </radialGradient>
      <linearGradient id="ebg" x1="0.1" y1="0" x2="0.9" y2="1">
        <stop offset="0%" stop-color="#3F8EFF"/>
        <stop offset="52%" stop-color="#2573FA"/>
        <stop offset="100%" stop-color="#1555D8"/>
      </linearGradient>
      <radialGradient id="esheen" cx="28%" cy="16%" r="70%">
        <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.26"/>
        <stop offset="100%" stop-color="#FFFFFF" stop-opacity="0"/>
      </radialGradient>
      <linearGradient id="erim" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.42"/>
        <stop offset="100%" stop-color="#FFFFFF" stop-opacity="0.08"/>
      </linearGradient>
      <filter id="edrop" x="-25%" y="-20%" width="150%" height="160%">
        <feDropShadow dx="0" dy="14" stdDeviation="20" flood-color="#1449B8" flood-opacity="0.24"/>
        <feDropShadow dx="0" dy="4" stdDeviation="6" flood-color="#0B2563" flood-opacity="0.14"/>
      </filter>
      <filter id="emDrop" x="-20%" y="-15%" width="140%" height="140%">
        <feDropShadow dx="0" dy="2" stdDeviation="3" flood-color="#082052" flood-opacity="0.20"/>
      </filter>
    </defs>

    <!-- Soft ambient glow -->
    <circle cx="${cx}" cy="${cy}" r="280" fill="url(#halo)"/>

    <!-- Subtle orbital rings echoing BrandOrbit -->
    <circle cx="${cx}" cy="${cy}" r="148" fill="none" stroke="#2878FF" stroke-opacity="0.11" stroke-width="1.25"/>
    <circle cx="${cx}" cy="${cy}" r="192" fill="none" stroke="#2878FF" stroke-opacity="0.06" stroke-width="1" stroke-dasharray="4 6"/>
    <circle cx="${cx + 105}" cy="${cy - 104}" r="3.5" fill="#2878FF" fill-opacity="0.32"/>
    <circle cx="${cx - 134}" cy="${cy + 62}" r="2.8" fill="#2878FF" fill-opacity="0.22"/>

    <!-- Refined Kwork squircle emblem -->
    <g filter="url(#edrop)">
      <rect x="${ex}" y="${ey}" width="${emblem}" height="${emblem}" rx="${rx}" fill="url(#ebg)"/>
      <rect x="${ex}" y="${ey}" width="${emblem}" height="${emblem}" rx="${rx}" fill="url(#esheen)"/>
      <rect x="${ex + 1}" y="${ey + 1}" width="${emblem - 2}" height="${emblem - 2}" rx="${rx - 1}" fill="none" stroke="url(#erim)" stroke-width="2"/>
    </g>
    ${kMarkGroup({ x: markX, y: markY, size: markSize, fill: '#FFFFFF', filter: 'url(#emDrop)' })}
  </svg>`;
}

/**
 * OAuth browser callback visual (280x280 @1x, 560x560 @2x): clean centered squircle emblem + status badge.
 */
function buildCallbackVisualSvg({ size = 560, status = 'neutral' }) {
  const inset = Math.round(size * 0.22);
  return buildTileSvg({
    canvasSize: size,
    inset,
    rounded: true,
    withShadow: true,
    status: status === 'neutral' ? null : status,
  });
}

function buildShareBackgroundSvg(width, height) {
  const symSize = Math.min(width * 0.28, height * 0.46);
  const symX = width * 0.66;
  const symY = (height - symSize) / 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
    <defs>
      <linearGradient id="sbg" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="#F5F8FF"/>
        <stop offset="55%" stop-color="#EBF2FF"/>
        <stop offset="100%" stop-color="#DCE9FF"/>
      </linearGradient>
      <radialGradient id="sglow" cx="72%" cy="48%" r="48%">
        <stop offset="0%" stop-color="#2878FF" stop-opacity="0.14"/>
        <stop offset="100%" stop-color="#2878FF" stop-opacity="0"/>
      </radialGradient>
    </defs>
    <rect width="${width}" height="${height}" fill="url(#sbg)"/>
    <rect width="${width}" height="${height}" fill="url(#sglow)"/>
    ${kMarkGroup({ x: symX, y: symY, size: symSize, fill: '#2878FF' }).replace('fill="#2878FF"', 'fill="#2878FF" fill-opacity="0.16"')}
  </svg>`;
}

async function renderPng(svg, outputPath) {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  await sharp(Buffer.from(svg)).png({ compressionLevel: 9 }).toFile(outputPath);
}

async function renderTransparentPng(width, height, outputPath) {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  await sharp({
    create: {
      width,
      height,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  })
    .png({ compressionLevel: 9 })
    .toFile(outputPath);
}

async function renderWebp(svg, outputPath, quality = 90) {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  await sharp(Buffer.from(svg)).webp({ quality, alphaQuality: 100 }).toFile(outputPath);
}

async function main() {
  // 1. Windows & master 1024 icon + ICOs
  await renderPng(
    buildTileSvg({ canvasSize: 1024, inset: 0, rounded: true }),
    path.join(RES, 'icon-master-1024.png'),
  );
  execFileSync(process.execPath, [path.join(DESKTOP, 'scripts/generate-win-ico.mjs')], {
    stdio: 'inherit',
  });

  // 2. macOS Dock icon (1024x1024 with Apple HIG 824x824 squircle + drop shadow) & valid iconutil ICNS
  await renderPng(
    buildTileSvg({ canvasSize: 1024, inset: 100, rounded: true, withShadow: true }),
    path.join(RES, 'icon-dock.png'),
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kwork-icns-'));
  try {
    const iconsetDir = path.join(tmpDir, 'Kwork.iconset');
    fs.mkdirSync(iconsetDir, { recursive: true });
    const sizes = [16, 32, 128, 256, 512];
    for (const base of sizes) {
      for (const [scale, suffix] of [
        [1, ''],
        [2, '@2x'],
      ]) {
        const px = base * scale;
        const inset = Math.round(px * (100 / 1024));
        const svg = buildTileSvg({
          canvasSize: px,
          inset,
          rounded: true,
          withShadow: px >= 64,
        });
        await renderPng(svg, path.join(iconsetDir, `icon_${base}x${base}${suffix}.png`));
      }
    }
    execFileSync('/usr/bin/iconutil', ['-c', 'icns', iconsetDir, '-o', path.join(RES, 'icon.icns')], {
      stdio: 'inherit',
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 3. Circular medallions for New Chat lockup (ThemeBrandLockup rounded-full) & account avatars
  await renderPng(buildCircularMedallionSvg({ size: 512, dark: false }), path.join(ASSETS, 'head-image-light.png'));
  await renderPng(buildCircularMedallionSvg({ size: 512, dark: true }), path.join(ASSETS, 'head-image-dark.png'));
  await renderPng(buildCircularMedallionSvg({ size: 512, dark: false }), path.join(ASSETS, 'cindy-avatar-account.png'));
  await renderPng(buildCircularMedallionSvg({ size: 512, dark: false }), path.join(ASSETS, 'cindy-avatar-lockup.png'));

  // 4. Docs-site icons
  await renderPng(buildTileSvg({ canvasSize: 256, inset: 0, rounded: true }), path.join(CP, 'docs-site/public/img/logo.png'));
  await renderPng(buildTileSvg({ canvasSize: 256, inset: 0, rounded: true }), path.join(CP, 'docs-site/public/img/chibi.png'));
  await renderPng(buildTileSvg({ canvasSize: 64, inset: 0, rounded: true }), path.join(CP, 'docs-site/public/favicon.png'));

  // 5. Crisp SVG Wordmarks (New Chat lockup 800x208 + Login stage 607x145 / 1214x290)
  for (const mode of ['light', 'dark']) {
    const isDark = mode === 'dark';
    const lockupSvg = buildLockupWordmarkSvg({ width: 800, height: 208, dark: isDark });
    await renderPng(lockupSvg, path.join(ASSETS, `logo-${mode}.png`));
    await renderPng(lockupSvg, path.join(ASSETS, `cindy-logo-${mode}.png`));
    await renderPng(lockupSvg, path.join(CP, `docs-site/public/img/wordmark-${mode}.png`));
    await renderPng(
      lockupSvg,
      path.join(ASSETS, 'splash', isDark ? 'wordmark-light.png' : 'wordmark.png'),
    );

    const suffix = isDark ? '-dark' : '';
    await renderPng(
      buildLoginWordmarkSvg({ scale: 1, dark: isDark }),
      path.join(ASSETS, 'login', `wordmark${suffix}.png`),
    );
    await renderPng(
      buildLoginWordmarkSvg({ scale: 2, dark: isDark }),
      path.join(ASSETS, 'login', `wordmark${suffix}@2x.png`),
    );

    // Transparent slogan PNGs — removes the awkward off-center floating text while preserving LoginBrandStage load contract
    await renderTransparentPng(454, 130, path.join(ASSETS, 'login', `slogan${suffix}.png`));
    await renderTransparentPng(908, 260, path.join(ASSETS, 'login', `slogan${suffix}@2x.png`));
  }
  await renderTransparentPng(454, 130, path.join(ASSETS, 'splash/script.png'));

  // 6. Login & Splash Hero emblem + soft ambient halo
  const hero1xSvg = buildLoginHeroSvg({ scale: 1 });
  const hero2xSvg = buildLoginHeroSvg({ scale: 2 });
  await renderPng(hero1xSvg, path.join(ASSETS, 'login/hero.png'));
  await renderPng(hero2xSvg, path.join(ASSETS, 'login/hero@2x.png'));
  await renderWebp(hero1xSvg, path.join(ASSETS, 'splash/illustration.webp'), 92);

  // 7. OAuth callback visuals (resources/chibi + renderer/assets/login/chibi + embedded loginCallbackAssets.ts)
  const callbackDataUris = {};
  for (const kind of ['success', 'failure', 'neutral']) {
    const svg1x = buildCallbackVisualSvg({ size: 280, status: kind });
    const svg2x = buildCallbackVisualSvg({ size: 560, status: kind });
    await renderPng(svg2x, path.join(RES, 'chibi', `chibi-${kind}@2x.png`));
    const loginChibiDir = path.join(ASSETS, 'login/chibi');
    if (fs.existsSync(loginChibiDir)) {
      await renderPng(svg1x, path.join(loginChibiDir, `chibi-${kind}.png`));
      await renderPng(svg2x, path.join(loginChibiDir, `chibi-${kind}@2x.png`));
    }
    const webpBuf = await sharp(Buffer.from(svg2x)).webp({ quality: 88, alphaQuality: 100 }).toBuffer();
    callbackDataUris[kind] = `data:image/webp;base64,${webpBuf.toString('base64')}`;
  }

  fs.writeFileSync(
    path.join(DESKTOP, 'src/main/assets/loginCallbackAssets.ts'),
    `/**
 * Embedded Kwork OAuth callback visuals (280x280@2x WebP data URIs).
 */
export const LOGIN_CALLBACK_CHIBI: Record<'success' | 'failure' | 'neutral', string> = {
  success: '${callbackDataUris.success}',
  failure: '${callbackDataUris.failure}',
  neutral: '${callbackDataUris.neutral}',
};
`,
    'utf8',
  );

  // 8. Built-in avatar & mascot placeholders
  const palette = [
    ['#3D8BFF', '#2573FA', '#1556DA'],
    ['#4E79C8', '#3862B0', '#274B91'],
    ['#3A95B5', '#297B9A', '#1B5E78'],
    ['#5A6CC4', '#4354AC', '#2F3E8E'],
    ['#3884BA', '#276B9E', '#19517D'],
    ['#5E82AC', '#486B94', '#345276'],
    ['#4A6EC9', '#3557B0', '#24408F'],
    ['#2E8AA8', '#20708C', '#14546B'],
    ['#6474BD', '#4D5DA4', '#384686'],
    ['#3E89DB', '#2B70BE', '#1C569B'],
    ['#4682A8', '#336B8F', '#225271'],
  ];

  const listFiles = (dir, ext) =>
    fs.existsSync(dir)
      ? fs
          .readdirSync(dir)
          .filter((f) => f.endsWith(ext))
          .sort()
          .map((f) => path.join(dir, f))
      : [];

  const uminekoFiles = listFiles(path.join(ASSETS, 'avatars/umineko'), '.webp');
  for (let i = 0; i < uminekoFiles.length; i++) {
    const [topColor, midColor, bottomColor] = palette[i % palette.length];
    await renderWebp(
      buildTileSvg({ canvasSize: 256, inset: 0, rounded: true, topColor, midColor, bottomColor }),
      uminekoFiles[i],
      90,
    );
  }

  const islandAssets = fs
    .readdirSync(ASSETS)
    .filter((f) => f.startsWith('agent-island-') && f.endsWith('.png'))
    .sort()
    .map((f) => path.join(ASSETS, f));
  const mascotAssets = listFiles(path.join(DESKTOP, 'native/agent-island/mascots'), '.png');
  for (const group of [islandAssets, mascotAssets]) {
    for (let i = 0; i < group.length; i++) {
      const [topColor, midColor, bottomColor] = palette[i % palette.length];
      await renderPng(
        buildTileSvg({ canvasSize: 256, inset: 0, rounded: true, topColor, midColor, bottomColor }),
        group[i],
      );
    }
  }

  await renderWebp(
    buildCircularMedallionSvg({ size: 256, dark: false }),
    path.join(CP, 'awb_cp/team/builtin/amadeus-avatar.webp'),
    92,
  );

  // 9. Share & installer backgrounds
  for (const jpgPath of [path.join(RES, 'bgicon.jpg'), path.join(ASSETS, 'cindy-share-character.jpg')]) {
    if (fs.existsSync(jpgPath)) {
      const meta = await sharp(jpgPath).metadata();
      const w = meta.width || 1200;
      const h = meta.height || 630;
      await sharp(Buffer.from(buildShareBackgroundSvg(w, h)))
        .jpeg({ quality: 92 })
        .toFile(jpgPath);
    }
  }

  // 10. Control-plane favicon.svg
  const cpFavicon = path.join(CP, 'frontend/public/favicon.svg');
  fs.mkdirSync(path.dirname(cpFavicon), { recursive: true });
  fs.writeFileSync(
    cpFavicon,
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128"><defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#3D8BFF"/><stop offset="100%" stop-color="#1556DA"/></linearGradient></defs><rect width="128" height="128" rx="28" fill="url(#g)"/>${kMarkGroup({ x: 29.5, y: 28, size: 72, fill: '#FFFFFF' })}</svg>\n`,
    'utf8',
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
