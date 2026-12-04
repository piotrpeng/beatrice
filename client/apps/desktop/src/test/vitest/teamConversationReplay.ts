import type { TeamConversationReplayResult, TeamConversationReplaySnapshot } from '../../shared/teamConversation';

/** 读快照字段（events / anchors / turnChangeSets 等）前先收窄：unchanged 瘦包不带这些字段，取到就直接报错 */
export function snapshotOf(result: TeamConversationReplayResult): TeamConversationReplaySnapshot {
  if (result.unchanged) throw new Error('expected a snapshot, got an unchanged replay');
  return result;
}
