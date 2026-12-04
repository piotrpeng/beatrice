// Modified by the Kwork project.
export {
  createOrcaWorkerBridgeMcpProvider,
  formatAgentMessage,
  formatOrcaCommunicationMessage,
  type OrcaBridgeMcpDeps,
  type OrcaWorkerReportOperation,
  type OrcaWorkerReportQueueIdentity,
  type OrcaCapturedWorkerReport,
  type OrcaWorkerReportQueueResult,
  type OrcaLeadHistoryReadParams,
  type OrcaLeadHistoryPage,
  type OrcaLeadHistoryReader,
  type OrcaLeadVendorOptions,
  type OrcaMessageDelivery,
  type OrcaPersistedSession,
  type OrcaSteerFallbackReason,
  type OrcaTeamStore,
  type OrcaWorkerLink,
  type OrcaWorkerStatus,
  type OrcaWorkerVendorOptions,
} from './orca-bridge-mcp.js';
export {
  parseOrcaInitialWorkerRef,
  renderOrcaLeadSystemPrompt,
  renderOrcaWorkerSystemPrompt,
  type OrcaInitialWorkerRef,
  type OrcaWorkerPromptMeta,
} from './orca-bridge-prompt.js';
