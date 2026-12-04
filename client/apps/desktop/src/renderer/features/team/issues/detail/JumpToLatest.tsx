import { ArrowDown } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';

import { jumpToTimelineComment } from './timelineNav';
import type { TimelineEntry } from '../types';

export function JumpToLatest({ issueId, viewerId, scroller, entries }: {
  issueId: string; viewerId?: string; scroller: HTMLElement | null; entries: TimelineEntry[];
}) {
  const { t } = useTranslation('teamIssues');
  const [away, setAway] = useState(false);
  const [seen, setSeen] = useState<string | null>(null);
  const followingEnd = useRef<number | null>(null);
  const comments = useMemo(() => entries.flatMap((entry) =>
    entry.type === 'comment' && !entry.deleted_at
      ? [{ id: entry.id, authorId: entry.author_id, key: `${entry.created_at} ${entry.id}` }] : []), [entries]);
  const last = comments.at(-1)?.key ?? null;
  useEffect(() => {
    if (!scroller) return;
    const update = () => setAway(scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight > 120);
    const stopFollowing = () => { followingEnd.current = null; };
    const onScroll = () => {
      // 小地图等入口也能定位到历史内容，即使交互发生在滚动容器外。
      if (followingEnd.current !== null && scroller.scrollTop < followingEnd.current &&
          scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight > 1) stopFollowing();
      update();
    };
    const stopOnScrollKey = (event: KeyboardEvent) => {
      if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) stopFollowing();
    };
    update();
    scroller.addEventListener('scroll', onScroll, { passive: true });
    scroller.addEventListener('wheel', stopFollowing, { passive: true });
    scroller.addEventListener('pointerdown', stopFollowing, { passive: true });
    scroller.ownerDocument.addEventListener('keydown', stopOnScrollKey);
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => {
      if (followingEnd.current !== null) {
        scroller.scrollTop = scroller.scrollHeight;
        followingEnd.current = scroller.scrollTop;
      }
      update();
    });
    resize?.observe(scroller);
    if (scroller.firstElementChild) resize?.observe(scroller.firstElementChild);
    return () => {
      resize?.disconnect();
      scroller.removeEventListener('scroll', onScroll);
      scroller.removeEventListener('wheel', stopFollowing);
      scroller.removeEventListener('pointerdown', stopFollowing);
      scroller.ownerDocument.removeEventListener('keydown', stopOnScrollKey);
      stopFollowing();
    };
  }, [scroller]);
  useEffect(() => {
    if (!away || seen === null) setSeen(last);
  }, [away, last, seen]);
  if (!scroller || !away || entries.length === 0) return null;
  const unseen = seen === null ? [] : comments.filter((comment) => comment.key > seen && comment.authorId !== viewerId);
  const fresh = unseen.length;
  return (
    <Button
      type="button"
      size="sm"
      variant="secondary"
      className="absolute bottom-5 right-9 z-30 shadow-sm"
      data-find-ignore
      onClick={() => {
        if (unseen.length) {
          followingEnd.current = null;
          jumpToTimelineComment(issueId, unseen[0].id);
          setSeen(last);
        } else {
          scroller.scrollTop = scroller.scrollHeight;
          followingEnd.current = scroller.scrollTop;
          setSeen(last);
          setAway(false);
        }
      }}
    >
      <ArrowDown size={13} />
      {fresh > 0 ? t('detail.jumpLatestUnread', { count: fresh }) : t('detail.jumpLatest')}
    </Button>
  );
}
