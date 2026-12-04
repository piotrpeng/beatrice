import { useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';

import { toast } from '@/lib/toast';
import { decodeTeamError } from '../api';

const pending = new Set<string>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const notify = () => listeners.forEach((listener) => listener());

export function useAttachmentDownload(key: string) {
  const { t } = useTranslation('teamIssues');
  const downloading = useSyncExternalStore(subscribe, () => pending.has(key));

  async function download(save: () => Promise<boolean>) {
    if (pending.has(key)) return;
    pending.add(key);
    notify();
    try {
      if (await save()) toast.success(t('attachment.downloaded'));
    } catch (error) {
      toast.error(decodeTeamError(error).message);
    } finally {
      pending.delete(key);
      notify();
    }
  }

  return { downloading, download };
}
