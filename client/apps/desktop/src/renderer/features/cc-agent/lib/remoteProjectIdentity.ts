// Modified by the Kwork project.
import { isAwbRemoteHostId, parseSshProjectWorkingDir } from '../../../../shared/awbProfile';

/** 远程项目在 UI 中显示的机器身份,统一供项目树、搜索与筛选使用。 */
export interface RemoteProjectMachineIdentity {
  kind: 'ssh' | 'device-link';
  /** 主要身份:SSH alias、设备名,或无法解析时的持久化 id。 */
  label: string;
  /** 补充身份:user@hostname[:port] 或设备 id。 */
  detail: string | null;
  /** 面向用户的单行文案:SSH 只显示别名,device-link 显示设备名。 */
  displayLabel: string;
}

/** ZCode 侧栏 SSH hover 卡片:Alias / Host / Path。 */
export interface SshProjectConnectionTooltip {
  alias: string | null;
  hostLabel: string | null;
  workspacePath: string;
}

/** Hover 卡 Host 行对齐 ZCode:始终 `user@host:port`(含默认 22)。 */
export function formatSshTooltipHostLabel(detail: string | null | undefined): string | null {
  const value = detail?.trim();
  if (!value) return null;
  const at = value.lastIndexOf('@');
  const hostPart = at >= 0 ? value.slice(at + 1) : value;
  return hostPart.includes(':') ? value : `${value}:22`;
}

/** `ssh://` 项目才有连接卡;AWB / 本机 / device-link 返回 null。 */
export function resolveSshProjectConnectionTooltip(
  project: RemoteProjectIdentitySource & { workingDir: string },
): SshProjectConnectionTooltip | null {
  if (project.deviceLinkDeviceId) return null;
  const parsed = parseSshProjectWorkingDir(project.workingDir);
  if (!parsed) return null;
  const identity = getRemoteProjectMachineIdentity(project);
  const alias = (identity?.label ?? parsed.host).trim() || null;
  return {
    alias,
    hostLabel: formatSshTooltipHostLabel(identity?.detail),
    workspacePath: parsed.dir,
  };
}

interface RemoteProjectIdentitySource {
  scope: 'local' | 'remote';
  remoteHostId: string | null;
  deviceLinkDeviceId: string | null;
  deviceLinkDeviceName: string | null;
  remoteMachineIdentity?: RemoteProjectMachineIdentity | null;
}

function joinIdentity(label: string, detail: string | null): string {
  return detail ? `${label} · ${detail}` : label;
}

/** 把项目持久化身份与当前 SSH registry 合并成稳定、可读的展示模型。 */
export function resolveRemoteProjectMachineIdentity(
  project: Omit<RemoteProjectIdentitySource, 'remoteMachineIdentity'>,
  sshHosts: readonly RemoteHostSnapshot[],
): RemoteProjectMachineIdentity | null {
  if (project.scope !== 'remote') return null;

  if (project.deviceLinkDeviceId) {
    const name = project.deviceLinkDeviceName?.trim() || project.deviceLinkDeviceId;
    const detail = name === project.deviceLinkDeviceId ? null : project.deviceLinkDeviceId;
    return {
      kind: 'device-link',
      label: name,
      detail,
      displayLabel: joinIdentity(name, detail),
    };
  }

  if (!project.remoteHostId) return null;
  // AWB synthetic host is not SSH; keep compact "awb" badge like product UI.
  // (真实 SSH host id 走下面的 sshHosts 查找,显示 user@hostname——不能用更宽的
  // isAwbBackedSession/isAwbBackedWorkdir 代替,那会把 ssh:// 项目也误判成 AWB。)
  if (isAwbRemoteHostId(project.remoteHostId)) {
    return {
      kind: 'ssh',
      label: 'awb',
      detail: null,
      displayLabel: 'awb',
    };
  }
  const host = sshHosts.find((candidate) => candidate.config.id === project.remoteHostId);
  if (!host) {
    return {
      kind: 'ssh',
      label: project.remoteHostId,
      detail: null,
      displayLabel: project.remoteHostId,
    };
  }

  const endpoint = `${host.config.user}@${host.config.hostname}${
    host.config.port === 22 ? '' : `:${host.config.port}`
  }`;
  return {
    kind: 'ssh',
    label: host.config.id,
    detail: endpoint,
    displayLabel: host.config.id,
  };
}

/** 已富化的 ProjectNode 优先;测试/旧调用方未富化时仍按持久化 id 兜底。 */
export function getRemoteProjectMachineIdentity(
  project: RemoteProjectIdentitySource,
): RemoteProjectMachineIdentity | null {
  if (project.remoteMachineIdentity !== undefined) return project.remoteMachineIdentity;
  return resolveRemoteProjectMachineIdentity(project, []);
}

/** 需要把项目名序列化到搜索请求/ARIA 文案时使用,避免同路径远程项目同名。 */
export function projectDisplayLabelWithMachine(
  project: RemoteProjectIdentitySource & { displayName: string },
): string {
  const identity = getRemoteProjectMachineIdentity(project);
  return identity ? `${project.displayName} (${identity.displayLabel})` : project.displayName;
}
