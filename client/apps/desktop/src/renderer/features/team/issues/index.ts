/**
 * 任务领域的公共组件（项目详情、收件箱等页面复用）：
 *
 *   <IssueCatalogProvider spaceId={spaceId}>
 *     <StatusPicker value={issue.status} onChange={...} />
 *   </IssueCatalogProvider>
 *
 *   const { issues } = useIssues(spaceId, { project: [projectId] });
 */
export { IssueCatalogProvider, isAgentAssignee, useIssueCatalog, useLoadIssueCatalog } from './catalog';
export type { IssueCatalog } from './catalog';
export { CATEGORY_ORDER, groupStatuses, PriorityIcon, StatusIcon } from './icons';
export {
  AssigneePicker,
  DateField,
  LabelChips,
  LabelDot,
  LabelPicker,
  OptionsPicker,
  PRIORITIES,
  PriorityPicker,
  ProjectPicker,
  PropertyButton,
  PropertyEditor,
  StageField,
  StatusPicker,
  useStatusLabel,
} from './pickers';
export type { PickerOption } from './pickers';
export { needsRunConfirm, useIssueWriter, useRunConfirm } from './runConfirm';
export type { RunChoice, RunShape } from './runConfirm';
export { issueQuery, useIssues } from './useIssues';
export type { IssueFilters, MyIssuesScope } from './useIssues';
export * from './types';
export { AttachmentCards, FileUploadButton, uploadFiles } from './attachments';
export type { UploadedBlob } from './attachments';
export { CreateIssueDialog } from './CreateIssueDialog';
export type { IssueDraft } from './CreateIssueDialog';
export { IssueBoardView, IssueListView, IssueRow, positionAt } from './IssueViews';
export { IssuesView } from './IssuesView';
export { displayMentions, isNote, mentionMarkdown, parseMentions, TeamMarkdown } from './mentions';
export type { MentionKind } from './mentions';
export { CommentComposer } from './detail/CommentComposer';
export { ExecutionLog, isActiveRun, RunTranscriptDialog } from './detail/ExecutionLog';
export { IssueProperties } from './detail/IssueProperties';
export { SubIssues } from './detail/SubIssues';
export { Timeline, useActivitySentence } from './detail/Timeline';
export { useIssueDetail } from './detail/useIssueDetail';
