export {
  registerAwbIpc,
  clearAndRevokeAwbSession,
  getAwbHttpClientOrNull,
  AWB_CHANGED_CHANNEL,
} from './ipc.js';
export {
  importLocalFolderAsWorkspace,
  sanitizeWorkspaceName,
  allocateUniqueWorkspaceName,
  AWB_IMPORT_PROGRESS_CHANNEL,
} from './importLocalFolder.js';
export type {
  AwbImportLocalFolderInput,
  AwbImportLocalFolderResult,
  AwbImportLocalFolderProgress,
} from './importLocalFolder.js';
export {
  readAwbPublic,
  readAwbSessionCredentials,
  saveAwbSessionCredentials,
  clearAwbSessionCredentials,
} from './store.js';
export { AwbHttpClient } from './httpClient.js';
export { awbEnsureWorkspace, requireAwbClient } from './sessionBridge.js';
export {
  AWB_REMOTE_HOST_ID,
  AWB_UPLOAD_MAX_BYTES,
  isAwbRemoteHostId,
  parseAwbWorkdir,
  awbListDir,
  awbReadFile,
  awbWriteFile,
  awbUploadBytes,
  awbExtractArchive,
  awbCreateFile,
  awbCreateFolder,
  awbRenameEntry,
  awbDeleteEntry,
  awbStat,
  awbEnsureWorkspaceNamed,
} from './fsBridge.js';
export {
  stageAwbLocalAttachments,
  isControllerLocalAttachmentRef,
  isWorkspaceRelativeAttachmentPath,
  AWB_STAGED_UPLOAD_DIR,
} from './stageAttachments.js';
export {
  packLocalFolderToZip,
  cleanupPackedFolderArchive,
  awbTempArchiveRelPath,
  FOLDER_ZIP_PROJECT_ARTIFACT_DIR_NAMES,
  FOLDER_ZIP_PROJECT_SKIP_DIR_NAMES,
  FOLDER_ZIP_UPLOAD_SKIP_DIR_NAMES,
  FOLDER_ZIP_SKIP_FILE_NAMES,
} from './folderZip.js';
export type {
  FolderZipResult,
  FolderZipEntry,
  PackLocalFolderOptions,
} from './folderZip.js';
export {
  ensureAwbServerSession,
  attachAwbServerSession,
  clearAwbSessionMap,
  decodeAwbSdkSessionId,
  resolveAwbClaudeResumeId,
  resolveAwbCodexResumeId,
  awbLogicalWorkspaceKey,
  buildAwbTurnMessageText,
  AWB_REMOTE_HOST_ID as AWB_REMOTE_HOST_ID_FROM_TRANSPORT,
  isAwbRemoteHostId as isAwbRemoteHostIdFromTransport,
} from './chatTransport.js';
export {
  beginAwbRemoteTurnChangeCapture,
  recordAwbRemotePreimage,
  noteAwbRemoteOpaqueWrite,
  finalizeAwbRemoteTurnChangeCapture,
  clearAwbRemoteTurnChangeCapture,
} from './remoteTurnChangeCapture.js';
