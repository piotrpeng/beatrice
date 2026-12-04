/**
 * 滚动区上下边缘渐隐（照 Multica use-scroll-fade）：能往上滚时顶部变淡，能往下滚时底部变淡，到头或没溢出就不加。
 * 返回要铺在滚动容器上的 style；渐变字符串和 Solo 侧栏（CCAgentSidebarUpper）同款。
 */
import { useEffect, useState, type CSSProperties, type RefObject } from 'react';

type Fade = 'none' | 'start' | 'end' | 'both';

export function scrollFadeStyle(fade: Fade, size: number): CSSProperties | undefined {
  if (fade === 'none') return undefined;
  const start = fade === 'start' || fade === 'both' ? `transparent 0%, black ${size}px` : 'black 0%';
  const end = fade === 'end' || fade === 'both' ? `black calc(100% - ${size}px), transparent 100%` : 'black 100%';
  const gradient = `linear-gradient(to bottom, ${start}, ${end})`;
  return { maskImage: gradient, WebkitMaskImage: gradient };
}

export function useScrollFade(ref: RefObject<HTMLElement | null>, size = 24): CSSProperties | undefined {
  const [fade, setFade] = useState<Fade>('none');
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const room = el.scrollHeight - el.clientHeight;
      const atStart = el.scrollTop <= 1;
      const atEnd = el.scrollTop >= room - 1;
      setFade(room <= 0 || (atStart && atEnd) ? 'none' : atStart ? 'end' : atEnd ? 'start' : 'both');
    };
    measure();
    el.addEventListener('scroll', measure, { passive: true });
    // 容器变高矮、里面的行增减（置顶展开、分组折叠）都会改溢出量
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    resize?.observe(el);
    const mutation = new MutationObserver(measure);
    mutation.observe(el, { childList: true, subtree: true });
    return () => {
      el.removeEventListener('scroll', measure);
      resize?.disconnect();
      mutation.disconnect();
    };
  }, [ref]);
  return scrollFadeStyle(fade, size);
}
