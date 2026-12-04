/**
 * 数字员工详情「能力 → Skill」（照 Solo 的 Skill 页：一个列表）：团队空间分配给它的 skill 和它工位里自己装的
 * （~/.claude/skills、~/.codex/skills、~/.agents/skills，Server 扫出来，`team-*` 不算）合在一起。
 * 团队空间来的标「团队空间」，可以停用、卸载、点进详情；它自己装的标「它自己装的」，只能停用（从下一次运行起对它隐藏）。
 * 能不能改看 `canManage`（数字员工所有者、空间 owner/admin，即员工视图的 can_manage）。
 * 「添加 Skill」弹窗只列团队空间里还没挂的；左下角「新建 Skill」打开团队 Skills 页同一个新建弹窗，
 * 建好的存进团队空间并直接挂给这名员工，取消则回到挂 Skill 弹窗（ADR-0032）。
 *
 *   <EmployeeSkillsTab spaceId={spaceId} employeeId={employee.id} employeeName={employee.name} canManage={employee.can_manage} />
 */
import { EmployeeTabHeader } from '../employees/EmployeeTabHeader';
import * as Dialog from '@radix-ui/react-dialog';
import { Plus, X } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { teamApi } from '../api';
import { CAPABILITY_LIST_CLASS, CAPABILITY_ROW_CLASS, CapabilityEmpty, Chip } from '../employees/CapabilityList';
import { teamPath } from '../nav';
import { teamQueryClient } from '../query/client';
import { employeeSkillsOptions, localSkillsOptions, skillKeys, skillListOptions } from '../query/pageQueries';
import { useTeamQuery } from '../query/useTeamQuery';
import { CreateSkillDialog } from './CreateSkillDialog';
import {
  filterSkills,
  originKey,
  skillErrorText,
  type EmployeeSkill,
  type LocalSkill,
} from './skills';

export function EmployeeSkillsTab({ spaceId, employeeId, employeeName, canManage }: {
  spaceId: string;
  employeeId: string;
  employeeName: string;
  canManage: boolean;
}) {
  const { t } = useTranslation('teamSkills');
  const navigate = useNavigate();
  const id = encodeURIComponent(employeeId);
  const base = `/team/v1/employees/${id}/skills`;
  const assigned = useTeamQuery<EmployeeSkill[]>(employeeSkillsOptions(spaceId, employeeId), []);
  const local = useTeamQuery<LocalSkill[]>(localSkillsOptions(spaceId, employeeId), []);
  const [adding, setAdding] = useState(false);
  const [creating, setCreating] = useState(false);
  const skills = Array.isArray(assigned.data) ? assigned.data : [];
  const locals = Array.isArray(local.data) ? local.data : [];

  const call = async (fn: () => Promise<EmployeeSkill[]>) => {
    try {
      assigned.setData(await fn());
    } catch (e) {
      toast.error(skillErrorText(t, e));
      assigned.refresh();
    }
  };
  /** 新建弹窗里建好的 skill 已在团队空间，这里挂给这名员工 */
  const attachCreated = async (skillId: string) => {
    setAdding(false);
    try {
      assigned.setData(await teamApi.post<EmployeeSkill[]>(`${base}/add`, { skill_ids: [skillId] }));
      toast.success(t('employeeTab.createdAttached', { name: employeeName }));
    } catch (e) {
      toast.error(skillErrorText(t, e));
      assigned.refresh();
    }
  };
  const setLocalEnabled = async (skill: LocalSkill, enabled: boolean) => {
    local.setData(locals.map((r) => (r.name === skill.name ? { ...r, disabled: !enabled } : r)));
    try {
      await teamApi.put(`/team/v1/employees/${id}/runtime-skills/enabled`, { name: skill.name, enabled });
    } catch (e) {
      toast.error(skillErrorText(t, e));
      local.refresh();
    }
  };
  const failure = assigned.loadError || local.loadError;
  const loading = assigned.loading || local.loading;

  return (
    <section className="flex flex-col gap-3" aria-label={t('employeeTab.title')}>
      <EmployeeTabHeader title={t('employeeTab.title')}>
        {canManage && (
          <Button size="sm" variant="secondary" compact onClick={() => setAdding(true)}>
            <Plus size={14} />
            {t('employeeTab.add')}
          </Button>
        )}
      </EmployeeTabHeader>
      {failure ? <CapabilityEmpty tone="error">{skillErrorText(t, failure)}</CapabilityEmpty> : null}
      {!failure && !loading && skills.length + locals.length === 0 && <CapabilityEmpty>{t('employeeTab.empty')}</CapabilityEmpty>}
      {skills.length + locals.length > 0 && (
        <ul className={CAPABILITY_LIST_CLASS}>
          {skills.map((s) => (
            <li key={s.id} className={CAPABILITY_ROW_CLASS}>
              <button type="button" className="min-w-0 flex-1 text-left"
                onClick={() => navigate(teamPath(spaceId, `skills/${encodeURIComponent(s.id)}`))}>
                <div className="truncate text-13 font-medium text-[var(--text-primary)] hover:underline">{s.name}</div>
                <div className="truncate text-12 text-[var(--text-secondary)]">{s.description || t(originKey(s.origin))}</div>
              </button>
              <Chip>{t('employeeTab.fromSpace')}</Chip>
              <Switch checked={s.enabled} disabled={!canManage} aria-label={t('employeeTab.enabled', { name: s.name })}
                onCheckedChange={(enabled) => void call(() =>
                  teamApi.put<EmployeeSkill[]>(`${base}/${encodeURIComponent(s.id)}/enabled`, { enabled }))} />
              <span className="w-6 shrink-0">
                {canManage && (
                  <Button size="xxs" variant="secondary" tone="quiet" compact aria-label={t('employeeTab.remove', { name: s.name })}
                    onClick={() => void call(() => teamApi.del<EmployeeSkill[]>(`${base}/${encodeURIComponent(s.id)}`))}>
                    <X size={13} />
                  </Button>
                )}
              </span>
            </li>
          ))}
          {locals.map((s) => (
            <li key={s.path} className={CAPABILITY_ROW_CLASS}>
              <div className="min-w-0 flex-1" title={s.path}>
                <div className="truncate text-13 font-medium">{s.name}</div>
                <div className={cn('truncate text-12 text-[var(--text-secondary)]', !s.description && 'font-mono text-11')}>
                  {s.description || s.path}
                </div>
              </div>
              <Chip>{t('employeeTab.selfInstalled')}</Chip>
              <Switch checked={!s.disabled} disabled={!canManage} aria-label={t('employeeTab.localEnabled', { name: s.name })}
                onCheckedChange={(enabled) => void setLocalEnabled(s, enabled)} />
              <span className="w-6 shrink-0" />
            </li>
          ))}
        </ul>
      )}
      {adding && (
        <AddSkillsDialog spaceId={spaceId} employeeName={employeeName} attached={new Set(skills.map((s) => s.id))}
          onClose={() => setAdding(false)}
          onCreate={() => { setAdding(false); setCreating(true); }}
          onAdd={(ids) => call(() => teamApi.post<EmployeeSkill[]>(`${base}/add`, { skill_ids: ids }))} />
      )}
      {/* 关掉（取消、或一次复制了多个）回到挂 Skill 弹窗；建好一个时 onCreated 紧随其后把它挂上并关掉 */}
      <CreateSkillDialog open={creating} spaceId={spaceId}
        onOpenChange={(open) => {
          setCreating(open);
          if (open) return;
          void teamQueryClient.invalidateQueries({ queryKey: skillKeys.list(spaceId) });
          setAdding(true);
        }}
        onCreated={(skill) => void attachCreated(skill.id)} />
    </section>
  );
}

function AddSkillsDialog({ spaceId, employeeName, attached, onClose, onCreate, onAdd }: {
  spaceId: string;
  employeeName: string;
  attached: Set<string>;
  onClose: () => void;
  onCreate: () => void;
  onAdd: (ids: string[]) => Promise<void>;
}) {
  const { t } = useTranslation('teamSkills');
  const { data } = useQuery(skillListOptions(spaceId), teamQueryClient);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState('');
  const options = (Array.isArray(data) ? data : []).filter((s) => !attached.has(s.id));
  const shown = filterSkills(options, query);
  const toggle = (id: string) => setPicked((prev) => {
    const next = new Set(prev);
    if (!next.delete(id)) next.add(id);
    return next;
  });

  return (
    <Dialog.Root open onOpenChange={(open) => !open && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          className="modal-panel fixed inset-0 z-[10000] m-auto h-fit w-[440px] max-w-[calc(100vw-32px)] p-5"
          style={WINDOW_NO_DRAG_STYLE}
          aria-describedby={undefined}
        >
          <Dialog.Title className="text-lg font-medium">{t('employeeTab.addTitle', { name: employeeName })}</Dialog.Title>
          {options.length === 0 ? (
            <p className="mt-4 rounded-xl border border-dashed border-[var(--settings-theme-card-border)] px-4 py-5 text-13 text-[var(--text-secondary)]">
              {t('employeeTab.noneLeft')}
            </p>
          ) : (
            <>
            <Input size="sm" className="mt-4" value={query} onChange={setQuery}
              placeholder={t('employeeTab.search')} aria-label={t('employeeTab.search')} />
            <ul className="mt-2 max-h-72 overflow-auto rounded-lg border border-[var(--border-default)]">
              {shown.map((s) => (
                <li key={s.id}>
                  <label className="flex cursor-pointer items-start gap-2 px-3 py-2 hover:bg-[var(--surface-hover)]">
                    <input type="checkbox" className="mt-1" checked={picked.has(s.id)} onChange={() => toggle(s.id)} />
                    <span className="min-w-0">
                      <span className="block text-13 font-medium">{s.name}</span>
                      {s.description && <span className="block truncate text-12 text-muted-foreground">{s.description}</span>}
                    </span>
                  </label>
                </li>
              ))}
              {shown.length === 0 && <li className="px-3 py-4 text-center text-13 text-muted-foreground">{t('employeeTab.noMatch')}</li>}
            </ul>
            </>
          )}
          <div className="mt-4 flex items-center gap-2">
            <Button variant="secondary" tone="quiet" onClick={onCreate}>
              <Plus size={14} />
              {t('new')}
            </Button>
            <span className="flex-1" />
            <Button variant="secondary" onClick={onClose}>{t('common.cancel')}</Button>
            <Button variant="primary" disabled={picked.size === 0} loading={busy} onClick={() => void (async () => {
              setBusy(true);
              await onAdd([...picked]);
              onClose();
            })()}>
              {t('employeeTab.addSubmit', { count: picked.size })}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
