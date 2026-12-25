/**
 * The agency repository: every read and write the dialer runtime and the campaign
 * management routes make against the `agency_*` tables.
 *
 * A barrel over `./agency/`, one file per repository class plus the leaves they
 * share (`sql-fragments.ts`, `query-builders.ts`, `projections.ts`). Every caller
 * outside that folder imports THIS path, and the unit suites `vi.mock` it: a mock
 * of this module replaces the singletons and classes every caller reaches. Files
 * inside the folder never import this barrel or each other's classes.
 */
export { AgencyCampaignRepository, agencyCampaignRepository } from './agency/campaign.repository.js';
export { AgencyContactRepository, agencyContactRepository } from './agency/contact.repository.js';
export type { AgencyInboundContactSettlement } from './agency/contact.repository.js';
export type {
  AgencyAgentClaim,
  AgencyAgentQueueProbe,
  AgencyAgentQueueProbeRow,
  AgencyCallbackFallbackMove,
  AgencyOwnerClaimMode,
  AgencyPoolQueueProbe,
} from './agency/contact.repository.js';
export { AgencyAttemptRepository, agencyAttemptRepository } from './agency/attempt.repository.js';
export {
  AGENT_RETRY_SKIPPED_LIST_MAX,
  AgencyAgentRetryRepository,
  agencyAgentRetryRepository,
} from './agency/agent-retry.repository.js';
export type { AgentDialClaim, AgentRetryReopenResult, AgentRetrySettings } from './agency/agent-retry.repository.js';
export { AgencyAgentSessionRepository, agencyAgentSessionRepository } from './agency/agent-session.repository.js';
export type {
  AgencyAwayRingCandidate,
  AgencyRingableSession,
  AgencyAwayRingEnded,
  AgencyIdleOfflineSession,
  AgencySoftphoneJoinResult,
  AgencySessionWithSeat,
} from './agency/agent-session.repository.js';
export {
  AgencyPushDeviceRepository,
  agencyPushDeviceRepository,
  toWirePushDevice,
} from './agency/push-device.repository.js';
export type { PushDeviceRegisterInput } from './agency/push-device.repository.js';
export {
  AgencyListenSessionRepository,
  agencyListenSessionRepository,
} from './agency/listen-session.repository.js';
export type {
  ListenSessionCloseInput,
  ListenSessionOpenInput,
  ListenSessionRecord,
} from './agency/listen-session.repository.js';
export { AgencyListenHistoryRepository, agencyListenHistoryRepository, LISTEN_HISTORY_SQL } from './agency/listen-history.repository.js';
export type { ListenHistoryQuery, ListenHistoryVisitRow } from './agency/listen-history.repository.js';
export {
  AgencyFloorAssistRepository,
  agencyFloorAssistRepository,
  HELP_SWEEP_BATCH,
  LIVE_CALL_FOR_SESSION_SQL,
  SWEEP_EXPIRED_SQL,
} from './agency/floor-assist.repository.js';
export type {
  HelpAnswerResult,
  HelpClearedRow,
  HelpEndedRow,
  HelpRaiseResult,
  OpenHelpRow,
  SupervisorMessageInsert,
} from './agency/floor-assist.repository.js';
export { AgencyLiveCallRepository, agencyLiveCallRepository } from './agency/live-call.repository.js';
export { AgencyFloorRepository, agencyFloorRepository, FLOOR_ACTIVE_STATUSES } from './agency/floor.repository.js';
export type { AgencyFloorRow } from './agency/floor.repository.js';
export {
  AgencyFloorAlertsRepository,
  agencyFloorAlertsRepository,
  FLOOR_ALERTS_DNC_OVERRIDES_SQL,
  FLOOR_ALERTS_HELP_SQL,
  FLOOR_ALERTS_SESSIONS_SQL,
} from './agency/floor-alerts.repository.js';
export type { FloorAlertDncOverrideRow, FloorAlertHelpRow, FloorAlertSessionRow } from './agency/floor-alerts.repository.js';
export { AgencyPromiseSummaryRepository, agencyPromiseSummaryRepository } from './agency/promise-summary.repository.js';
export type { AgencyPromiseSummaryRow } from './agency/promise-summary.repository.js';
export { AgencyCallbacksRepository, agencyCallbacksRepository, callbacksPageStatement, CALLBACK_CANDIDATE_SQL } from './agency/callbacks.repository.js';
export type { CallbacksListCampaignRow, CallbacksPageCampaign, CallbacksPageInput, CallbacksPageRow } from './agency/callbacks.repository.js';
export { AgencyCallListRepository, agencyCallListRepository } from './agency/call-list.repository.js';
export type { CallListCampaign, CallListContactName, StaffedCampaign } from './agency/call-list.repository.js';
export type { CallLogScope } from './agency/attempt.repository.js';
export { AgencyMyDayRepository, agencyMyDayRepository, myCallLaterStatement, MY_CALLBACKS_INDEX_PREDICATE_SQL, MY_DAY_COUNTS_SQL } from './agency/my-day.repository.js';
export type { MyCallLatersInput, MyDayCountsInput } from './agency/my-day.repository.js';
export type { AgencyLiveCallQuery, AgencyLiveCallRow } from './agency/live-call.repository.js';
export { AgencyManualCallRepository, agencyManualCallRepository } from './agency/manual-call.repository.js';
export type {
  AgencyManualCallAdvanceState,
  AgencyManualCallCreateInput,
  AgencyManualCallDispositionRefusal,
  AgencyManualCallListFilters,
  AgencyManualCallListRow,
} from './agency/manual-call.repository.js';
export {
  AgencySoftphoneSettingsRepository,
  agencySoftphoneSettingsRepository,
  SOFTPHONE_SETTINGS_DEFAULTS,
  SoftphoneSettingsInvalidError,
  validateSoftphoneSettings,
  asSoftphoneCatalog,
} from './agency/softphone-settings.repository.js';
export type { SoftphoneSettingsIssue } from './agency/softphone-settings.repository.js';
export {
  AgencyCallSettingsRepository,
  agencyCallSettingsRepository,
  REQUIRE_CAMPAIGN_OFF,
} from './agency/call-settings.repository.js';
export type {
  AccountMemberRoles,
  AgencyCallSettingsRecord,
  RequireCampaign,
} from './agency/call-settings.repository.js';
export {
  AgencyAbandonmentRepository,
  AgencyLiveConcurrencyRepository,
  agencyAbandonmentRepository,
  agencyLiveConcurrencyRepository,
} from './agency/fleet-metrics.repository.js';
export type { AgencyLiveAttemptStateRow, AgencyLiveManualCallStateRow } from './agency/fleet-metrics.repository.js';
export {
  AgencyPredictiveWindowRepository,
  agencyPredictiveWindowRepository,
} from './agency/predictive-window.repository.js';
export type { PredictiveWindowRow } from './agency/predictive-window.repository.js';
export {
  AgencyPredictiveBrakeRepository,
  agencyPredictiveBrakeRepository,
  brakeDayZone,
} from './agency/predictive-brake.repository.js';
export type { BrakeCounts, BrakePeriodCounts } from './agency/predictive-brake.repository.js';
export {
  AgencyPredictiveTodayRepository,
  agencyPredictiveTodayRepository,
} from './agency/predictive-today.repository.js';
export { AgencyAgentStatsRepository, agencyAgentStatsRepository } from './agency/agent-stats.repository.js';
export {
  AgencyInsightsPacingRepository,
  agencyInsightsPacingRepository,
  PACING_HISTORY_FIELDS,
  PACING_HISTORY_MAX_EPISODES,
  PACING_IDLE_FIELD,
} from './agency/insights-pacing.repository.js';
export type {
  AgencyPacingHistory,
  AgencyStallReason,
  PacingHistoryField,
  PacingMinuteRow,
} from './agency/insights-pacing.repository.js';
export { occupancyIntervalsCtes } from './agency/sql-fragments.js';
export { callbackCodes } from './agency/assignment-sql.js';
export {
  AgencyAgentCallerIdRepository,
  agencyAgentCallerIdRepository,
} from './agency/agent-caller-id.repository.js';
export type { AgentCallerIdRow, AgentCallerIdSetOutcome } from './agency/agent-caller-id.repository.js';
export { AgencyAssignmentRepository, agencyAssignmentRepository, planCtes } from './agency/assignment.repository.js';
export type {
  AssignmentCampaignScope,
  AssignmentCommitOutcome,
  UnstaffReturn,
} from './agency/assignment.repository.js';
export {
  AgencyAssignmentReadRepository,
  agencyAssignmentReadRepository,
  emptyBucketCounts,
  heroColumns,
  isOverrideUnspent,
} from './agency/assignment-reads.repository.js';
export type { MyContactsTally, OwnerTally, ProgressRaw } from './agency/assignment-reads.repository.js';
export { agentAbsent } from './agency/assignment-reads.repository.js';
export {
  AgencyInsightsReadRepository,
  agencyInsightsReadRepository,
  abandonmentWindowStatement,
  allocationCountersStatement,
  allocationStatement,
  contactsOnDncStatement,
  dialPaceStatement,
  dncMarkedStatement,
  softphoneCallsStatement,
  INSIGHTS_UPLOADS_LIMIT,
  rosterStatement,
} from './agency/insights-reads.repository.js';
export type {
  AllocationCountsInput,
  DialPace,
  InsightsStatement,
  InsightsUploadRow,
  OwnerAttemptCounters,
  OwnerCounts,
  RosterCounts,
  RosterCountsInput,
} from './agency/insights-reads.repository.js';
export {
  attemptedSql,
  callbackOverdueSql,
  pendingCallbackSql,
  ROSTER_BUCKETS,
  rosterBucketPredicates,
  suppressedDncSql,
  suppressedInvalidSql,
  suppressedOtherSql,
  waitingCallbackSql,
  waitingDueNowSql,
  waitingRetrySql,
  waitingSql,
} from './agency/insights-sql.js';
export type { RosterBucket } from './agency/insights-sql.js';
export { manualCallRequiresDisposition, projectManualCallRow, promiseDateText } from './agency/projections.js';
export type { AgencyManualCallJoinedRow } from './agency/projections.js';
// The drill-down predicates: one definition of each roster bucket and attempt slice, read by
// the Contacts / Call attempts lists and their totals and by the insights reads.
export {
  agentManualAttemptSql,
  agentReopenedAttemptSql,
  attemptAgentUserSql,
  attemptedContactSql,
  dialedRangeSql,
  placedDialSql,
  redialAttemptSql,
  waitingContactSql,
} from './agency/drilldown-sql.js';
export type { ContactWaitingBucket } from './agency/drilldown-sql.js';
export { contactListFilterConditions, toKeysetPage } from './agency/query-builders.js';
export {
  AgencyInsightsRollupRepository,
  agencyInsightsRollupRepository,
} from './agency/insights-rollup.repository.js';
export type { InsightsRollupBatchResult } from './agency/insights-rollup.repository.js';
export { INSIGHTS_BUCKET_MINUTES } from './agency/insights-rollup-sql.js';
export { campaignMayHavePooledDials, insightsCallsTaken } from './agency/insights-calls-taken.js';
export type { InsightsCallsTakenRow } from './agency/insights-calls-taken.js';
export type {
  InsightsActivityAgentRow,
  InsightsActivityRollup,
  InsightsMeasures,
  InsightsRangeQuery,
  InsightsTrendRow,
  InsightsTrends,
} from './agency/insights-rollup-reads.js';
export type {
  InsightsAgentStateRow,
  InsightsCallbackClass,
  InsightsCallbackTiming,
} from './agency/insights-range-reads.js';
export {
  AgencyCustomerHistoryRepository,
  agencyCustomerHistoryRepository,
  CUSTOMER_HISTORY_MAX_CONTACT_ROWS,
  CUSTOMER_HISTORY_SQL,
  UUID_MAX,
  UUID_NIL,
} from './agency/customer-history.repository.js';
export type {
  CustomerHistoryAttemptRow,
  CustomerHistoryCallbackRow,
  CustomerHistoryCallStatsRow,
  CustomerHistoryCampaignRow,
  CustomerHistoryContactRow,
  CustomerHistoryDncRow,
  CustomerHistoryInboundCallRow,
  CustomerHistoryLastPlacedRow,
  CustomerHistoryLiveCallRow,
  CustomerHistoryManualCallRow,
  CustomerHistoryPageQuery,
  CustomerHistoryScope,
  CustomerHistorySummaryContactRow,
  CustomerHistoryUploadRow,
} from './agency/customer-history.repository.js';
export {
  REPORT_RUN_CLAIM_SQL,
  REPORT_RUN_COLUMNS,
  REPORT_RUN_PENDING_LOCK_SQL,
  ReportRunRepository,
  reportRunRepository,
} from './agency/report-run.repository.js';
export type {
  ReportAssembledInput,
  ReportPendingStats,
  ReportRenderApplyOutcome,
  ReportRenderResult,
  ReportRunCreateInput,
  ReportRunCreateLimits,
  ReportRunCreateOutcome,
  ReportRunFence,
  ReportRunFile,
  ReportRunListParams,
  ReportRunRecord,
  ReportRunSubscriptionInput,
} from './agency/report-run.repository.js';
export {
  REPORT_SUBSCRIPTION_CLAIM_DUE_SQL,
  ReportSubscriptionRepository,
  reportSubscriptionRepository,
} from './agency/report-subscription.repository.js';
export type {
  ReportSubscriptionCreateInput,
  ReportSubscriptionDueDecision,
  ReportSubscriptionDueHandler,
  ReportSubscriptionDueOutcome,
  ReportSubscriptionPatch,
  ReportSubscriptionRecord,
} from './agency/report-subscription.repository.js';
// The report builders' own reads and detail statements (agency/reports/datasets/).
export {
  AgencyReportDatasetRepository,
  agencyReportDatasetRepository,
  agentCallsStatement,
  agentSessionsStatement,
  agentStateLogStatement,
  campaignAttemptsStatement,
  campaignSessionsStatement,
  REPORT_CURSOR_BATCH,
  reportCursorRows,
} from './agency/report-dataset-reads.js';
export type {
  ReportAgentAttemptDayRow,
  ReportAgentCallRow,
  ReportAgentOutcomeRow,
  ReportAgentScope,
  ReportAttemptRow,
  ReportSessionDetailRow,
  ReportStateIntervalRow,
  ReportStateLogRow,
  ReportStatement,
} from './agency/report-dataset-reads.js';
export {
  AgencyInboundRouteRepository,
  agencyInboundRouteRepository,
  INBOUND_ROUTE_NAME_UNIQUE,
  inboundRouteToWire,
} from './agency/inbound-route.repository.js';
export type {
  AgencyInboundAttachRefusal,
  AgencyInboundDetachReason,
  AgencyInboundNumberOptionRow,
  AgencyInboundNumberRoute,
  AgencyInboundRouteNumberRow,
  AgencyInboundRoutePatch,
  AgencyInboundRouteRecord,
  AgencyInboundRouteWithNumbers,
} from './agency/inbound-route.repository.js';
export {
  AgencyInboundCallRepository,
  agencyInboundCallRepository,
  INBOUND_CALL_TRANSITIONS,
} from './agency/inbound-call.repository.js';
export type {
  AgencyInboundArrivalInput,
  AgencyInboundArrivalTransition,
  AgencyInboundCallRecord,
  AgencyInboundDispositionInput,
  AgencyInboundDispositionRefusal,
  AgencyInboundEndInput,
  AgencyInboundOfferRefusal,
  AgencyInboundIdentification,
  AgencyInboundReassignResult,
  AgencyInboundClaimResult,
  AgencyInboundMissedAssignee,
  AgencyInboundMissedListInput,
  AgencyInboundMissedRow,
  AgencyInboundTransitionTarget,
} from './agency/inbound-call.repository.js';
// The inbound answer webhook's reads: route admission, caller identification (docs/inbound.md §4.1).
export {
  AgencyInboundAnswerRepository,
  agencyInboundAnswerRepository,
  INBOUND_CALLS_PER_ACCOUNT,
  INBOUND_CONTACT_CANDIDATES_PER_ACCOUNT,
} from './agency/inbound-answer.repository.js';
export type { InboundCallSignalRow, InboundContactCandidateRow, InboundRouteSchedule } from './agency/inbound-answer.repository.js';
// The account's recordings as the inbound route editor sees them (docs/inbound.md §8.4).
export { AgencyInboundClipRepository, agencyInboundClipRepository } from './agency/inbound-clip.repository.js';
export type { InboundClipUsage } from './agency/inbound-clip.repository.js';
// The account's abandon clips: active audio announcements a campaign may name (docs/predictive.md PR16).
export { AgencyAbandonClipRepository, agencyAbandonClipRepository } from './agency/abandon-clip.repository.js';
export type { AbandonClipAudioRow, AbandonClipInput } from './agency/abandon-clip.repository.js';
// The inbound summary's reads (docs/inbound.md §11).
export {
  AgencyInboundReportRepository,
  agencyInboundReportRepository,
  INBOUND_SUMMARY_AGENTS_MAX,
} from './agency/inbound-report.repository.js';
export type { InboundSummaryAgentRow, InboundSummaryTotalsRow } from './agency/inbound-report.repository.js';
// What a roster import finds already in its campaign (IM3, src/agency/agency-ingest-screen.ts).
export { AgencyRosterPresenceRepository, agencyRosterPresenceRepository } from './agency/roster-presence.repository.js';
// Compare agents (docs/compare-agents.md): the roster's two statements run on the read's own client,
// the cohort's other sources (one statement each for the whole cohort), and the saved views.
export { rosterAttemptTotals, rosterOccupancyTotals } from './agency/agent-roster-stats.js';
export type { RosterAttemptTotalsRow, RosterQueryable } from './agency/agent-roster-stats.js';
export { AgencyCompareReadRepository, agencyCompareReadRepository, COACHING_PROMISES_SQL, ZERO_CALLBACKS } from './agency/compare-reads.js';
export type { CompareCallbackClasses, CompareCohortScope, CompareDayCountRow, ComparePromiseRow, CompareRollupCodeRow } from './agency/compare-reads.js';
export { AgencyCompareViewRepository, agencyCompareViewRepository } from './agency/compare-view.repository.js';
export type { CompareViewContent, CompareViewCreateResult, CompareViewRecord, CompareViewScope, CompareViewUpdate } from './agency/compare-view.repository.js';
// Team performance (docs/team-performance.md): Compare's sources for the whole cohort, on one
// campaign or across the account, beside the roster's two statements on the read's own client.
export { AgencyTeamPerformanceReadRepository, agencyTeamPerformanceReadRepository } from './agency/team-performance-reads.js';
export type { TeamRollupCodeRow, TeamRollupDayRow, TeamScope } from './agency/team-performance-reads.js';
// Campaign templates (0067, docs/campaign-templates.md): the templates and their versions.
export { AgencyCampaignTemplateRepository, agencyCampaignTemplateRepository } from './agency/campaign-template.repository.js';
export type {
  CampaignTemplateArchiveResult,
  CampaignTemplateBasedOnRow,
  CampaignTemplateClearDefaultResult,
  CampaignTemplateContent,
  CampaignTemplateCreateResult,
  CampaignTemplateDefaultResult,
  CampaignTemplateReader,
  CampaignTemplateRecord,
  CampaignTemplateRef,
  CampaignTemplateReplaceResult,
  CampaignTemplateRestoreResult,
  CampaignTemplateScope,
  CampaignTemplateVersionRecord,
  CampaignTemplateVersionSummaryRecord,
} from './agency/campaign-template.repository.js';
export {
  AgencyServicePinnedCallerIdRepository,
  agencyServicePinnedCallerIdRepository,
} from './agency/service-pinned-caller-ids.repository.js';
export type {
  PinnedCallerId,
  PinnedCallerIdRemoval,
  ServiceCampaignPinnedCallerIds,
} from './agency/service-pinned-caller-ids.repository.js';
export {
  AgencyIntegrationLinkRepository,
  agencyIntegrationLinkRepository,
} from './agency/integration-link.repository.js';
export type {
  AgencyIntegrationLinkRecord,
  EventSweepFinish,
  EventSweepLink,
  IntegrationLinkCheck,
  IntegrationLinkIdentityColumns,
  IntegrationLinkInsert,
  IntegrationLinkInsertResult,
  IntegrationLinkScope,
  IntegrationLinkWriteResult,
  SealedKeyColumns,
} from './agency/integration-link.repository.js';
export { ActionRunRepository, actionRunRepository, ACTION_RUN_CLAIM_SQL, ACTION_RUN_LEASE_MS, ACTION_RUN_STATUS_CLAIM_SQL, ACTION_RUN_CHECKS_CAP, ACTION_RUN_CHECKS_STOP_AT } from './agency/action-run.repository.js';
export type { ActionRunAccepted, ActionRunAttemptFacts, ActionRunCampaignFacts, ActionRunClaimOptions, ActionRunInsert, ActionRunRecord, ActionRunSendFacts, ActionRunStatusMove, ActionRunTransportAnswer, ClaimedActionRun, ClaimedStatusCheck } from './agency/action-run.repository.js';
export { ActionRunLogRepository, actionRunLogRepository, actionRunLogStatement } from './agency/action-run-log.repository.js';
export type { ActionRunLogFilters, ActionRunLogInput, ActionRunLogRow } from './agency/action-run-log.repository.js';
// Phase 3 (docs/integrations.md MV111–MV116): the webhook receiver's de-dup, and the events' moves.
export { movesForwardSql } from './agency/action-run.repository.js';
export type { ActionRunEventResult, AutomationRunCheckWrite } from './agency/action-run.repository.js';
export {
  AgencyIntegrationEventRepository,
  agencyIntegrationEventRepository,
} from './agency/integration-event.repository.js';
export type { IntegrationEventResult } from './agency/integration-event.repository.js';
// Talking style coaching (docs/talking-style.md): each call's reading and "Not right?", the
// coaching plans, and the Coaching page's aggregate reads (run on the read's own client).
export { AgencyCallStyleRepository, agencyCallStyleRepository, STYLE_TAKEN_SINCE_SQL } from './agency/call-style.repository.js';
export type {
  CallStyleReading,
  CallStyleRecord,
  CallStyleSubject,
  CallStyleTokens,
  StyleCapTerms,
  StyleFeedbackCount,
  StyleFeedbackRecord,
  StyleDecisionOutcome,
  StyleUncappedDecision,
} from './agency/call-style.repository.js';
export { AgencyCoachingPlanRepository, agencyCoachingPlanRepository } from './agency/coaching-plan.repository.js';
export type {
  CoachingPlanChange,
  CoachingPlanCreateResult,
  CoachingPlanInsert,
  CoachingPlanListRecord,
  CoachingPlanRecord,
  CoachingPlanScope,
} from './agency/coaching-plan.repository.js';
export { AgencyCoachingReadRepository, agencyCoachingReadRepository } from './agency/coaching-reads.js';
export type {
  CoachingResultSource,
  CoachingScope,
  StyleAgentCounts,
  StyleAgentsRead,
  StyleArmCounts,
  StyleCoverageRow,
  StyleEvidenceCallKind,
  StyleEvidenceRequest,
  StyleEvidenceRow,
  StyleFacetCounts,
  StyleLinkRow,
  StyleMixRow,
  StylePaceRow,
  StyleRecentCallRow,
  StyleSoftPhoneOutcomeRow,
  StyleWeekConversion,
  StyleWeekCounts,
} from './agency/coaching-reads.js';
export { AgencyAgentRecordingRepository, agencyAgentRecordingRepository } from './agency/agent-recording.repository.js';
export type { AgentRecordingCall } from './agency/agent-recording.repository.js';
