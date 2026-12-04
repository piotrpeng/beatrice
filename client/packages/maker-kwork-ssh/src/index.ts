/**
 * index.ts — public surface of maker-kwork-ssh.
 */

export {
  readHosts,
  readSecret,
  readKnownHosts,
  writeKnownHost,
  sshBaseDir,
  type HostEntry,
  type SshAuth,
} from './hoststore.js';
export { ToolRegistry } from './tools/registry.js';
export { registerListHostsTool } from './tools/list_hosts.js';
export { registerHostStatusTool } from './tools/host_status.js';
export { registerExecTool } from './tools/exec.js';
export { registerDownloadTool } from './tools/download.js';
export { registerUploadTool } from './tools/upload.js';
export { createKworkSshMcpServer, SSH_BUNDLE_VERSION } from './mcp.js';
export { createKworkSshMcpServerStdio } from './bin/kwork-ssh.js';
