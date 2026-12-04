/**
 * 加载中 / 加载失败的共用占位（照 Multica packages/ui Skeleton 与各列表页的 error 态）。
 *
 *   if (loading) return <SkeletonRows rows={6} />;
 *   if (error) return <LoadFailed message={t('xxx.loadFailed')} onRetry={reload} />;
 *
 * 数据还没回来时画骨架，别先画空状态（「还没有 X」）或 0：那会让用户以为真的没有。
 */
import { RotateCcw, TriangleAlert } from 'lucide-react';
import type { ComponentProps, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

/**
 * 骨架块（DESIGN §14.4「加载」）：外层等 --motion-fast 还没被换掉才淡出来（缓存命中、数据很快到的页面不闪骨架），
 * 里层呼吸。尺寸、圆角写在 className 上，作用在外层。
 */
export function Skeleton({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div data-skeleton aria-hidden className={cn('team-skeleton rounded-md', className)} {...props}>
      <div className="h-full w-full animate-pulse rounded-[inherit] bg-[var(--surface-hover)]" />
    </div>
  );
}

/** 列表加载占位：rows 行，每行一个小方块 + 两段长短不一的条。 */
export function SkeletonRows({ rows = 6, className }: { rows?: number; className?: string }) {
  const { t } = useTranslation('team');
  return (
    <div role="status" aria-label={t('state.loading')} className={cn('flex flex-col gap-3 p-4', className)}>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex items-center gap-3">
          <Skeleton className="h-5 w-5 shrink-0" />
          <Skeleton className="h-3.5" style={{ width: `${40 + ((i * 17) % 35)}%` }} />
          <Skeleton className="ml-auto h-3.5 w-16" />
        </div>
      ))}
    </div>
  );
}

/** 详情页加载占位：标题条 + 几段正文条（+ 可选右侧属性栏）。 */
export function SkeletonDetail({ aside = false, className }: { aside?: boolean; className?: string }) {
  const { t } = useTranslation('team');
  return (
    <div role="status" aria-label={t('state.loading')} className={cn('flex min-h-0 flex-1 gap-6 p-6', className)}>
      <div className="flex min-w-0 flex-1 flex-col gap-3">
        <Skeleton className="h-6 w-2/3" />
        <Skeleton className="h-3.5 w-full" />
        <Skeleton className="h-3.5 w-5/6" />
        <Skeleton className="h-3.5 w-3/5" />
        <Skeleton className="mt-6 h-24 w-full" />
      </div>
      {aside && (
        <div className="flex w-60 shrink-0 flex-col gap-3">
          {Array.from({ length: 5 }, (_, i) => (
            <Skeleton key={i} className="h-4 w-full" />
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * 加载失败 / 找不到：一句原因 + 「重试」。message 不给就用通用的「加载失败」。
 * 给了 title 就是 Multica 详情页那种整页状态（警告图标 + 标题 + 原因）；children 是「返回列表」这类额外按钮。
 */
export function LoadFailed({
  title,
  message,
  onRetry,
  children,
  className,
}: {
  title?: string;
  message?: string;
  onRetry?: () => void;
  children?: ReactNode;
  className?: string;
}) {
  const { t } = useTranslation('team');
  return (
    <div role="alert" className={cn('flex flex-col items-center justify-center gap-3 p-10 text-sm text-[var(--text-secondary)]', className)}>
      {title && (
        <>
          <TriangleAlert size={28} className="text-[var(--text-tertiary)]" aria-hidden />
          <span className="text-base font-medium text-[var(--text-primary)]">{title}</span>
        </>
      )}
      <span>{message ?? t('state.loadFailed')}</span>
      {(onRetry || children) && (
        <div className="flex items-center gap-2">
          {onRetry && (
            <Button size="sm" compact tone="quiet" onClick={onRetry}>
              <RotateCcw size={12} />
              {t('state.retry')}
            </Button>
          )}
          {children}
        </div>
      )}
    </div>
  );
}
