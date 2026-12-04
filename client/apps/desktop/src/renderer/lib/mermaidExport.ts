/**
 * Mermaid 图导出（照 Multica editor/utils/mermaid-export.ts）：.mmd 源码 / .svg / .png 下载。
 * mermaid 输出的 SVG 是给嵌入用的（透明底、字体 inherit），单独成文件前要补实底、字体和固有尺寸。
 */
import { parseSvgIntrinsicSize } from '@/lib/rasterizeToImage';

export function buildStandaloneSvg(svgText: string, opts: { background: string; fontFamily: string }): string | null {
  const size = parseSvgIntrinsicSize(svgText);
  const template = document.createElement('template');
  template.innerHTML = svgText;
  const svg = template.content.querySelector('svg');
  if (!svg || !size) return null;
  svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  svg.setAttribute('width', String(size.width));
  svg.setAttribute('height', String(size.height));
  svg.style.fontFamily = opts.fontFamily;
  svg.style.maxWidth = '';
  const [minX, minY] = (svg.getAttribute('viewBox') ?? '0 0').split(/[\s,]+/).map(Number);
  const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
  rect.setAttribute('x', String(minX || 0));
  rect.setAttribute('y', String(minY || 0));
  rect.setAttribute('width', String(size.width));
  rect.setAttribute('height', String(size.height));
  rect.setAttribute('fill', opts.background);
  svg.insertBefore(rect, svg.firstChild);
  return `<?xml version="1.0" encoding="UTF-8"?>\n${new XMLSerializer().serializeToString(svg)}`;
}

/** 文件名主干：取源码第一行有效内容转 slug，没有就叫 diagram */
export function diagramFilenameStem(chart: string): string {
  const firstLine = chart
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !line.startsWith('%%'));
  const slug = (firstLine ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return slug || 'diagram';
}

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = 'noopener';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
