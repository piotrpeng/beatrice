/**
 * 对话输入框的 `/` 技能选择（照 Multica chat-input 的 slash 菜单）：只列这个员工启用着的技能，打字过滤（名称 / 说明 / 拼音），
 * 上下选、Enter / Tab 选中、Esc 关；选中把 `/词` 换成 `[/名字](slash://skill/<id>)` 的 chip，员工那边的提示词会点名这个技能。
 *
 *   const slash = useSkillSlash({ editor: picker.editor, skills: employee.skills, placement });
 *   <CommentEditor onTrigger={(t) => { picker.onTrigger(t); slash.onTrigger(t); }} onKeyDown={(e) => picker.onKeyDown(e) || slash.onKeyDown(e)} />
 *   {slash.popup}
 */
import { Sparkles } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';

import type { CommentEditorHandle, ComposerTrigger } from '../comments/CommentEditor';
import { scrollPickerRowIntoView } from '../components/pickerKeys';
import { filterSkills } from '../skills/skills';
import { isImeComposing } from '../issues/detail/mentionOptions';
import { mentionMarkdown } from '../issues/mentions';

/** 斜杠菜单只用到这几项；数字员工详情（employees/types）和技能页（skills）的技能对象都满足 */
type SlashSkill = { id: string; name: string; description: string; enabled: boolean };

export function useSkillSlash({
  editor,
  skills,
  placement = 'above',
}: {
  editor: RefObject<CommentEditorHandle | null>;
  skills: SlashSkill[];
  placement?: 'above' | 'below';
}) {
  const { t } = useTranslation('teamChat');
  const [trigger, setTrigger] = useState<ComposerTrigger | null>(null);
  const [active, setActive] = useState(0);
  const slash = trigger?.char === '/' ? trigger : null;
  const items = useMemo(() => (slash ? filterSkills(skills.filter((s) => s.enabled), slash.query) : []), [slash, skills]);
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => scrollPickerRowIntoView(listRef.current), [active]);

  const insert = (s: SlashSkill) => {
    if (!slash) return;
    editor.current?.replace(slash.from, slash.to, `${mentionMarkdown('skill', s.id, s.name)} `);
  };
  const onTrigger = (next: ComposerTrigger | null) => {
    setTrigger(next);
    setActive(0);
  };
  /** 弹层开着时吃掉上下 / Enter / Tab / Esc；返回 true 表示处理掉了 */
  const onKeyDown = (e: KeyboardEvent): boolean => {
    if (!items.length || isImeComposing(e)) return false;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      setActive((i) => (i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length);
      return true;
    }
    if ((e.key === 'Enter' && !e.metaKey && !e.ctrlKey) || e.key === 'Tab') {
      insert(items[Math.min(active, items.length - 1)]);
      return true;
    }
    if (e.key === 'Escape') {
      setTrigger(null);
      return true;
    }
    return false;
  };

  const popup = items.length ? (
    <div
      ref={listRef}
      role="listbox"
      aria-label={t('slash.label')}
      className={cn(
        'absolute left-2 z-[10001] max-h-72 w-80 max-w-[calc(100%-16px)] overflow-y-auto rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] p-1 shadow-[var(--shadow-menu)]',
        placement === 'above' ? 'bottom-full mb-1' : 'top-full mt-1',
      )}
    >
      <div className="px-2 pb-0.5 pt-1 text-xs text-[var(--text-tertiary)]">{t('slash.group')}</div>
      {items.map((s, i) => (
        <button
          key={s.id}
          type="button"
          role="option"
          aria-selected={i === active}
          title={s.description ? `${s.name} · ${s.description}` : s.name}
          className={cn('flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-sm', i === active && 'bg-[var(--surface-hover)]')}
          onMouseDown={(e) => {
            e.preventDefault();
            insert(s);
          }}
        >
          <Sparkles className="h-4 w-4 shrink-0 text-[var(--text-secondary)]" />
          <span className="max-w-[60%] shrink-0 truncate">/{s.name}</span>
          {s.description && <span className="ml-auto min-w-0 truncate text-xs text-[var(--text-tertiary)]">{s.description}</span>}
        </button>
      ))}
    </div>
  ) : null;

  return { onTrigger, onKeyDown, popup };
}
