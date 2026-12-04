// Modified by the Kwork project.
import { useCallback, useEffect, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { SegmentedControl } from '@/components/ui/segmented-control';
import { Slider } from '@/components/ui/slider';
import { CHAT_WIDTH_PERCENT, useChatLayoutPreference } from '@/hooks/useChatLayoutPreference';
import { getChatColumnWidths, STANDARD_CHAT_MESSAGE_WIDTH } from '@/hooks/useProportionalWidth';
import { cn } from '@/lib/utils';

import { appearanceChatSettings } from './AppearanceSection.settings-search';
import { DefaultOverrideControls } from './DefaultOverrideControls';
import { SETTINGS_ROW_HINT_CLASS, SETTINGS_ROW_LABEL_CLASS, SETTINGS_ROW_CLASS, SETTINGS_ROW_DIVIDER_CLASS } from './settingsRowClasses';

function LayoutSettingRow({ id, className, title, hint, trailing }: {
  id: string;
  className?: string;
  title: ReactNode;
  hint?: ReactNode;
  trailing: ReactNode;
}) {
  return (
    <div id={id} className={cn(SETTINGS_ROW_CLASS, 'w-full flex-wrap gap-y-2.5 text-left', className)}>
      <span className="flex min-w-0 flex-[1_1_200px] flex-col">
        <span className={cn(SETTINGS_ROW_LABEL_CLASS, 'min-w-0 leading-[1.5] [overflow-wrap:anywhere]')}>{title}</span>
        {hint && <span className={cn(SETTINGS_ROW_HINT_CLASS, 'mt-1 [text-wrap:pretty]')}>{hint}</span>}
      </span>
      {trailing}
    </div>
  );
}

function ChatLayoutPreview({ width }: { width: number }) {
  // Scale a wide chat pane so the setting remains demonstrable in a small window.
  const paneWidth = 1600;
  const { messageWidth, inputWidth } = getChatColumnWidths(paneWidth, STANDARD_CHAT_MESSAGE_WIDTH, width);
  return (
    <div aria-hidden="true" className="w-24 shrink-0 rounded-xl border border-border bg-content-area py-1">
      <div
        className="mx-auto flex flex-col gap-1"
        style={{ width: `${messageWidth / paneWidth * 100}%` }}
        data-testid="chat-layout-preview-column"
      >
        <div className="relative ml-auto flex w-[30%] min-w-0 max-w-full items-center justify-center rounded-xl border border-[var(--msg-user-border)] bg-[var(--msg-user-bg)] px-1 py-0.5 text-[var(--msg-user-text)]">
          <span className="h-px w-full rounded-full bg-current opacity-25" />
        </div>
        <div className="flex w-full min-w-0 flex-col gap-0.5 text-[var(--msg-assistant-text)]">
          <span className="h-px w-full rounded-full bg-current opacity-20" />
          <span className="h-px w-3/5 rounded-full bg-current opacity-20" />
        </div>
      </div>
      <div
        className="mx-auto mt-1 flex h-3 items-center justify-between rounded-xl border border-[var(--chat-input-border)] bg-[var(--chat-input-bg)] px-1"
        style={{ width: `${inputWidth / paneWidth * 100}%` }}
      >
        <span className="h-px w-1/5 rounded-full bg-[var(--text-tertiary)] opacity-30" />
        <span className="size-1 rounded-full bg-[var(--text-secondary)]" />
      </div>
    </div>
  );
}

export function ChatLayoutSettings() {
  const { t } = useTranslation();
  const { mode, width, savedWidth, setMode, setWidth, preview } = useChatLayoutPreference();
  const layout = appearanceChatSettings.chatLayout;
  const contentWidth = appearanceChatSettings.chatWidth;
  const hintId = `${contentWidth.targetId}-hint`;
  const displayWidth = `${width}%`;

  // Slider restores the initial drag value on cancel. Use the latest saved value afterward.
  const cancelPreview = useCallback(() => queueMicrotask(() => preview(null)), [preview]);
  useEffect(() => {
    window.addEventListener('blur', cancelPreview);
    return () => {
      window.removeEventListener('blur', cancelPreview);
      preview(null);
    };
  }, [cancelPreview, preview]);

  return (
    <>
      <LayoutSettingRow
        id="settings-chat-layout"
        className="cindy-segmented-row"
        title={t(layout.titleKey)}
        trailing={
          <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2">
            <DefaultOverrideControls isCustomized={mode === 'wide'} onReset={() => setMode('standard')} />
            <SegmentedControl
              data-setting-id={layout.id}
              aria-label={t(layout.titleKey)}
              value={mode}
              onValueChange={setMode}
              options={layout.options.map(({ value, labelKey }) => ({ value, label: t(labelKey) }))}
            />
          </div>
        }
      />
      {mode === 'wide' && (
        <>
          <div className={SETTINGS_ROW_DIVIDER_CLASS} />
          <LayoutSettingRow
            id="settings-chat-width"
            title={<span id={`${contentWidth.targetId}-label`}>{t(contentWidth.titleKey)}</span>}
            hint={<span id={hintId}>{t(contentWidth.descriptionKey)}</span>}
            trailing={
              <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-x-3 gap-y-2">
                <DefaultOverrideControls
                  isCustomized={savedWidth !== CHAT_WIDTH_PERCENT.defaultValue}
                  onReset={() => setWidth(CHAT_WIDTH_PERCENT.defaultValue)}
                />
                <div className="flex w-[320px] min-w-0 max-w-full items-center gap-3">
                  <Slider
                    data-setting-id={contentWidth.id}
                    aria-labelledby={`${contentWidth.targetId}-label`}
                    aria-describedby={hintId}
                    aria-valuetext={displayWidth}
                    min={CHAT_WIDTH_PERCENT.min}
                    max={CHAT_WIDTH_PERCENT.max}
                    step={CHAT_WIDTH_PERCENT.step}
                    value={[width]}
                    onValueChange={([value]) => preview(value)}
                    onValueCommit={([value]) => setWidth(value)}
                    onPointerCancel={cancelPreview}
                    onLostPointerCapture={cancelPreview}
                  />
                  <span className="w-10 shrink-0 text-right text-13 tabular-nums text-[var(--settings-section-sublabel)]">{displayWidth}</span>
                  <ChatLayoutPreview width={width} />
                </div>
              </div>
            }
          />
        </>
      )}
    </>
  );
}
