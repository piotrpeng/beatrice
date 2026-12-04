import { avatarRadius } from './Avatar';

/** 从下面的头像挖掉上层头像和透明间隙，露出真实底色。 */
export function avatarCutoutMask(px: number, cutout: { left: number; top: number; size: number; gap: number }): string {
  const { left, top, size, gap } = cutout;
  const r = parseInt(avatarRadius(size)) + gap;
  const x = left - gap;
  const y = top - gap;
  const s = size + 2 * gap;
  const hole =
    `M${x + r} ${y}H${x + s - r}A${r} ${r} 0 0 1 ${x + s} ${y + r}V${y + s - r}A${r} ${r} 0 0 1 ${x + s - r} ${y + s}` +
    `H${x + r}A${r} ${r} 0 0 1 ${x} ${y + s - r}V${y + r}A${r} ${r} 0 0 1 ${x + r} ${y}Z`;
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' width='${px}' height='${px}'><path fill-rule='evenodd' d='M0 0H${px}V${px}H0Z${hole}'/></svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}
