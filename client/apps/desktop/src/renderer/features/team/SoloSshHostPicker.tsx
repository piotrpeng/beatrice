import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { SelectField } from '@/components/ui/select';

export interface SoloSshHost {
  id: string;
  host: string;
  port: number;
  user: string;
}

export function useSoloSshHosts() {
  const [hosts, setHosts] = useState<SoloSshHost[]>();
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const response = await window.electronAPI.awb.rpc('ssh_host_list', {});
        if (active) setHosts((response as { result: { hosts: SoloSshHost[] } }).result.hosts);
      } catch {
        if (active) setFailed(true);
      }
    };
    void load();
    return () => { active = false; };
  }, []);

  return { hosts, failed };
}

export function SoloSshHostSelect({ host, disabled, onSelect }: {
  host: SoloSshHost | undefined;
  disabled: boolean;
  onSelect: (host: SoloSshHost) => void;
}) {
  const { t } = useTranslation();
  const { hosts, failed } = useSoloSshHosts();
  if (!hosts?.length) {
    return (
      <p role={failed ? 'alert' : 'status'} className="break-words text-12 text-[var(--text-secondary)]">
        {t(failed ? 'teamSoloSsh.loadFailed' : hosts ? 'teamSoloSsh.empty' : 'settings.remoteControl.awbHosts.loading')}
      </p>
    );
  }
  return (
    <SelectField
      value={host?.id ?? ''}
      onValueChange={(id) => {
        const selected = hosts.find((item) => item.id === id);
        if (selected) onSelect(selected);
      }}
      options={hosts.map((item) => ({
        value: item.id,
        label: `${item.id} · ${item.user}@${item.host}:${item.port}`,
      }))}
      ariaLabel={t('teamSoloSsh.choose')}
      className="w-full"
      disabled={disabled}
      placeholder={t('teamSoloSsh.choose')}
    />
  );
}
