import { createTeamEngineAdapter } from '@cindy/maker-core';
import { onAwbSessionCredentialsChanged, readAwbSessionCredentials, resolveAwbControlPlaneUrl } from '../awb/store.js';
import { TeamConversationReplayService } from './teamConversation.js';
import { clearTeamConversationMedia, resolveTeamToolProcessMedia } from './teamConversationFiles.js';
import { teamRequest } from './teamHttp.js';

/** 单个 main 进程共用的 Team 投影；身份和权限仍由 CP 每次请求裁决。 */
export const teamConversationReplay = new TeamConversationReplayService({
  createAdapter: createTeamEngineAdapter,
  preferCache: true,
  resolveMedia: resolveTeamToolProcessMedia,
  clearMedia: clearTeamConversationMedia,
  fetchPage: (chatId, afterSeq) => teamRequest('GET',
    `/team/v1/chats/${encodeURIComponent(chatId)}/events?after_seq=${afterSeq}&limit=2000`),
  getScope: () => {
    const credentials = readAwbSessionCredentials();
    return credentials ? JSON.stringify([resolveAwbControlPlaneUrl(credentials), credentials.operator, credentials.user, credentials.nodeId]) : '';
  },
});

let mediaOwnerScope = '';
onAwbSessionCredentialsChanged(() => {
  const credentials = readAwbSessionCredentials();
  const scope = credentials ? JSON.stringify([resolveAwbControlPlaneUrl(credentials), credentials.operator, credentials.user, credentials.nodeId]) : '';
  if (scope !== mediaOwnerScope) { teamConversationReplay.dispose(); mediaOwnerScope = scope; }
});
