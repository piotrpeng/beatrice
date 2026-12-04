// Modified by the Kwork project.
import { MAC_LOCAL_NETWORK_SETTINGS_URL } from '../../shared/macLocalNetwork';
import { requestUpdateBannerReveal } from '@/hooks/useUpdateBannerDismiss';
import { toast } from '@/lib/toast';

type Translate = (key: string) => string;

export async function checkForUpdateWithToast(t: Translate): Promise<void> {
  const { result } = await window.electronAPI.checkForUpdate();
  const networkSettings = window.electronAPI.platform === 'darwin'
    ? { action: {
        label: t('login.awb.localNetworkSettings'),
        onClick: () => { void window.electronAPI.openExternal(MAC_LOCAL_NETWORK_SETTINGS_URL); },
      } }
    : undefined;
  switch (result) {
    case 'idle':
      toast.success(t('titleBar.updateCheckToast.alreadyLatest'));
      break;
    case 'downloading':
      requestUpdateBannerReveal();
      toast.warning(t('titleBar.updateCheckToast.downloading'));
      break;
    case 'ready':
      requestUpdateBannerReveal();
      toast.success(t('titleBar.updateCheckToast.ready'));
      break;
    case 'shared_install':
      requestUpdateBannerReveal();
      break;
    case 'manifest_failed':
      toast.error(t('titleBar.updateCheckToast.manifestFailed'), networkSettings);
      break;
    case 'download_failed':
      toast.error(t('titleBar.updateCheckToast.downloadFailed'), networkSettings);
      break;
    case 'manual_download':
      toast.warning(t('titleBar.updateCheckToast.manualDownload'));
      break;
  }
}
