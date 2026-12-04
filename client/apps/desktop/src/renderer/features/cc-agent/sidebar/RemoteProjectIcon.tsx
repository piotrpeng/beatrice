// Modified by the Kwork project.
import { Cloud, Folder, MonitorOff, MonitorSmartphone } from 'lucide-react';

import { cn } from '@/lib/utils';
import type { DeviceLinkConnectionStatus } from '@/lib/ccAgent.types';
import { isAwbRemoteHostId } from '../../../../shared/awbProfile';

/**
 * 项目类型只有两种符号:AWB / 本机项目是文件夹(调用方直接渲染 Folder),
 * `ssh-host` 是用户自己的机器、只能经 ssh_* 工具访问,用云。
 * `device-link` 是配对设备,断连时自带 MonitorOff。
 */
type RemoteProjectIconKind = 'device-link' | 'ssh-host';

interface RemoteProjectIconProps {
  kind: RemoteProjectIconKind;
  size?: number;
  strokeWidth?: number;
  connectionStatus?: DeviceLinkConnectionStatus | null;
  className?: string;
}

/** 项目列表里的类型图标:AWB / 本机是文件夹,SSH 主机是云。 */
export function ProjectKindIcon({
  remoteHostId,
  size = 14,
  strokeWidth = 2,
  className,
}: {
  remoteHostId: string | null | undefined;
  size?: number;
  strokeWidth?: number;
  className?: string;
}) {
  const Icon = remoteHostId && !isAwbRemoteHostId(remoteHostId) ? Cloud : Folder;
  return <Icon size={size} strokeWidth={strokeWidth} className={className} aria-hidden />;
}

/** 侧栏项目行的远程类型图标。 */
export function RemoteProjectIcon({
  kind,
  size = 14,
  strokeWidth = 2,
  connectionStatus,
  className,
}: RemoteProjectIconProps) {
  const disconnected = kind === 'device-link' && connectionStatus === 'disconnected';
  const Icon = disconnected ? MonitorOff : kind === 'device-link' ? MonitorSmartphone : Cloud;
  return (
    <Icon
      size={size}
      strokeWidth={strokeWidth}
      className={cn('shrink-0', disconnected && 'opacity-75', className)}
      aria-hidden
    />
  );
}
