// Modified by the Kwork project.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const rendererDir = resolve(__dirname, '..');
const sidebarDir = resolve(rendererDir, 'features', 'cc-agent', 'sidebar');
const projectNodeSource = readFileSync(resolve(sidebarDir, 'sections', 'ProjectNode.tsx'), 'utf8');
const sessionItemSource = readFileSync(resolve(sidebarDir, 'SessionItem.tsx'), 'utf8');
const sessionCardSource = readFileSync(resolve(sidebarDir, 'SessionCard.tsx'), 'utf8');
const remoteProjectIconSource = readFileSync(resolve(sidebarDir, 'RemoteProjectIcon.tsx'), 'utf8');
const filterPopoverSource = readFileSync(resolve(sidebarDir, 'SidebarFilterPopover.tsx'), 'utf8');
const searchBoxSource = readFileSync(resolve(sidebarDir, 'ConversationSearchBox.tsx'), 'utf8');
const sessionHeaderSource = readFileSync(
  resolve(rendererDir, 'features', 'cc-agent', 'SessionContentHeader.tsx'),
  'utf8',
);
const folderPickerSource = readFileSync(
  resolve(rendererDir, 'components', 'new-chat', 'FolderPickerPopover.tsx'),
  'utf8',
);

describe('project kind icons', () => {
  it('wraps the SSH project name and icon with the ZCode connection tooltip', () => {
    expect(projectNodeSource).toContain(
      "import { SshProjectConnectionTip } from '../SshProjectConnectionTooltip'",
    );
    expect(projectNodeSource).toContain(
      '<SshProjectConnectionTip connection={isEditingName ? null : sshConnection}>',
    );
    expect(projectNodeSource).toContain('resolveSshProjectConnectionTooltip');
  });

  it('has only two project symbols: folder for AWB/local, cloud for SSH', () => {
    // 地球仪已退休 —— 项目类型只有文件夹与云两种符号。
    expect(remoteProjectIconSource).not.toContain('Globe');
    expect(filterPopoverSource).not.toContain('Globe');
    expect(searchBoxSource).not.toContain('Globe');
    expect(folderPickerSource).not.toContain('Globe');
    expect(remoteProjectIconSource).toContain(
      'const Icon = remoteHostId && !isAwbRemoteHostId(remoteHostId) ? Cloud : Folder;',
    );
  });

  it('gives a project row exactly one leading icon and no trailing badge', () => {
    expect(projectNodeSource).toMatch(
      /\{icon && !isDeviceLink \? \(\s*<SoloProjectIcon[\s\S]{0,200}?\) : isDeviceLink \? \([\s\S]{0,200}?kind="device-link"[\s\S]{0,400}?isSshHostProject \? \([\s\S]{0,200}?kind="ssh-host"[\s\S]{0,300}?<FolderIcon/,
    );
  });

  it('marks SSH rows in the project picker with the cloud icon', () => {
    expect(folderPickerSource).toMatch(/\{project\.sshProject \? \(\s*<Cloud/);
  });

  it('renders a disconnected device-link state through the shared remote icon', () => {
    expect(remoteProjectIconSource).toContain('MonitorOff');
    expect(remoteProjectIconSource).toContain("connectionStatus === 'disconnected'");
    expect(projectNodeSource).toContain('connectionStatus={project.deviceLinkConnectionStatus}');
  });

  it('keeps session titles free of any project-kind icon', () => {
    // 会话行只显示标题:类型信息由所属项目行承担,会话上再挂一个图标只是噪音。
    for (const source of [sessionItemSource, sessionCardSource, sessionHeaderSource]) {
      expect(source).not.toContain('RemoteProjectIcon');
      expect(source).not.toContain('remoteIconKind');
    }
  });

  it('does not let nested card controls keyboard-activate the session row', () => {
    expect(sessionCardSource).toContain('if (e.target !== e.currentTarget) return');
  });

  it('lets the title text shrink instead of pushing trailing content to the row edge', () => {
    expect(sessionItemSource).toContain(
      'className="sidebar-title-marquee min-w-0 max-w-full shrink overflow-hidden"',
    );
    expect(sessionItemSource).not.toContain('<span className="min-w-0 flex-1 truncate">');
    expect(sessionCardSource).not.toContain("'min-w-0 flex-1 truncate'");
  });
});
