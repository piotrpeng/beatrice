/**
 * 新建团队空间的表单（照 Multica 新建工作区）：名称、URL slug（按名称生成、可改、建后不可改）、
 * 任务前缀（按 slug 推导、可改）。状态和提交在 `useSpaceDraft`，字段在 `SpaceFields`。
 * URL 和任务前缀平时收成名称下面一行小字，点「修改」、或它俩有报错 / URL 需要确认时才展开成输入框。
 */
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';

import { decodeTeamError, teamApi } from '../api';
import type { TeamSpace } from '../useTeamSpaces';
import { MAX_SLUG, SLUG_RE, nameToSlug, normalizePrefix, prefixFromSlug, slugDropsChars, spaceErrorText } from './spaceForm';

export function useSpaceDraft() {
  const { t, i18n } = useTranslation('teamSpaces');
  const [name, setNameRaw] = useState('');
  const [slug, setSlugRaw] = useState('');
  const [prefix, setPrefixRaw] = useState('');
  const slugTouched = useRef(false);
  const prefixTouched = useRef(false);
  const [slugServerError, setSlugServerError] = useState('');
  const [prefixServerError, setPrefixServerError] = useState('');
  const [formError, setFormError] = useState('');

  const applySlug = (value: string) => {
    setSlugRaw(value);
    setSlugServerError('');
    if (!prefixTouched.current) setPrefixRaw(prefixFromSlug(value));
  };
  const slugError = slug && !SLUG_RE.test(slug) ? t('errors.team_slug_invalid') : slugServerError;

  /** 建空间：URL、前缀相关的报错挂在对应字段下，其余的放 formError；失败返回 null */
  const create = async (): Promise<TeamSpace | null> => {
    setFormError('');
    try {
      return await teamApi.post<TeamSpace>('/team/v1/spaces', { name: name.trim(), slug, issue_prefix: prefix });
    } catch (error) {
      const code = decodeTeamError(error).code;
      const text = spaceErrorText(t, error);
      if (code.startsWith('team_slug_')) setSlugServerError(text);
      else if (code === 'team_prefix_invalid') setPrefixServerError(text);
      else setFormError(text);
      return null;
    }
  };

  return {
    name,
    slug,
    prefix,
    slugError,
    prefixError: prefixServerError,
    formError,
    // 自动生成的 URL 丢掉了名称里转不成拼音的字符（表情、日文假名），没手改过就提醒用户确认；中文名转拼音不算丢
    slugNeedsReview: !slugTouched.current && slugDropsChars(name, i18n.language),
    valid: name.trim() !== '' && slug !== '' && !slugError && prefix !== '',
    setName: (value: string) => {
      setNameRaw(value);
      if (!slugTouched.current) applySlug(nameToSlug(value, i18n.language));
    },
    setSlug: (value: string) => {
      slugTouched.current = true;
      applySlug(value.trim().toLowerCase());
    },
    setPrefix: (value: string) => {
      prefixTouched.current = true;
      setPrefixServerError('');
      setPrefixRaw(normalizePrefix(value));
    },
    create,
  };
}

export type SpaceDraft = ReturnType<typeof useSpaceDraft>;

/** `hideLabel`：外面已经有「名称」标题时，名称框的标签只留给读屏 */
export function SpaceFields({ draft, disabled, hideLabel }: { draft: SpaceDraft; disabled?: boolean; hideLabel?: boolean }) {
  const { t } = useTranslation('teamSpaces');
  const [editing, setEditing] = useState(false);
  // 展开过就不再收起：URL 需要确认时自动展开，用户一改提示就消失，不能在打字时把输入框收掉
  const opened = useRef(false);
  opened.current ||= editing || !!draft.slugError || !!draft.prefixError || draft.slugNeedsReview;
  const open = opened.current;
  return (
    <>
      <FormField
        label={t('create.name')}
        hideLabel={hideLabel}
        hint={
          open ? undefined : (
            <span className="flex items-center gap-2">
              <span className="min-w-0 truncate">
                {draft.slug ? t('create.address', { slug: draft.slug, prefix: draft.prefix }) : t('create.addressAuto')}
              </span>
              {!disabled && (
                <button
                  type="button"
                  className="shrink-0 font-medium text-[var(--text-primary)] hover:underline"
                  onClick={() => setEditing(true)}
                >
                  {t('create.editAddress')}
                </button>
              )}
            </span>
          )
        }
      >
        {(control) => (
          <Input
            {...control}
            autoFocus
            value={draft.name}
            maxLength={128}
            disabled={disabled}
            placeholder={t('create.namePlaceholder')}
            onChange={draft.setName}
          />
        )}
      </FormField>
      {open && (
        <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_10rem]">
          <FormField
            label={t('create.slug')}
            hint={
              draft.slugNeedsReview ? <span className="text-[var(--warning-fg)]">{t('create.slugNeedsReview')}</span> : t('create.slugHint')
            }
            error={draft.slugError || undefined}
          >
            {(control) => (
              <div className="relative">
                {/* 固定前缀提示这是地址的一段（照 Multica 的 host/ 前缀） */}
                <span
                  aria-hidden
                  className="pointer-events-none absolute inset-y-0 left-[var(--space-input-lg)] z-[1] flex items-center text-14 text-[var(--text-tertiary)]"
                >
                  team/
                </span>
                <Input
                  {...control}
                  inputClassName="pl-[calc(var(--space-input-lg)+5.5ch)]"
                  value={draft.slug}
                  maxLength={MAX_SLUG}
                  disabled={disabled}
                  placeholder="my-team"
                  onChange={draft.setSlug}
                />
              </div>
            )}
          </FormField>
          <FormField
            label={t('create.prefix')}
            hint={draft.prefix ? t('create.prefixHint', { prefix: draft.prefix }) : t('create.prefixRule')}
            error={draft.prefixError || undefined}
          >
            {(control) => (
              <Input {...control} value={draft.prefix} disabled={disabled} placeholder="ACME" onChange={draft.setPrefix} />
            )}
          </FormField>
        </div>
      )}
    </>
  );
}
