/**
 * 开场建议（照 Multica conversation-starter-list）：对话空状态和员工设置里的「新对话预览」用同一套取舍和同一个组件，
 * 预览就是新对话真正显示的样子。员工没配（或没有一条标题、提示词都写全的）时显示三条内置默认建议。
 */
import { MessageSquareText } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { Starter } from '../employees/types';
import { FALLBACK_STARTERS } from './model';

export function useShownStarters(configured: Starter[] | undefined): { starters: Starter[]; isFallback: boolean } {
  const { t } = useTranslation('teamChat');
  const complete = (configured ?? []).filter((s) => s.label.trim() && s.prompt.trim()).slice(0, 3);
  return complete.length
    ? { starters: complete, isFallback: false }
    : { starters: FALLBACK_STARTERS.map((k) => ({ label: t(`starters.${k}.label`), prompt: t(`starters.${k}.prompt`) })), isFallback: true };
}

const ROW_CLASS = 'inline-flex h-[38px] max-w-full items-center gap-2.5 rounded-full px-3 text-14 text-[var(--text-secondary)]';

/** 不给 `onPick` 就是只看的预览（设置页里不能多一个「发送」入口） */
export function StarterList({ starters, onPick }: { starters: Starter[]; onPick?: (prompt: string) => void }) {
  const row = (s: Starter) => (
    <>
      <MessageSquareText size={16} strokeWidth={2} className="shrink-0" />
      <span className="min-w-0 truncate">{s.label}</span>
    </>
  );
  return (
    <div className="flex flex-col items-start gap-px" aria-hidden={onPick ? undefined : true}>
      {starters.map((s, i) =>
        onPick ? (
          <button
            key={i}
            type="button"
            title={s.prompt}
            className={`${ROW_CLASS} transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]`}
            onClick={() => onPick(s.prompt)}
          >
            {row(s)}
          </button>
        ) : (
          <div key={i} className={ROW_CLASS}>
            {row(s)}
          </div>
        ),
      )}
    </div>
  );
}
