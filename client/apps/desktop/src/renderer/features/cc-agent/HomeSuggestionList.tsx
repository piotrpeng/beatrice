// Modified by the Kwork project.
import { Button } from '@/components/ui/button';
import { Fragment, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  BookOpen,
  Bug,
  CalendarCheck,
  Eye,
  FileText,
  FlaskConical,
  FolderGit2,
  Gamepad2,
  GitCommitHorizontal,
  Hammer,
  MessageSquarePlus,
  Newspaper,
  Route,
  Shuffle,
  Sparkles,
  TrendingUp,
  Wallet,
  X,
  type LucideIcon,
} from 'lucide-react';

import { cn } from '@/lib/utils';

import {
  type HomeSuggestionBatchState,
  type HomeSuggestionId,
  homeSuggestionLabelKey,
  homeSuggestionPromptKey,
  isHomeSuggestionsHidden,
  nextHomeSuggestionBatch,
  setHomeSuggestionsHidden,
} from './homeSuggestions';

const ICONS: Record<HomeSuggestionId, LucideIcon> = {
  exploreRepo: BookOpen,
  explainFlow: Route,
  uncommittedChanges: FolderGit2,
  reviewRecentCommits: GitCommitHorizontal,
  fixFailingTests: FlaskConical,
  fixBug: Bug,
  buildFeature: Hammer,
  expenseTracker: Wallet,
  kidsGame: Gamepad2,
  initAgentDoc: FileText,
  writeReadme: FileText,
  recentDocs: CalendarCheck,
  morningBrief: Newspaper,
  watchWebpage: Eye,
  stockDigest: TrendingUp,
  sendFeedback: MessageSquarePlus,
  whatCindyCanDo: Sparkles,
};

/** 草稿页输入框下方的任务建议:悬停在输入框里预览完整 prompt,点击填入,不替用户发送。 */
export function HomeSuggestionList({
  narrow,
  onSelect,
  onPreviewChange,
}: {
  narrow: boolean;
  onSelect: (id: HomeSuggestionId) => void;
  /** 鼠标悬停某条建议时报告它的 prompt,离开时报告 null。 */
  onPreviewChange?: (prompt: string | null) => void;
}) {
  const { t } = useTranslation();
  const batchSize = narrow ? 2 : 4;
  const [batch, setBatch] = useState<HomeSuggestionBatchState>(() =>
    nextHomeSuggestionBatch(null, batchSize),
  );
  const [hidden, setHidden] = useState(isHomeSuggestionsHidden);
  // 行在悬停中被卸载(隐藏、换批、整块被替换)时收不到 mouseleave,由这里兜底清掉预览。
  const onPreviewChangeRef = useRef(onPreviewChange);
  onPreviewChangeRef.current = onPreviewChange;
  useEffect(() => () => onPreviewChangeRef.current?.(null), []);
  const hoveredRef = useRef<HomeSuggestionId | null>(null);
  const setHovered = (id: HomeSuggestionId | null) => {
    hoveredRef.current = id;
    onPreviewChange?.(id ? t(homeSuggestionPromptKey(id)) : null);
  };
  const descriptionIdPrefix = useId();

  if (batchSize > batch.displayedCount) {
    setBatch({ ...batch, displayedCount: batchSize });
  }
  const visible = batch.ids.slice(0, batchSize);
  // 窄屏裁掉行时收不到可靠的 mouseleave,按可见集合清掉失效的悬停项。
  const visibleKey = visible.join('\n');
  useEffect(() => {
    const hovered = hoveredRef.current;
    if (hovered && !visible.includes(hovered)) setHovered(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- setHovered 每次渲染重建,只在可见集合变化时核对
  }, [visibleKey]);

  if (hidden) return null;

  return (
    <div data-testid="home-suggestions" className="group/sug mt-4 w-full">
      <div className="flex flex-col items-start gap-px">
        {visible.map((id) => {
          const Icon = ICONS[id];
          return (
            <Fragment key={id}>
              <button
                type="button"
                data-testid={`home-suggestion-${id}`}
                // 输入框里的视觉预览对读屏隐藏;点击后实际填入的文字通过描述关联到按钮本身。
                aria-describedby={`${descriptionIdPrefix}-${id}`}
                onClick={() => {
                  setHovered(null);
                  onSelect(id);
                }}
                onMouseEnter={() => setHovered(id)}
                onMouseLeave={() => setHovered(null)}
                className={cn(
                  'inline-flex h-[38px] max-w-full items-center gap-2.5 rounded-full px-3',
                  'text-14 text-[var(--text-secondary)] transition-colors',
                  'hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                )}
              >
                <Icon size={16} strokeWidth={2} className="shrink-0 text-current" />
                <span className="min-w-0 truncate">{t(homeSuggestionLabelKey(id))}</span>
              </button>
              {/* 放在按钮外,只作描述,不并入按钮名称。 */}
              <span id={`${descriptionIdPrefix}-${id}`} className="sr-only">
                {t(homeSuggestionPromptKey(id))}
              </span>
            </Fragment>
          );
        })}
      </div>
      <div className="mt-0.5 flex items-center gap-1.5 pl-1.5">
        <Button
          variant="secondary"
          size="xs"
          compact
          tone="quiet"
          type="button"
          data-testid="home-suggestions-shuffle"
          onClick={() => {
            setHovered(null);
            setBatch((previous) => nextHomeSuggestionBatch(previous, batchSize));
          }}
          className="opacity-0 group-hover/sug:opacity-100 focus-visible:opacity-100"
        >
          <Shuffle size={11} strokeWidth={2} />
          {t('newChat.homeSuggestions.shuffle')}
        </Button>
        <Button
          variant="secondary"
          size="xs"
          compact
          tone="quiet"
          type="button"
          data-testid="home-suggestions-dismiss"
          onClick={() => {
            setHovered(null);
            setHomeSuggestionsHidden(true);
            setHidden(true);
          }}
          className="opacity-0 group-hover/sug:opacity-100 focus-visible:opacity-100"
        >
          <X size={11} strokeWidth={2} />
          {t('newChat.homeSuggestions.dismiss')}
        </Button>
      </div>
    </div>
  );
}
