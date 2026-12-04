/**
 * 员工详情 → 能力 → 集成（照 Multica 智能体 → 能力 → 集成）：每个平台一行。连上了显示 AppKey / 连接时间 / 连接状态，
 * 钉钉另有「已连接机器人：名字」和近期钉群（这里不能忘记群，在设置「消息渠道」里由团队空间管理员做），
 * 能管这名员工的人（所有者、团队空间 owner / admin）可以断开；没连上时他们能点「连接」填凭证，其他人只看到「未连接」。
 */
import { EmployeeTabHeader } from '../employees/EmployeeTabHeader';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { SETTINGS_CARD_CLASS } from '@/components/settings/settingsRowClasses';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

import { teamQueryClient } from '../query/client';
import { employeeChannelsOptions } from '../query/pageQueries';
import { STATE } from '../stateColors';
import {
  ChannelMark,
  ConnectChannelDialog,
  ConnectionChip,
  connectionSummary,
  useChannelsConfig,
  useDisconnectChannel,
  WeaverGroupsLine,
} from './ChannelParts';
import { DingTalkBotGroups, DingTalkConnectionLabel } from './DingTalkParts';
import type { ChannelInstallation, ChannelTypeConfig } from './model';

const NONE: ChannelInstallation[] = [];

export function EmployeeChannelsTab({ spaceId, employeeId, canManage, archived }: {
  spaceId: string;
  employeeId: string;
  canManage: boolean;
  archived: boolean;
}) {
  const { t } = useTranslation('teamChannels');
  const { t: te } = useTranslation('teamEmployees');
  const { types } = useChannelsConfig();
  const installs = useQuery(employeeChannelsOptions(spaceId, employeeId), teamQueryClient).data ?? NONE;
  const disconnect = useDisconnectChannel(spaceId);
  const [connecting, setConnecting] = useState<ChannelTypeConfig | null>(null);

  return (
    <>
      <EmployeeTabHeader title={te('tabs.integrations')} hint={t('employeeIntro')} />
      <ul className={cn(SETTINGS_CARD_CLASS, 'divide-y divide-[var(--settings-theme-card-border)]')}>
        {types.map((spec) => {
          const inst = installs.find((i) => i.channel_type === spec.type);
          return (
            <li key={spec.type} className="flex items-start gap-3 px-4 py-3" data-testid={`channel-${spec.type}`}>
              <ChannelMark type={spec.type} />
              <div className="min-w-0 flex-1">
                <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                  <span className="truncate text-13 font-medium">{t(`platform.${spec.type}`)}</span>
                  {inst ? (
                    <ConnectionChip connection={inst.connection} />
                  ) : (
                    <span className={cn('rounded-full px-2 py-0.5 text-12', STATE.gray.tint)}>{t('notConnected')}</span>
                  )}
                </div>
                {inst?.channel_type === 'dingtalk' && (
                  <div className="mt-1"><DingTalkConnectionLabel inst={inst} showLinkedIdentity={false} showPermissionHelp={false} /></div>
                )}
                <div className="mt-0.5 truncate text-12 text-muted-foreground">
                  {inst ? connectionSummary(t, inst) : t(`connectHint.${spec.type}`)}
                </div>
                {inst?.channel_type === 'dingtalk' && <DingTalkBotGroups spaceId={spaceId} inst={inst} canForget={false} />}
                {inst && <WeaverGroupsLine inst={inst} />}
              </div>
              {inst && inst.can_manage && (
                <Button size="sm" variant="secondary" compact onClick={() => void disconnect(inst)}>{t('disconnect')}</Button>
              )}
              {!inst && canManage && !archived && (
                <Button size="sm" variant="secondary" compact onClick={() => setConnecting(spec)}>{t('connect')}</Button>
              )}
            </li>
          );
        })}
      </ul>
      <ConnectChannelDialog spaceId={spaceId} employeeId={employeeId} spec={connecting} onClose={() => setConnecting(null)} />
    </>
  );
}
