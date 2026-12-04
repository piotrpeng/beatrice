import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Switch } from '@/components/ui/switch';
import { Tip } from '@/components/ui/tooltip';
import { toast } from '@/lib/toast';
import { refresh } from '../hooks/useSkillhub';

/** AWB 个人目录技能的开关；扫描结果没带 cindyEnabled 的技能不支持开关，不渲染。 */
export function SkillEnabledSwitch({ skill }: { skill: SkillhubSkill }) {
  const { t } = useTranslation();
  const busyRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const [pendingEnabled, setPendingEnabled] = useState<boolean | null>(null);
  if (skill.kind !== 'skill' || skill.cindyEnabled === undefined) return null;
  const enabled = pendingEnabled ?? skill.cindyEnabled;
  const toggle = async (value: boolean) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setPendingEnabled(value);
    try {
      const res = await window.electronAPI.skillhub.setEnabled({ name: skill.name, enabled: value });
      if (!res.success) {
        toast.error(t('skillhub.management.toggleFailed'));
        return;
      }
      await refresh();
      toast.success(t(value ? 'skillhub.management.enabledToast' : 'skillhub.management.disabledToast', { name: skill.name }));
    } finally {
      setPendingEnabled(null);
      busyRef.current = false;
      setBusy(false);
    }
  };
  return (
    <Tip text={t('skillhub.management.activationHint')}>
      {/* Keep Tooltip's open/closed data-state off the Switch's checked/unchecked root. */}
      <span className="inline-flex">
        <Switch
          checked={enabled}
          disabled={busy}
          aria-label={t('skillhub.management.enabledLabel', { name: skill.name })}
          onCheckedChange={(value) => { void toggle(value); }}
        />
      </span>
    </Tip>
  );
}
