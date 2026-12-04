/**
 * AI 起草的示例（照 Multica Agent Builder 的三条示例）：点一下就把这句话交给 AI。
 * 新建数字员工的对话栏还没有对话时放一份，一条一行、整行可点。
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { CornerDownLeft } from 'lucide-react';

const EXAMPLE_KEYS = ['review', 'research', 'assistant'] as const;

export function DraftExamples({
  onPick,
  disabled,
}: {
  onPick: (text: string) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation('teamEmployees');
  return (
    <div className="flex flex-col gap-1.5" aria-label={t('create.examples.title')} role="group">
      {EXAMPLE_KEYS.map((key) => {
        const text = t(`create.examples.${key}`);
        return (
          <button
            key={key}
            type="button"
            disabled={disabled}
            onClick={() => onPick(text)}
            className="flex w-full items-center gap-2 rounded-[10px] border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)] px-3 py-2 text-left text-13 text-[var(--text-primary)] transition-colors enabled:hover:border-[var(--text-tertiary)] disabled:opacity-60"
          >
            <span className="min-w-0 flex-1 truncate">{text}</span>
            <CornerDownLeft size={13} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden />
          </button>
        );
      })}
    </div>
  );
}

/** 等待中的已用秒数；不等待时归零 */
export function useElapsedSeconds(active: boolean): number {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    setSeconds(0);
    if (!active) return;
    const started = Date.now();
    const timer = setInterval(() => setSeconds(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return seconds;
}
