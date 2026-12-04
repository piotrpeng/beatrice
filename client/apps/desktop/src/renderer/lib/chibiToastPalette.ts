/**
 * 角落 Q 版 toast 的颜色跟 Kwork 当前主题走：toast 是 main 管的独立透明窗口，拿不到 renderer 的主题 token，
 * 这里每次切主题 / 深浅（themeService 应用完）读一遍几种颜色推给 main。材质和命令面板 / 下拉菜单一致。
 */
import { themeService } from '@/themes/theme-service';

/** toast 里的 CSS 变量名 → 主题 token（main/sessionChibiToastHtml CHIBI_TOAST_PALETTE_KEYS） */
const PALETTE_TOKENS = {
  surface: 'cmd-palette-bg',
  border: 'cmd-palette-border',
  shadow: 'cmd-palette-shadow',
  text: 'text-primary',
  'text-secondary': 'text-secondary',
  'text-tertiary': 'text-tertiary',
  chip: 'surface-chip',
} as const;

/** 计算后的值（var() 已代入）；还没应用过主题、取不到任何一项时返回 null */
export function readChibiToastPalette(root: HTMLElement = document.documentElement): Record<string, string> | null {
  const style = getComputedStyle(root);
  const out: Record<string, string> = {};
  for (const [key, token] of Object.entries(PALETTE_TOKENS)) {
    const value = style.getPropertyValue(`--${token}`).trim();
    if (!value) return null;
    out[key] = value;
  }
  return out;
}

function push(): void {
  const palette = readChibiToastPalette();
  if (palette) void window.electronAPI?.notificationSetToastPalette?.(palette)?.catch(() => undefined);
}

/** 推一次当前主题，之后每次切主题再推；返回退订 */
export function syncChibiToastPaletteToMain(): () => void {
  push();
  return themeService.onDidChangeTheme(push);
}
