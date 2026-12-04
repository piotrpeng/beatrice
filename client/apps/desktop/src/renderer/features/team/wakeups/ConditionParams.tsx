/**
 * 新建唤醒里「由服务端按任务当前状态判断」的四类条件的参数行（照 Multica wakeup-create 的
 * FieldParams / StageChoice / OtherIssueChoice）：任务字段、子任务完成、关联 PR、其他任务的状态。
 */
import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { SelectField } from '@/components/ui/select';

import { teamApi } from '../api';
import { ActorField, actorOption } from '../components/ActorField';
import { useIssueCatalog } from '../issues/catalog';
import { IssueSearchList } from '../issues/detail/IssueSearchList';
import type { ChildrenResult } from '../issues/detail/useIssueDetail';
import { useStatusLabel } from '../issues/pickers';
import { PROPERTY_CONDITION_TYPES, type DraftField, type OtherIssueState, type WakeupDraft } from './model';

const INPUT = 'h-8 w-full rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2 text-13';

export function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="grid grid-cols-[88px_minmax(0,1fr)] items-center gap-2 text-13">
      <span className="text-[var(--text-secondary)]">{label}</span>
      <div className="flex min-w-0 flex-wrap items-center gap-2">{children}</div>
    </label>
  );
}

type SetDraft = (patch: Partial<WakeupDraft>) => void;

function FieldParams({ draft, set }: { draft: WakeupDraft; set: SetDraft }) {
  const { t } = useTranslation('teamWakeups');
  const catalog = useIssueCatalog();
  const statusLabel = useStatusLabel();
  const properties = catalog.properties.filter(
    (p) => !p.archived_at && (PROPERTY_CONDITION_TYPES as readonly string[]).includes(p.type),
  );
  const property = properties.find((p) => p.id === draft.fieldTarget);
  const assigneeValue = draft.assignee ? `${draft.assignee.type}:${draft.assignee.id}` : '';

  let value: ReactNode;
  if (draft.field === 'status') {
    value = (
      <SelectField
        ariaLabel={t('create.choose_status')}
        className="w-full"
        placeholder={t('create.choose_status')}
        value={draft.fieldTarget}
        onValueChange={(v) => set({ fieldTarget: v })}
        options={catalog.statuses.filter((s) => !s.archived_at).map((s) => ({ value: s.key, label: statusLabel(s) }))}
      />
    );
  } else if (draft.field === 'assignee') {
    value = (
      <ActorField
        ariaLabel={t('create.choose_assignee')}
        placeholder={t('create.choose_assignee')}
        value={assigneeValue}
        onChange={(v) => {
          const [type, id] = v.split(':');
          set({ assignee: id ? { type: type as 'member' | 'employee' | 'squad', id } : null });
        }}
        options={[
          ...catalog.members.map((m) =>
            actorOption('member', m.user_id, m.display_name || m.username, `member:${m.user_id}`, { group: t('create.members') })),
          ...catalog.employees
            .filter((e) => !e.archived_at)
            .map((e) => actorOption('employee', e.id, e.name, `employee:${e.id}`, { group: t('create.agents') })),
          ...catalog.squads
            .filter((q) => !q.archived_at)
            .map((q) => actorOption('squad', q.id, q.name, `squad:${q.id}`, { group: t('create.squads') })),
        ]}
      />
    );
  } else if (draft.field === 'label') {
    value = (
      <SelectField
        ariaLabel={t('create.choose_label')}
        className="w-full"
        placeholder={t('create.choose_label')}
        value={draft.fieldTarget}
        onValueChange={(v) => set({ fieldTarget: v })}
        options={catalog.labels.map((l) => ({ value: l.id, label: l.name }))}
      />
    );
  } else {
    value = (
      <>
        <SelectField
          ariaLabel={t('create.choose_property')}
          className="w-full"
          placeholder={t('create.choose_property')}
          value={draft.fieldTarget}
          onValueChange={(v) => set({ fieldTarget: v, fieldValue: '' })}
          options={properties.map((p) => ({ value: p.id, label: p.name }))}
        />
        {property &&
          (property.type === 'select' || property.type === 'checkbox' ? (
            <SelectField
              ariaLabel={property.name}
              className="w-full"
              placeholder={t('create.value_placeholder')}
              value={draft.fieldValue}
              onValueChange={(v) => set({ fieldValue: v })}
              options={
                property.type === 'select'
                  ? (property.config.options ?? []).map((o) => ({ value: o.id, label: o.name }))
                  : [
                      { value: 'true', label: t('create.checked') },
                      { value: 'false', label: t('create.unchecked') },
                    ]
              }
            />
          ) : (
            <input
              aria-label={property.name}
              className={INPUT}
              placeholder={t('create.value_placeholder')}
              type={property.type === 'number' ? 'number' : property.type === 'date' ? 'date' : 'text'}
              value={draft.fieldValue}
              onChange={(e) => set({ fieldValue: e.target.value })}
            />
          ))}
      </>
    );
  }

  return (
    <>
      <Row label={t('create.field_kind')}>
        <SelectField<DraftField>
          ariaLabel={t('create.field_kind')}
          className="w-full"
          value={draft.field}
          onValueChange={(v) => set({ field: v, fieldTarget: '', fieldValue: '', assignee: null })}
          options={[
            { value: 'status', label: t('create.field_status') },
            { value: 'assignee', label: t('create.field_assignee') },
            { value: 'label', label: t('create.field_label') },
            { value: 'property', label: t('create.field_property') },
          ]}
        />
      </Row>
      <Row label={t('create.field_value')}>{value}</Row>
    </>
  );
}

function ChildrenParams({ issueId, draft, set }: { issueId: string; draft: WakeupDraft; set: SetDraft }) {
  const { t } = useTranslation('teamWakeups');
  const [stages, setStages] = useState<number[]>([]);
  useEffect(() => {
    let alive = true;
    teamApi
      .get<ChildrenResult>(`/team/v1/issues/${encodeURIComponent(issueId)}/children`)
      .then((r) => {
        const found = (r?.groups ?? []).map((g) => g.stage).filter((s): s is number => typeof s === 'number');
        if (alive) setStages([...new Set(found)].sort((a, b) => a - b));
      })
      .catch(() => alive && setStages([]));
    return () => {
      alive = false;
    };
  }, [issueId]);
  return (
    <Row label={t('create.children_scope')}>
      <SelectField
        ariaLabel={t('create.children_scope')}
        className="w-full"
        value={draft.stage === null ? 'all' : String(draft.stage)}
        onValueChange={(v) => set({ stage: v === 'all' ? null : Number(v) })}
        options={[
          { value: 'all', label: t('create.children_all') },
          ...stages.map((s) => ({ value: String(s), label: t('create.children_stage', { stage: s }) })),
        ]}
      />
    </Row>
  );
}

function OtherIssueParams({ issueId, draft, set }: { issueId: string; draft: WakeupDraft; set: SetDraft }) {
  const { t } = useTranslation('teamWakeups');
  const catalog = useIssueCatalog();
  const [picking, setPicking] = useState(false);
  return (
    <>
      <div className="grid grid-cols-[88px_minmax(0,1fr)] items-center gap-2 text-13">
        <span className="text-[var(--text-secondary)]">{t('create.other_issue')}</span>
        <div className="flex min-w-0 flex-col gap-1">
          <button
            type="button"
            aria-expanded={picking}
            className={`${INPUT} truncate text-left ${draft.otherIssue ? '' : 'text-[var(--text-tertiary)]'}`}
            onClick={() => setPicking((v) => !v)}
          >
            {draft.otherIssue?.identifier ?? t('create.choose_issue')}
          </button>
          {picking && (
            <IssueSearchList
              spaceId={catalog.spaceId}
              excludeIds={[issueId]}
              onPick={(issue) => {
                set({ otherIssue: { id: issue.id, identifier: issue.identifier } });
                setPicking(false);
              }}
            />
          )}
        </div>
      </div>
      <Row label={t('create.other_state')}>
        <SelectField<OtherIssueState>
          ariaLabel={t('create.other_state')}
          className="w-full"
          value={draft.otherState}
          onValueChange={(v) => set({ otherState: v })}
          options={[
            { value: 'done', label: t('create.other_done') },
            { value: 'ended', label: t('create.other_ended') },
            { value: 'in_review', label: t('create.other_in_review') },
            { value: 'blocked', label: t('create.other_blocked') },
          ]}
        />
      </Row>
    </>
  );
}

/** 条件是任务字段 / 子任务完成 / 关联 PR / 其他任务时的参数行；其余条件返回 null。 */
export function ConditionParams({ issueId, draft, set }: { issueId: string; draft: WakeupDraft; set: SetDraft }) {
  const { t } = useTranslation('teamWakeups');
  switch (draft.condition) {
    case 'field':
      return <FieldParams draft={draft} set={set} />;
    case 'children':
      return <ChildrenParams issueId={issueId} draft={draft} set={set} />;
    case 'pull_request':
      return (
        <Row label={t('create.cond_pr')}>
          <SelectField<WakeupDraft['prEvent']>
            ariaLabel={t('create.cond_pr')}
            className="w-full"
            value={draft.prEvent}
            onValueChange={(v) => set({ prEvent: v })}
            options={[
              { value: 'checks_finished', label: t('create.pr_checks') },
              { value: 'merged', label: t('create.pr_merged') },
              { value: 'conflicts', label: t('create.pr_conflicts') },
            ]}
          />
        </Row>
      );
    case 'other_issue':
      return <OtherIssueParams issueId={issueId} draft={draft} set={set} />;
    default:
      return null;
  }
}
