/**
 * AI 起草的对话栏（照 Multica Agent Builder 的左栏）：新建数字员工时一直在，右边是表单。
 * 还没有对话时，发出第一句就生成第一版草稿；之后接着和 AI 聊，它每轮只改它认为该改的几项，右边表单实时变；
 * 表单里手改过的内容下一句会一起带给它。「丢弃草稿」删掉这段对话和草稿，只在已经开出对话后才有。
 * 发出去的话先显示在对话里，等待时写已用秒数；等的时候发送变「停止」，停了或失败，那句话回到输入框。
 * 还没有对话时，中间放一句引导、prelude（没建完的草稿）和三条示例，点一下就发。
 * 栏头和右边表单栏的栏头同高；输入框是一张卡片，发送 / 停止是右下角的图标按钮。
 */
import { ArrowUp, Sparkles, Square, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';

import { DraftExamples, useElapsedSeconds } from './DraftExamples';
import type { DraftMessage } from './types';

export function DraftChat({
  messages,
  sending,
  pending,
  error,
  onSend,
  onStop,
  onDiscard,
  prelude,
}: {
  messages: DraftMessage[];
  sending: boolean;
  /** 正在等回复的那句话（还没进对话记录，先显示出来） */
  pending: string;
  /** 上一句发送失败的原因；输入框里的字没清，改改可以重发 */
  error: string;
  /** 返回 false 表示失败或被停止：那句话放回输入框 */
  onSend: (text: string) => Promise<boolean>;
  onStop: () => void;
  /** 没有对话时不给（没有可丢的） */
  onDiscard?: () => void;
  /** 没有对话时放在示例上面 */
  prelude?: ReactNode;
}) {
  const { t } = useTranslation('teamEmployees');
  const [text, setText] = useState('');
  const end = useRef<HTMLDivElement>(null);
  const elapsed = useElapsedSeconds(sending);
  useEffect(() => end.current?.scrollIntoView?.({ block: 'end' }), [messages.length, sending]);

  const send = async (example?: string) => {
    const value = (example ?? text).trim();
    if (!value || sending) return;
    if (example === undefined) setText('');
    // 等的时候又敲了新的就不覆盖
    if (!(await onSend(value))) setText((current) => current || value);
  };

  return (
    <aside
      aria-label={t('create.chat.title')}
      className="flex h-full min-h-0 w-[380px] shrink-0 flex-col border-r border-[var(--settings-theme-card-border)] bg-[var(--surface-hover)]"
    >
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-[var(--settings-theme-card-border)] px-4">
        <Sparkles size={15} className="shrink-0 text-[var(--text-secondary)]" />
        <span className="min-w-0 flex-1 truncate text-14 font-semibold text-[var(--settings-section-title)]">
          {messages.length ? t('create.chat.title') : t('create.ai')}
        </span>
        {onDiscard && (
          <Button variant="secondary" tone="quiet" size="xs" onClick={onDiscard} disabled={sending}>
            <Trash2 size={13} />
            {t('create.chat.discard')}
          </Button>
        )}
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-auto p-4" role="log" aria-live="polite">
        {messages.map((m, i) =>
          m.role === 'user' ? (
            <p
              key={i}
              className="max-w-[85%] self-end whitespace-pre-wrap break-words rounded-xl rounded-br-sm border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)] px-3 py-2 text-13 leading-relaxed text-[var(--text-primary)]"
            >
              {m.text}
            </p>
          ) : (
            <div key={i} className="flex gap-2">
              <span className="mt-0.5 flex size-[22px] shrink-0 items-center justify-center rounded-md bg-[var(--surface-chip)] text-[var(--text-secondary)]" aria-hidden>
                <Sparkles size={12} />
              </span>
              <p className="min-w-0 whitespace-pre-wrap break-words text-13 leading-relaxed text-[var(--text-primary)]">{m.text}</p>
            </div>
          ),
        )}
        {messages.length === 0 && !sending && (
          <div className="my-auto flex flex-col gap-4">
            <span className="flex size-10 items-center justify-center rounded-[10px] bg-[var(--surface-chip)] text-[var(--text-secondary)]" aria-hidden>
              <Sparkles size={18} />
            </span>
            <h3 className="text-16 font-semibold text-[var(--text-primary)]">{t('create.chat.emptyTitle')}</h3>
            {prelude}
            <DraftExamples onPick={(example) => void send(example)} />
          </div>
        )}
        {sending && pending && (
          <p className="max-w-[85%] self-end whitespace-pre-wrap break-words rounded-xl rounded-br-sm border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)] px-3 py-2 text-13 leading-relaxed text-[var(--text-primary)]">
            {pending}
          </p>
        )}
        {sending && (
          <p className="pl-[30px] text-12 text-[var(--text-secondary)]">
            {t('create.chat.thinking')}
            {elapsed > 0 && ` ${t('create.elapsed', { seconds: elapsed })}`}
          </p>
        )}
        <div ref={end} />
      </div>
      <div className="shrink-0 px-3 pb-3">
        {error && (
          <p role="alert" className="mb-1.5 text-12 text-[var(--error-fg)]">
            {error}
          </p>
        )}
        <div className="rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)] py-2.5 pl-3 pr-2.5 focus-within:border-[var(--text-tertiary)]">
          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={3}
            maxLength={2000}
            aria-label={t('create.chat.input')}
            placeholder={messages.length ? t('create.chat.placeholder') : t('create.aiPlaceholder')}
            className="block w-full resize-none bg-transparent text-13 leading-relaxed text-[var(--text-primary)] outline-none placeholder:text-[var(--text-placeholder)]"
            style={{ userSelect: 'text', WebkitUserSelect: 'text' }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void send();
              }
            }}
          />
          <div className="mt-1.5 flex justify-end">
            {sending ? (
              <Button variant="secondary" size="xs" className="size-7 px-0" aria-label={t('create.stop')} title={t('create.stop')} onClick={onStop}>
                <Square size={12} />
              </Button>
            ) : (
              <Button
                variant="cta"
                size="xs"
                className="size-7 px-0"
                aria-label={t('create.chat.send')}
                title={t('create.chat.send')}
                onClick={() => void send()}
                disabled={!text.trim()}
              >
                <ArrowUp size={15} />
              </Button>
            )}
          </div>
        </div>
      </div>
    </aside>
  );
}
