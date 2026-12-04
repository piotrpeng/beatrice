/**
 * 角落 Q 版 toast 的壳 HTML 与换内容脚本。
 *
 * 跑在独立透明 BrowserWindow 里，拿不到 renderer bundle / 主题 token：
 * 颜色由 renderer 推给 main 的主题色（{@link ChibiToastPalette}）经 CSS 变量注入；renderer 还没推过时（刚启动）用壳里 Default Light / Dark 的值。
 * 壳只 load 一次，每条 toast 调页内的 `__setToast` 原地换内容；文字一律走 textContent，图片只收 data URI。
 */

const MAX_TEXT_LENGTH = 160;

/** 说明卡用到的几种主题色（CSS 颜色值），键名就是页内的 CSS 变量名 */
export const CHIBI_TOAST_PALETTE_KEYS = ['surface', 'border', 'shadow', 'text', 'text-secondary', 'text-tertiary', 'chip'] as const;
export type ChibiToastPalette = Record<(typeof CHIBI_TOAST_PALETTE_KEYS)[number], string>;

/** 来源：Solo 是项目（文件夹图标），Team 是团队空间（头像：上传的图或表情 / 首字） */
export type ChibiToastSourceIcon = { kind: 'folder' } | { kind: 'text'; text: string } | { kind: 'image'; src: string };
export interface ChibiToastSource {
  label: string;
  icon: ChibiToastSourceIcon;
}

export interface ChibiToastContent {
  source: ChibiToastSource;
  title: string;
  body: string;
  /** 同一轮展示里被顶掉的条数说明（「另有 2 条」），没有时为空串 */
  more: string;
  imageSrc: string;
  soundSrc?: string;
  palette: ChibiToastPalette | null;
}

function clip(value: string): string {
  return Array.from(value.trim()).slice(0, MAX_TEXT_LENGTH).join('');
}

export function isSafeImageSrc(value: string): boolean {
  return /^data:image\/(png|webp|jpeg|gif);base64,[A-Za-z0-9+/=]+$/.test(value);
}

function isSafeSoundSrc(value: string | undefined): value is string {
  return typeof value === 'string' && value.startsWith('data:audio/mpeg;base64,');
}

/** 主题色来自 renderer：只收颜色函数 / 十六进制 / 阴影里会出现的字符，挡住 `;` `{` `}` `:` 引号和 url() */
export function isSafeCssColorValue(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 300 && /^[#\w\s().,%/-]+$/.test(value) && !/url\s*\(/i.test(value);
}

export function parseChibiToastPalette(raw: unknown): ChibiToastPalette | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const out = {} as ChibiToastPalette;
  for (const key of CHIBI_TOAST_PALETTE_KEYS) {
    const v = value[key];
    if (!isSafeCssColorValue(v)) return null;
    out[key] = v.trim();
  }
  return out;
}

const FOLDER_SVG =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/></svg>';

/** 壳：不带任何内容，load 完后由 {@link buildChibiToastContentScript} 填 */
export function buildSessionChibiToastHtml(): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="color-scheme" content="light dark">
<style>
:root{--surface:#ffffff;--border:#d7d7d4;--shadow:0 4px 12px rgb(0 0 0 / 0.08);--text:#262626;--text-secondary:#737373;--text-tertiary:#a3a3a3;--chip:#e5e5e5}
@media (prefers-color-scheme:dark){:root{--surface:#2c2c2a;--border:#3c3c3a;--shadow:0 4px 12px rgb(0 0 0 / 0.3);--text:#d4d4d4;--text-secondary:#a3a3a3;--text-tertiary:#737373;--chip:#3c3c3a}}
html,body{margin:0;width:100%;height:100%;background:transparent;overflow:hidden;font-family:"HarmonyOS Sans SC",Inter,system-ui,-apple-system,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}
.stage{width:100%;height:100%;display:flex;align-items:flex-end;justify-content:flex-end;padding:0 6px 6px 0;box-sizing:border-box}
.pet{appearance:none;border:0;background:transparent;padding:0;width:280px;display:flex;flex-direction:column;align-items:stretch;cursor:pointer;color:inherit;font:inherit;animation:in .2s cubic-bezier(.22,1,.36,1) both}
.pet.out{animation:out .16s ease-in both}
.chibi{display:none;width:0;height:0;user-select:none}
.card{box-sizing:border-box;width:100%;padding:10px 14px 11px;border-radius:12px;background:var(--surface);border:1px solid var(--border);box-shadow:var(--shadow);color:var(--text);text-align:left}
.source{display:flex;align-items:center;gap:6px;font-size:11px;line-height:15px;color:var(--text-tertiary)}
.icon{width:15px;height:15px;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0}
.icon.avatar{border-radius:4px;background:var(--chip);color:var(--text-secondary);font-size:9px;font-weight:600;overflow:hidden}
.icon img{width:100%;height:100%;object-fit:cover}
.label{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.more{flex-shrink:0;padding:0 5px;border-radius:999px;background:var(--chip);color:var(--text-secondary);font-size:10px;line-height:15px}
.more:empty{display:none}
.title{margin-top:4px;font-size:13px;font-weight:600;line-height:18px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.body{margin-top:2px;font-size:12px;line-height:16px;color:var(--text-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.body:empty{display:none}
@keyframes in{from{opacity:0;transform:translateY(10px) scale(.98)}to{opacity:1;transform:none}}
@keyframes out{from{opacity:1}to{opacity:0;transform:translateY(6px) scale(.98)}}
</style>
</head>
<body>
<div class="stage">
<button class="pet" id="pet" type="button">
<img class="chibi" id="chibi" alt="">
<div class="card">
<div class="source"><span class="icon" id="source-icon"></span><span class="label" id="source"></span><span class="more" id="more"></span></div>
<div class="title" id="title"></div>
<div class="body" id="body"></div>
</div>
</button>
</div>
<audio id="chime"></audio>
<script>
var FOLDER=${JSON.stringify(FOLDER_SVG)};
window.__setToast=function(c){
  var root=document.documentElement.style;
  for(var k in (c.palette||{}))root.setProperty('--'+k,c.palette[k]);
  var pet=document.getElementById('pet');
  pet.classList.remove('out');pet.style.animation='none';void pet.offsetWidth;pet.style.animation='';
  document.getElementById('chibi').src=c.imageSrc;
  var icon=document.getElementById('source-icon');
  icon.textContent='';icon.className='icon';
  if(c.source.icon.kind==='folder'){icon.innerHTML=FOLDER;}
  else{icon.classList.add('avatar');
    if(c.source.icon.kind==='image'){var im=document.createElement('img');im.src=c.source.icon.src;im.alt='';icon.appendChild(im);}
    else{icon.textContent=c.source.icon.text;}}
  document.getElementById('source').textContent=c.source.label;
  document.getElementById('more').textContent=c.more;
  document.getElementById('title').textContent=c.title;
  document.getElementById('body').textContent=c.body;
  var chime=document.getElementById('chime');
  if(c.soundSrc){chime.src=c.soundSrc;chime.play().catch(function(){});}else{chime.removeAttribute('src');}
};
document.getElementById('pet').addEventListener('click',function(){
  document.title='cindy-chibi-activate';
});
</script>
</body>
</html>`;
}

/** 换内容：文字截断、图片 / 音频只收 data URI；脚本里只有一个 JSON 字面量，不拼任何 HTML */
export function buildChibiToastContentScript(content: ChibiToastContent): string {
  if (!isSafeImageSrc(content.imageSrc)) {
    throw new TypeError('Invalid session chibi image src');
  }
  const icon = content.source.icon;
  const safeIcon: ChibiToastSourceIcon =
    icon.kind === 'image' && !isSafeImageSrc(icon.src)
      ? { kind: 'text', text: Array.from(content.source.label.trim())[0] ?? '' }
      : icon.kind === 'text'
        ? { kind: 'text', text: Array.from(icon.text.trim()).slice(0, 2).join('') }
        : icon;
  const payload = {
    source: { label: clip(content.source.label), icon: safeIcon },
    title: clip(content.title),
    body: clip(content.body),
    more: clip(content.more),
    imageSrc: content.imageSrc,
    soundSrc: isSafeSoundSrc(content.soundSrc) ? content.soundSrc : null,
    palette: content.palette,
  };
  // executeJavaScript 直接执行脚本、不经 HTML 解析，JSON 字面量里的任何字符都只是字符串内容
  return `window.__setToast(${JSON.stringify(payload)});`;
}
