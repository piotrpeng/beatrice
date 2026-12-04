/**
 * 头像编辑入口（全项目共用，照 Multica AvatarUploadControl）：头像本身就是按钮，点开弹层。
 *
 * - 弹层顶部是大预览：鼠标停在（或键盘移到）哪一项上就预览哪一项，点击才选中，所以挑之前能看清。
 * - 可选的内容按身份给：数字员工有头像库（`library`，按系列分页签），团队空间有表情和 1～2 个字（`emojis`），
 *   人只能上传。
 * - 「上传图片」在这里裁剪成和头像同形的 256px 图，交出 data URL。
 */
import { Camera, ImagePlus, RotateCcw } from 'lucide-react';
import { useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/lib/utils';

import { AVATAR_SIZE_PX, AvatarFace, avatarRadius, type AvatarKind, type AvatarSize } from './Avatar';
import { AvatarCropDialog } from './AvatarCropDialog';
import { AVATAR_PRESETS, AVATAR_SERIES, presetLabel, presetOf, presetValue } from './library';

const PREVIEW_PX = 88;
const CELL_PX = 40;
const EMOJI_TAB = 'emoji';

/** 表情 / 文字最多 2 个字（按字素算，emoji 不会被切开） */
const shortText = (v: string) => Array.from(v.trim()).slice(0, 2).join('');

/** 还没选头像：中性占位，只露一个图标，不画任何预设 */
function PendingFace({ px }: { px: number }) {
  return (
    <span
      aria-hidden
      className="flex shrink-0 items-center justify-center bg-[var(--surface-chip)] text-[var(--text-placeholder)]"
      style={{ width: px, height: px, borderRadius: avatarRadius(px) }}
    >
      <ImagePlus size={Math.round(px * 0.45)} strokeWidth={1.6} />
    </span>
  );
}

export function AvatarControl({
  kind,
  name,
  value,
  onChange,
  library,
  emojis,
  onReset,
  size = '2xl',
  disabled,
  ariaLabel,
  placeholder,
  renderDefault,
}: {
  kind: AvatarKind;
  name: string;
  value: string;
  /** 选中的预设（`preset:…`）、表情 / 文字，或裁剪完的图（data URL） */
  onChange?: (value: string) => void;
  /** 显示头像库（只给数字员工） */
  library?: boolean;
  /** 显示表情页签和文字输入（团队空间） */
  emojis?: readonly string[];
  /** 「恢复默认」；有值时才出现 */
  onReset?: () => void;
  size?: AvatarSize;
  disabled?: boolean;
  ariaLabel?: string;
  /** 还没选头像时显示中性占位，不画兜底图（新建数字员工用） */
  placeholder?: boolean;
  /** 用当前成员画未设置头像的预览。 */
  renderDefault?: (px: number) => ReactNode;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [hover, setHover] = useState<string | null>(null);
  const [tab, setTab] = useState(EMOJI_TAB);
  const [text, setText] = useState('');
  const [cropping, setCropping] = useState<File | null>(null);
  const [error, setError] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);

  const tabs = [...(library ? AVATAR_SERIES : []), ...(emojis ? [EMOJI_TAB] : [])];
  const shownValue = hover ?? value;
  const shownPreset = presetOf(shownValue);
  const unset = !!placeholder && !value;
  const shownUnset = !!placeholder && !shownValue;
  const facePx = AVATAR_SIZE_PX[size];
  const radius = avatarRadius(facePx);
  const cellRadius = avatarRadius(CELL_PX);
  const renderFace = (avatar: string, px: number) =>
    (avatar ? null : renderDefault?.(px)) ?? <AvatarFace kind={kind} name={name} avatar={avatar} px={px} />;

  const onOpenChange = (next: boolean) => {
    setOpen(next);
    if (next) {
      setHover(null);
      setTab(presetOf(value)?.series ?? tabs[0] ?? EMOJI_TAB);
      setText(emojis && value && !emojis.includes(value) && !/^(data:|https?:)/.test(value) ? value : '');
    }
  };
  const choose = (next: string) => {
    onChange?.(next);
    setOpen(false);
  };
  const upload = () => {
    setOpen(false);
    setError('');
    fileRef.current?.click();
  };

  const cell = (key: string, cellValue: string, label: string, face: ReactNode) => (
    <button
      key={key}
      type="button"
      aria-label={label}
      aria-pressed={value === cellValue}
      onMouseEnter={() => setHover(cellValue)}
      onFocus={() => setHover(cellValue)}
      onBlur={() => setHover(null)}
      onClick={() => choose(cellValue)}
      className={cn(
        'flex items-center justify-center outline-none ring-offset-2 ring-offset-[var(--surface-elevated)] hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-[var(--text-secondary)]',
        value === cellValue && 'ring-2 ring-[var(--text-primary)]',
      )}
      style={{ width: CELL_PX, height: CELL_PX, borderRadius: cellRadius }}
    >
      {face}
    </button>
  );

  return (
    <div className="flex flex-col items-start gap-1">
      <Popover open={open} onOpenChange={onOpenChange}>
        <PopoverTrigger asChild>
          <button
            type="button"
            disabled={disabled}
            aria-label={ariaLabel ?? t('avatar.change')}
            data-avatar-control
            className="group relative inline-flex shrink-0 outline-none focus-visible:ring-2 focus-visible:ring-[var(--text-primary)] disabled:cursor-default"
            style={{ borderRadius: radius }}
          >
            {unset ? <PendingFace px={facePx} /> : renderFace(value, facePx)}
            {!disabled && (
              <span
                aria-hidden
                className="absolute inset-0 flex items-center justify-center bg-black/45 text-white opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100"
                style={{ borderRadius: radius }}
              >
                <Camera size={Math.round(facePx * 0.32)} strokeWidth={1.8} />
              </span>
            )}
          </button>
        </PopoverTrigger>
        <PopoverContent align="start" className="z-[10001] w-[312px] p-0" data-avatar-popover>
          <div className="flex items-center gap-3 p-3">
            {shownUnset ? (
              <PendingFace px={PREVIEW_PX} />
            ) : (
              renderFace(shownValue, PREVIEW_PX)
            )}
            <div className="min-w-0" data-avatar-preview>
              <p className="truncate text-14 font-medium text-[var(--text-primary)]">
                {shownPreset ? presetLabel(shownPreset) : t(shownUnset ? 'avatar.unset' : 'avatar.current')}
              </p>
              {shownPreset && (
                <p className="truncate text-12 text-[var(--text-tertiary)]">{t(`avatar.series.${shownPreset.series}`)}</p>
              )}
            </div>
          </div>
          {tabs.length > 0 && (
            <div className="border-t border-[var(--border-default)]">
              <div role="tablist" aria-label={t('avatar.library')} className="flex gap-1 px-3 pt-2">
                {tabs.map((s) => (
                  <button
                    key={s}
                    type="button"
                    role="tab"
                    aria-selected={tab === s}
                    onClick={() => setTab(s)}
                    className={cn(
                      'rounded-md px-2 py-1 text-12 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]',
                      tab === s && 'bg-[var(--surface-chip)] font-medium text-[var(--text-primary)]',
                    )}
                  >
                    {s === EMOJI_TAB ? t('avatar.emoji') : t(`avatar.series.${s}`)}
                  </button>
                ))}
              </div>
              <div role="tabpanel" className="grid grid-cols-6 gap-1.5 p-3" onMouseLeave={() => setHover(null)}>
                {tab === EMOJI_TAB
                  ? emojis?.map((e) => cell(e, e, e, <span className="text-18">{e}</span>))
                  : AVATAR_PRESETS.filter((p) => p.series === tab).map((p) =>
                      cell(p.key, presetValue(p), presetLabel(p), <AvatarFace kind={kind} name="" avatar={presetValue(p)} px={CELL_PX} />),
                    )}
              </div>
              {emojis && tab === EMOJI_TAB && (
                <div className="px-3 pb-3">
                  <input
                    type="text"
                    value={text}
                    placeholder={t('avatar.text')}
                    aria-label={t('avatar.text')}
                    onChange={(e) => {
                      setText(e.target.value);
                      setHover(shortText(e.target.value) || null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key !== 'Enter' || e.nativeEvent.isComposing || !shortText(text)) return;
                      choose(shortText(text));
                    }}
                    className="h-8 w-full rounded-md border border-[var(--border-default)] bg-transparent px-2 text-13 text-[var(--text-primary)] outline-none focus:ring-2 focus:ring-[var(--focus-ring-soft)]"
                  />
                </div>
              )}
            </div>
          )}
          <div className="border-t border-[var(--border-default)] p-1.5">
            <button
              type="button"
              onClick={upload}
              className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-13 text-[var(--text-primary)] hover:bg-[var(--surface-hover)]"
            >
              <ImagePlus size={15} className="shrink-0 text-[var(--text-secondary)]" />
              {t('avatar.upload')}
            </button>
            {onReset && value && (
              <button
                type="button"
                onClick={() => {
                  setOpen(false);
                  onReset();
                }}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-13 text-[var(--text-primary)] hover:bg-[var(--surface-hover)]"
              >
                <RotateCcw size={15} className="shrink-0 text-[var(--text-secondary)]" />
                {t('avatar.reset')}
              </button>
            )}
          </div>
        </PopoverContent>
      </Popover>
      <input
        ref={fileRef}
        type="file"
        accept="image/*"
        className="hidden"
        data-testid="avatar-file"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = '';
          if (!file) return;
          if (!file.type.startsWith('image/')) return setError(t('avatar.notImage'));
          setCropping(file);
        }}
      />
      <AvatarCropDialog
        file={cropping}
        onCancel={() => setCropping(null)}
        onConfirm={(dataUrl) => {
          setCropping(null);
          onChange?.(dataUrl);
        }}
      />
      {error && <span className="text-12 text-[var(--error-fg)]">{error}</span>}
    </div>
  );
}
