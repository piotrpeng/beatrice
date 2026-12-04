import type { ReactElement } from 'react';
import { useTranslation } from 'react-i18next';

import { Tip } from '@/components/ui/tooltip';
import type { SshProjectConnectionTooltip } from '../lib/remoteProjectIdentity';

export function SshProjectConnectionTip({
  connection,
  children,
}: {
  connection: SshProjectConnectionTooltip | null;
  children: ReactElement;
}) {
  return (
    <Tip
      text={connection ? <SshProjectConnectionTooltipContent connection={connection} /> : null}
      side="right"
      align="start"
      contentClassName="max-w-80 p-2.5 text-left"
    >
      {children}
    </Tip>
  );
}

function SshProjectConnectionTooltipContent({
  connection,
}: {
  connection: SshProjectConnectionTooltip;
}) {
  const { t } = useTranslation();
  const { alias, hostLabel, workspacePath } = connection;
  return (
    <div className="flex flex-col items-start gap-2 text-left">
      <span className="font-medium">{t('ccAgent.sidebar.sshConnection.title')}</span>
      <dl className="grid w-full grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-1">
        {alias ? (
          <>
            <dt className="font-medium">{t('ccAgent.sidebar.sshConnection.alias')}</dt>
            <dd className="min-w-0 break-all font-mono">{alias}</dd>
          </>
        ) : null}
        {hostLabel ? (
          <>
            <dt className="font-medium">{t('ccAgent.sidebar.sshConnection.host')}</dt>
            <dd className="min-w-0 break-all font-mono">{hostLabel}</dd>
          </>
        ) : null}
        <dt className="font-medium">{t('ccAgent.sidebar.sshConnection.path')}</dt>
        <dd className="min-w-0 break-all font-mono">{workspacePath}</dd>
      </dl>
    </div>
  );
}
