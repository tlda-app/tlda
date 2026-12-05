#!/usr/bin/env node
/**
 * Unified tlda server.
 *
 * Single process serving:
 *   - Yjs WebSocket sync (ws://host:PORT/{room} or /yjs/{room})
 *   - Static file serving for doc assets (/docs/{name}/*)
 *   - Project management API (/api/*)
 *   - Built viewer SPA (catch-all → index.html)
 *   - Health endpoint (/health)
 *
 * Usage:
 *   node server/unified-server.mjs
 *
 * Environment:
 *   PORT       — listen port (default: 5176)
 *   HOST       — bind address (default: 0.0.0.0)
 *   PROJECTS_DIR — project storage (default: server/projects/)
 */

// First statement of the module body — and it must stay first. Everything above
// is static import evaluation, which produces no output at all, so under
// TLDA_STARTUP_TRACE this marker is the line that separates "still importing"
// from "importing finished". Below the refusal it would never print for a
// process that dies on the guard, which is one of the cases worth seeing.
markStartupPhase('server-body', 'mark')

if (!process.argv.includes('--i-am-tlda-cli')) {
  console.error('Use `tlda server start` to run the server. Do not run unified-server.mjs directly.')
  process.exit(1)
}

// First import: takes the broker password out of process.env before any other
// module runs or any worker or child is created. See broker-password.mjs.
import { defaultTexTarget, firstDeclaredRoot } from '../shared/document-roots.mjs'
import { brokerPasswordEnvironment } from './lib/broker-password-at-start.mjs'
import { APP_LANE_ADDRESS, APP_LANE_LABEL, buildCardRecipients, createUnattributedNotice, fallsBackToProjectAgents, workingAgentLookup, reportWorkingAgentLookup, tellAppLaneSafely } from './lib/build-card-recipients.mjs'
import { buildCardMetadata } from './lib/build-timings.mjs'
import { publishBuildCompletion } from './lib/build-completion.mjs'
import { launchMetadataDiffPatch, preserveRecordedLaunchMetadata } from './lib/agent-launch-metadata.mjs'
import { createSyncWarningNotices, daemonWarningSlot } from './lib/sync-warning-notices.mjs'
import { createFigureProseMemory, figureProseChangesInShadow } from './lib/figure-prose-lint.mjs'
import { normalizeTaskThreadCursor } from '../shared/task-thread-page.mjs'
import { fleetSearchLimit } from '../shared/fleet-search-limits.mjs'
import { GUIDANCE_PROJECT } from '../shared/guidance-project.mjs'
import { agentRowToSend, changedDaemonCapabilities, createOutageRowLedger, createRoutedDaemonKeys, daemonCapabilityEntries, seedAgentKeys, sendDaemonCapabilities } from './lib/agent-broadcast-key.mjs'
import { createFilterSubscriptions } from './lib/filter-subscriptions.mjs'
import { adoptClickedSourceDocument, clickedSourceOwner } from './lib/clicked-source-owner.mjs'
import { companionViewFormat } from './lib/reader-companion.mjs'
import { spaFallbackRefusal } from '../shared/spa-fallback-refusal.mjs'
import { coalesceInflight } from '../shared/inflight-coalesce.mjs'
import { addChatMark, removeChatMark, restatusChatMark } from '../shared/chat-marks.mjs'
import { observedTerminalReport } from '../shared/observed-terminal.mjs'
import './lib/observability/otel-node.mjs'
import express from 'express'
import { appAssetCacheControl, precompressedAssets } from './lib/app-assets.mjs'
import { gzipHtmlResponses } from './lib/gzip-html-responses.mjs'
import { createServer } from 'http'
import { createServer as createHttpsServer } from 'https'
import { createSecureContext } from 'tls'
import { WebSocketServer } from 'ws'
import { spawn, spawn as cpSpawn } from 'child_process'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
// Runtime guard: warn on execSync in server process (tmux commands still use it)
// TODO: migrate tmux commands to async exec, then ban execSync entirely
import path from 'path'
const { basename, dirname, join, resolve, relative, sep } = path
import { fileURLToPath } from 'url'
import fs from 'fs'
const { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync, openSync, statSync } = fs
import os from 'os'
const { homedir, hostname } = os
import { createHash, randomUUID } from 'crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { CONFIG_DIR, DEFAULT_PORT, getActiveEnvName, getFleetServerUrl, getRwToken, getServerUrl, hasTls, loadServerConfig, resolveConfig } from '../shared/config.mjs'
import { createLagProfiler } from './lib/lag-profiler.mjs'
import { createDataDiskHealth } from './lib/data-disk-health.mjs'
import { createContinuousProfiler } from './lib/continuous-profiler.mjs'
import { startMemorySampler } from './lib/memory-sampler.mjs'
import { createFleetFrameStallTracker, resolveStallMs } from './lib/fleet-frame-stalls.mjs'
import { createClientLogHandler } from './lib/client-log-sink.mjs'
import { createRuntimeErrorCardFanin } from './lib/runtime-error-card-fanin.mjs'
import { createClientProfileWindowHandler } from './lib/client-profile-window-sink.mjs'
import { startProfileDigestSchedule } from './lib/profile-digest-schedule.mjs'
import { createClientEvidenceStore, DEFAULT_MIN_FREE_BYTES } from './lib/client-evidence-store.mjs'
import { archiveServedSourceMaps, createSourceMapArchiveGate } from './lib/source-map-archive.mjs'
import { profileIdentity } from '../shared/client-profile-metadata.mjs'
import { createRotatingAppender } from '../shared/rotating-log.mjs'
import { BARE_METADATA, resolveAssetAsync } from '../shared/doc-assets.mjs'
import { hasSourceMapping, owningFormat, sourceFormat, viewFormat } from '../shared/document-formats.mjs'
import { resolveContainedPath } from './lib/path-containment.mjs'
import { resolvePublishedAssetPath } from './lib/site-lib-asset.mjs'
import { sendArtifactFile } from './lib/artifact-response.mjs'
import { canonicalizeDocsRequest, createClassroomOutputAssetGate, isPublicFrameworkAsset } from './lib/classroom-doc-assets.mjs'
import { isHomeworkHandoutPage, isSolutionPage, mayReadUnregisteredSolutions, solutionGateFailsClosed } from '../shared/solution-pages.mjs'
import { restrictCourseContent } from './lib/course-content-serving.mjs'
import { servePublishRawApp } from './lib/publish-raw-app.mjs'
import { collectHtmlArtifactPaths } from '../cli/lib/html-artifact-files.mjs'
import { solutionsVariantFileFor } from './lib/classroom-solution-variant.mjs'
import { serverOwnerUpsertRow } from './lib/server-owner-row.mjs'
import { resolveLocalImage } from '../shared/local-image.mjs'
import { formatDisplayTimestamp } from '../shared/display-time.mjs'
import { NOTIFICATION_MARKER, systemMessage } from '../shared/terminal-system-markers.mjs'
import { docsLinkRefusal, docsLinksInChat, lintChatOutbound } from '../shared/chat-linters.mjs'
import { parseDocPlaceFragment } from '../shared/doc-place.mjs'
import { listModels as listSpawnModels, resolveModelSpec } from '../agent-launch/models.mjs'
import { readDaemonConfig, readDaemonConfigForCwd, withDaemonModelAliases } from '../agent-launch/permission-ledger.mjs'
import { DEFAULT_SUBSCRIPTION_QUERY, DEFAULT_SUBSCRIPTION_POLICY, MINT_SLOTS } from '../shared/subscriptions.mjs'
import { labelsForAgent, parseFilter, parseMessageFilter, evalExpr } from '../shared/fleet-labels.mjs'
import { matchesModelSelector } from '../shared/model-alias-history.mjs'
import { agentNodesInMessageFilter, conjunctiveTimeWindow, filterExcludesSessions } from './lib/message-filter-sql.mjs'
import { parseAgentSelector as parseUnifiedAgentSelector } from '../shared/unified-filter-grammar.mjs'
import { documentProjectFilter, documentResultFilter, resultKindFilter, SEARCH_RESULT_KINDS } from '../shared/fleet-search-query.mjs'
// See the `model:` resolution in the fleet-search handler.
const MODEL_PREFILTER_MAX_AGENTS = 50
import { daemonHelloDecision } from '../shared/daemon-identity.mjs'
import { resolveServerIsolation } from '../shared/server-identity.mjs'
import { declareMainFileRoots, initProjectStore, listProjects, readProject, updateProject, getProjectsDir, projectDir as getProjectDir, liveProjectDir, readProjectPartsManifest, readClientSourceManifest, searchProjectContent, sourceLifecycleStore, resolveProjectName, renameProjectFiles, serializeProjectStoreOperation } from './lib/project-store.mjs'
import { createFormerNameRoutes } from './lib/former-name-routes.mjs'
import { createProjectRenameOperation } from './lib/project-rename-operation.mjs'
import { installCourseSitePostRoutes } from './routes/course-site-post.mjs'
import { configuredArtifactStoreRoot } from './lib/build-artifacts.mjs'
import { escapeSourcePartText, sourcePartHeader } from './lib/source-part-window.mjs'
import { projectRevisionStatus } from './lib/source-lifecycle.mjs'
import { createSourceGitStore } from './lib/source-git-store.mjs'
import { sendDaemonHelloProjectHeads } from './lib/daemon-hello-project-heads.mjs'
import { bookNeighboursForMember, configuredPrimaryBook, deriveBookCollections, mayBeLinkedBookMember, servedMemberTitle } from './lib/book-collections.mjs'
import { unpostedDecks, withUnpostedDecks } from './lib/unposted-decks.mjs'
import { courseLocationWarnings } from './lib/course-location-warning.mjs'
import { courseLockRows } from './lib/course-lock-rows.mjs'
import { clearSourceSyncConflicts, clearSourceSyncRefusal, describeStuckEntry, recordSourceSyncConflicts, recordSourceSyncRefusal, sourceConflictOwner, staleSourceSyncEntries } from './lib/source-sync-conflicts.mjs'
import { createSourceRoomDaemon, sourceRoomDaemonKey } from './lib/source-room-daemon.mjs'
import { sourcePartsIndex } from './lib/source-parts-index.mjs'
import { checkAgentDeckEdits } from './lib/agent-slide-preservation.mjs'
import { requireTeachingOperation } from '../shared/teaching-guard.mjs'
import { createGitSyncManager } from '../daemon/git-sync-manager.mjs'
import { clearSourceEditsForAgent, recordSourceEditActivity, recordSourceEditTurnEnded } from './lib/source-edit-activity.mjs'
import { killAllBuilds, setShadowMirrorHandler, adoptShadowHistoryRef, setCacheFailureNotifier } from './lib/build-runner.mjs'
import { createShadowMirrorRpcHandler } from './lib/shadow-mirror-rpc.mjs'
import { admitProposal, buildQueueDatabase, withBuildAdmissionsHeld, buildWorkState, initBuildDispatcher, keptPublicationTransactions, isViewedFromViewing, killAllDispatchedBuilds, notifyBuildViewingChanged, recoverBuildPublications, recoverProposalBuilds, serializedPublication, setAdmissionOutcomeNotifier, setBuildHeadNotifier, setBuildIsViewedProvider, setBuildViewingEntriesProvider } from './lib/build-dispatch.mjs'
import { migrateAllProjectParts } from './lib/migrate-project-parts.mjs'
import { createGitHttpHandler } from './lib/git-http.mjs'
import { parseHistorySeedRef } from '../shared/history-seed-ref.mjs'
import { selfBaseUrl } from '../shared/self-base-url.mjs'
import { listProposalRefs, parseDaemonProposalRef } from './lib/git-proposals.mjs'
import { createSourceProposalAdmissionConnectionDispatcher, createSourceProposalAdmissionHandler } from './lib/source-proposal-admission.mjs'
import { admitDaemonHeartbeat } from './lib/daemon-heartbeat-admission.mjs'
import { annotateIdleFreshness } from './lib/trusted-idle-freshness.mjs'
import { trustedIdleEntry } from './lib/trusted-idle.mjs'
import projectRoutes from './routes/projects.mjs'
import { createInFlightRequestTracker } from './lib/in-flight-request-tracker.mjs'
import { attachProjectInfoObservation } from './lib/http-project-info-observation.mjs'
import { markdownResponseTiming } from './lib/markdown-response-timing.mjs'
import { classroomPrincipal, createClassroomRouter, logClassroomRefusal, requireClassroomDocumentAccess, requireClassroomDocumentReader, serveReceivedClassroomSubmission } from './routes/classroom.mjs'
import { createClassroomSubmissionFiles } from './lib/classroom-submission-files.mjs'
import { ClassroomStore } from './lib/classroom-store.mjs'
import { installReviewedActionRoutes, installLegacyPromptResponseRoute, recordLegacyResponse } from './routes/reviewed-actions.mjs'
import { initAuth, isTokenGatingEnabled, resolveIdentity, extractToken, requireRead, requireOperatorWrite, loginRoute } from './lib/auth.mjs'
import { mayUseFleetSocket, sendFleetPush } from './lib/fleet-socket-access.mjs'
import { createHostedEvents } from './lib/hosted-events.mjs'
import { createFleetBroker, proxyBrokerUpgrade } from './lib/fleet-broker.mjs'
import { createHeldNotifications, heldNotificationTerms, HELD_NOTIFICATION_RETRY_MS } from './lib/held-notifications.mjs'
import { brokerHealthState, startDaemonBrokerLink } from './lib/daemon-broker-link.mjs'
import { createCliQueue, createRoutineFire } from './lib/claude-cloud-executors.mjs'
import { createCloudMachineWake } from './lib/cloud-machine-wake.mjs'
import { cloudLoginRouteForAgent } from './lib/cloud-login-route.mjs'
import { createCloudJoin } from './lib/cloud-join.mjs'
import { createCloudSessionReader, createCloudSessionStateReader } from './lib/claude-cloud-session-access.mjs'
import { createCloudLaunchWatch } from './lib/cloud-launch-watch.mjs'
import { createCloudLaunch } from './lib/cloud-launch.mjs'
import { createHostedDocuments } from './lib/hosted-documents.mjs'
import { hostedCompletionOwner, needsLocalAttachmentCopy, ownMailboxCompletionOwner } from './lib/hosted-completion-delivery.mjs'
import { readerFetchRefRecord } from './lib/reader-fetch-ref.mjs'
import { createHostedEventsRouter, requestMetaTracer } from './routes/hosted-events.mjs'
import { writeSentinel, writeSentinelWarning } from './lib/sentinel.mjs'
import { createPreviewDelivery } from './lib/preview-delivery.mjs'
import { reanimateNotificationText } from './lib/reanimate-notification.mjs'
import { projectSyncHealth as computeProjectSyncHealth, projectsSyncHealth as computeProjectsSyncHealth } from './lib/source-sync-state.mjs'
import { initSyncRooms, withRoomDisposed, allowCreatedProjectRoom, getOrCreateRoom, flushAllRooms, closeAllRooms, replayCachedSignals, onGlobalEvent, emitGlobalEvent, broadcastSignal, getRoomRecords, listActiveRooms, roomResidency, updateShape, putShape, replaceRoomSnapshot, assertTypedRoomRecord } from './lib/sync-rooms.mjs'
import { emitShapeChangedDebounced } from './lib/webhooks.mjs'
import { classroomRoomAccess } from '../shared/classroom-rooms.mjs'
import { roomAccessFor } from './lib/room-access.mjs'
import * as tldaFeedback from './lib/tlda-feedback.mjs'
import { injectBridge, injectSlidesBridge, injectChapterTitle } from './lib/html-injector.mjs'
import { resolveProjectDeckRContext } from './lib/deck-r-context.mjs'
import { DECK_DEPTH_PREF, mayWriteDeckDepth } from '../shared/deck-workflow.mjs'
import { injectPresentationSwitch } from './lib/presentation-switch.mjs'
import { markAppReaderShell } from './lib/app-link-access.mjs'
import { agentSpansCover, intersectAgentSpans, isChatHistoryEventType, resolveNameAt } from './lib/fleet-history.mjs'
import { FleetStoreClient } from './lib/fleet-store-client.mjs'
import { FleetSearchClient } from './lib/fleet-search-client.mjs'
import { appendSlowQueryLine } from './lib/slowquery-log.mjs'
import { agentsForTerminalWatchResume } from './lib/terminal-watch-resume.mjs'
import { applyNativeTaskEvents } from './lib/native-task-wrapper.mjs'
import { resolveMachine } from './lib/tailscale-peers.mjs'
import { CAPTURE_PANE_RPC_TIMEOUT_MS, createFleetRouter, RESOLVED_UPLOAD_DIR } from './routes/fleet.mjs'
import { createDaemonTransport } from './lib/daemon-transport.mjs'
import { previewCopyReceiverConfig, startPreviewCopyReceiver } from './routes/preview-copy.mjs'
import { createStaticPublicationRouter } from './lib/static-publication-router.mjs'
import { approvedReaderOrigins, classroomReaderCors, classroomReaderUrls, classroomSocketOriginAllowed, requestOrigin } from './lib/classroom-reader-session.mjs'
import { privatePageCapturePolicy, privatePageIdentityHeaders } from './lib/private-page-policy.mjs'
import { copyAttachmentsToUploadDir } from './lib/chat-attachment-store.mjs'
import { applyEmailPolicyDelivery, createEmailNotificationTransport, createSmtpTransport, startImapReceiver } from './lib/email-notification-transport.mjs'
import { buildRuntimeStatus } from './lib/runtime-status.mjs'
import { createAgentRuntimeStatusStore, RUNTIME_KIND, RUNTIME_STATUS } from './lib/agent-runtime-status.mjs'
import { createHumanPresenceTracker } from './lib/human-presence.mjs'
import { createIdentitySocketPresence } from './lib/identity-socket-presence.mjs'
import { createMintProgressNotice } from './lib/mint-owner-notice.mjs'
import { createViewingPresence } from './lib/viewing-presence.mjs'
import { createPresenceContext } from './lib/presence-context.mjs'
import { createAgentHookHandler, PRESENCE_HOOK_EVENTS, PRESENCE_FORCED_HOOK_EVENTS } from './lib/agent-hook.mjs'
import { pendingNativeSubagentNotifications, sanitizeNativeSubagentNamePart } from './lib/native-subagent-notifications.mjs'
import { resolveSpawnMachine, mintableProjects, SPAWN_MACHINE_PREF_KEY } from './lib/spawn-routing.mjs'
import { admitNeverJoinedVerdict, notifyOwningDaemonOfFailure } from './lib/never-joined-admission.mjs'
import { announceDeadIdentityLogin, deadIdentityRefusal } from './lib/dead-identity-login.mjs'
import { cancelStartupWaiters, isRetiredDuringLaunch } from './lib/kill-during-startup.mjs'
import { admitWakeBaseResolved } from './lib/wake-base-admission.mjs'
import { loginReturnNoticeHandover } from './lib/login-return-notice.mjs'
import { emitAgentDiedEvent } from './lib/agent-died-event.mjs'
import { buildSpawnMailboxStatus } from './lib/spawn-mailbox-status.mjs'
import { inheritedMintPlace, normalizeSpawnRelayInput } from './lib/spawn-relay-input.mjs'
import { spawnCallerId } from './lib/spawn-caller.mjs'
import { choiceTaskAnswer } from './lib/choice-task.mjs'
import { deliverWakeCompletion } from './lib/wake-completion.mjs'
import { resolveFreshSpawnAvailabilityModels } from './lib/spawn-availability-models.mjs'
import { appendTaskLifecycle, completeTaskLifecycle, transferTaskLifecycle } from './lib/task-lifecycle.mjs'
import { writeCandidateClip } from './lib/recording-publication.mjs'
import { livenessFromCheckAliveResult, runMoveAccountLifecycle, runWakeRouteLifecycle } from './lib/wake-route-lifecycle.mjs'
import { limitEvidenceAgents, limitedAccounts, usageLimitMoveTarget } from './lib/usage-limit-move.mjs'
import { isActualFleetActivity, isUsageLimitRefusal } from './lib/fleet-event-activity.mjs'
import { rejectMatchingWsRequests } from '../shared/fleet-transport.mjs'
import {
  createDaemonRpcSender,
  launchRpcOptions,
  spawnMailboxExpiryLine,
} from './lib/spawn-launch-rpc.mjs'
import { createFleetOperationTransport } from '../shared/fleet-operation-transport.mjs'
import { parsePermissionMode, permissionModeKeypresses } from '../agent-runtime/status-classifier.mjs'
import { isPlanModeResponse, planModeResponseKey } from './lib/plan-mode-response.mjs'
import { SpawnBounceError, SpawnLibrarian, resolveSpawnCollision } from '../shared/spawn-librarian.ts'
import { MailboxLibrarian } from '../shared/mailbox-librarian.ts'
import { trimTerminalSeedBlankRows } from '../shared/terminal-seed.mjs'
import { terminalSubmitReply } from './lib/terminal-submit.mjs'
import { TERMINAL_RECEIPT_TIMEOUT_MS } from '../shared/terminal-input-policy.mjs'
import { partialSkillReadSummaries, recordPartialSkillReads, skillReadRanges } from '../shared/partial-skill-reads.mjs'
import { daemonAddress } from '../shared/agent-move-target.mjs'
import { readBuildInfo } from './lib/build-info.mjs'
import { createServerPerfHistory } from './lib/server-perf-history.mjs'
import { proxyDeepgramVoice } from './lib/deepgram-voice-proxy.mjs'
import { resolveTimerParticipants, timerDeliveryFailureResult, timerTerminalInputFailureResult } from './lib/timer-routing.mjs'
import { ServerTimerScheduler } from './lib/timer-scheduler.mjs'
import { clearTrustedHeartbeatProbes, shouldSkipHeartbeatSweepForLag, shouldTerminateForMissedPong } from '../shared/fleet-ws-flow.mjs'
import {
  DELIVERY_CHANNELS,
  INBOX_STATUSES,
  batchUnitMissing,
  decideSubscriptionDelivery,
  promptestSubscriptionDelivery,
  normalizeDeliveryChannel,
  normalizeInboxStatus,
  normalizeMessagePriority,
  parseDurationMs,
  parsePriorityPhrase,
  pendingWakeTerms,
  channelSymptomTerms,
  validateDeliveryChannel,
} from '../shared/inbox-attention.mjs'
import {
  initializeRecipientRefs,
  isMaterializableAttachment,
  pendingAttachmentPlaceholder,
  setRecipientAttachmentState,
} from '../shared/inbox-reference-materialization.mjs'
import { formatMaterializationFailureNotification } from './lib/materialization-notifications.mjs'
import { createBackendLogger } from './lib/observability/logger.mjs'
import { markStartupPhase, traceStartupPhase, traceStartupPhaseSync } from '../shared/startup-trace.mjs'
import {
  createControlPlaneTraceStore,
  createTraceId,
  renderControlPlaneTraceMarkdown,
  traceIdFromFleetEvent,
} from './lib/observability/control-plane-trace.mjs'
import {
  buildTelemetryStatusSnapshot,
  renderTelemetryStatusMarkdown,
} from './lib/observability/telemetry-status.mjs'
import { buildVoicePipelineSnapshot } from './lib/observability/voice-pipeline.mjs'
import { daemonEventFailureIncident } from './lib/daemon-event-failures.mjs'
import { buildDaemonActivityRecord, configuredAgentPreambleRef, shouldStoreDaemonActivity, resolveActivityFileLinks } from './lib/daemon-activity-ingest.mjs'
import { parse as parseYaml } from 'yaml'
import {
  agentLivenessTraceResponse,
  createAgentLivenessTraceStore,
  recordLivenessProjection,
} from './lib/agent-liveness-trace.mjs'
import { createActivityDeliveryCounters, ACTIVITY_DELIVERY_STAGES } from '../shared/activity-delivery-counters.mjs'
import {
  ACTIVITY_HEALTH_BOUNDARIES,
  ACTIVITY_HEALTH_OK,
  ACTIVITY_HEALTH_UNAVAILABLE,
  activityHealthKey,
  activityHealthIncidentDecision,
  isActivityHealthOk,
} from '../shared/activity-health.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const fleetWsLog = createBackendLogger('fleet-ws')
const agentLivenessTrace = createAgentLivenessTraceStore()

const terminalBridgeLog = createBackendLogger('terminal-bridge')
const syncSignalLog = createBackendLogger('sync-signals')
const daemonEventLog = createBackendLogger('daemon-events')
const controlPlaneTraces = createControlPlaneTraceStore()
const serverActivityDeliveryCounters = createActivityDeliveryCounters({ origin: 'server' })
// Agents seen emitting activity with no seat row. Warn-once keys, so a seat
// binding that never lands doesn't reprint every few seconds — the daemon's own
// "pending daemon route rejected locally" loop wrote 431,202 lines that way on
// 2026-07-25 and buried the signal it was trying to give.
const daemonActivityDeliverySnapshots = new Map()
const SERVER_PERF_MAX_EVENTS = Number(process.env.TLDA_SERVER_PERF_MAX_EVENTS || 500)
const serverPerfEvents = []
const LIVE_PERF_MAX_SAMPLES = 250
const livePerfSamples = []
const livePerfByDoc = new Map()
const serverPerfHistory = createServerPerfHistory({ dir: join(CONFIG_DIR, 'profiles') })
const profileBuild = readBuildInfo(join(__dirname, 'build-info.json'))

function profileContext() {
  const tabs = new Map()
  for (const sample of livePerfSamples) {
    const data = sample.data
    if (!data?.tabId || Date.now() - Date.parse(sample.ts) > 300_000) continue
    tabs.set(data.tabId, { tabId: data.tabId, sessionId: data.sessionId || null,
      viewer: data.viewer || null, observedAt: sample.ts,
      loadedSha: data.appShell?.loadedSha || data.loadedSha || null,
      visibility: data.page?.visibilityState || null, focused: data.page?.focused ?? null })
  }
  return { serverBuild: profileBuild.ok ? profileBuild.buildInfo.gitSha : null,
    // These are observed sessions, not a claim that one caused the server stall.
    browserSessions: [...tabs.values()] }
}

function wsSummary() {
  const byKind = {}
  for (const ws of _trackedWs) {
    const kind = ws?._wsKind || 'unknown'
    byKind[kind] = (byKind[kind] || 0) + 1
  }
  return { total: _trackedWs.size, byKind }
}

function formatNameCollisions(collisions = []) {
  return collisions.map(c => {
    if (c.kind === 'pseudo_label') return `${c.name} is a reserved routing label`
    if (c.kind === 'server_owner') return `${c.name} is the server owner name`
    if (c.kind === 'self_id') return `${c.name} is this agent's durable id`
    return `${c.name} collides with ${c.kind}${c.agent_id ? ` on ${c.agent_id}` : ''}`
  }).join('; ')
}

function recordServerPerfEvent(type, detail = {}) {
  const event = {
    ts: new Date().toISOString(),
    t: performance.now(),
    type,
    detail,
    eventLoopLag: lastEventLoopLag,
    ws: wsSummary(),
  }
  serverPerfEvents.push(event)
  void serverPerfHistory.record(event)
  if (serverPerfEvents.length > SERVER_PERF_MAX_EVENTS) {
    serverPerfEvents.splice(0, serverPerfEvents.length - SERVER_PERF_MAX_EVENTS)
  }
}

// Running total of background jsonl-index failures. Because the jsonl-index
// handlers now ack immediately and index in the background (search-backfill is
// best-effort, decoupled from daemon request health — see the handlers), a
// failed index would otherwise be a SILENT search gap. This makes it loud +
// counted: distinctive log tag, a perf event, and a running total surfaced in
// activityDeliverySnapshot() so a gap is detectable and re-indexable.
const jsonlIndexBgFailures = { count: 0, entriesDropped: 0, lastError: null, lastAt: null, sessions: [] }
function recordJsonlIndexBgFailure(source, entries, e) {
  const sessions = [...new Set((entries || []).map(x => x?.session_id).filter(Boolean))]
  jsonlIndexBgFailures.count += 1
  jsonlIndexBgFailures.entriesDropped += (entries || []).length
  jsonlIndexBgFailures.lastError = e?.message || String(e)
  jsonlIndexBgFailures.lastAt = new Date().toISOString()
  jsonlIndexBgFailures.sessions = sessions
  console.error(`[jsonl-index-bg-fail] ${source}: background index of ${(entries || []).length} entries failed — SEARCH GAP (re-indexable), sessions=${sessions.join(',')}:`, e?.message || e)
  recordServerPerfEvent('jsonl-index-bg-fail', { source, entries: (entries || []).length, sessions, error: e?.message || String(e) })
}

const sourceRoomGitManagers = new Map()
function sourceRoomGitManager(project) {
  let manager = sourceRoomGitManagers.get(project)
  if (manager) return manager
  manager = createGitSyncManager({
    bindingsFile: join(getProjectDir(project), '.source-room', 'git-bindings.json'),
    daemonId: sourceRoomDaemonKey(project),
    preserveAcceptedBuildTree: true,
    // Room persistence includes unpublished conflicts. Only its reconciled
    // file transaction may publish; disk/index/startup/mirror are not choices.
    automaticEdits: false,
    // This manager owns only persisted source-room edit transactions. Machine
    // daemon recovery has no such origin evidence and stays unknown.
    recoveryOperation: 'edit',
    // The editor names itself on its socket and on a whole-file submission;
    // the room keeps the latest name per file. A save with no name (an older
    // client, an upload filing, a history restore) still stamps the gap.
    resolveProposalActor: ({ project: eventProject, members }) => {
      const actor = sourceRoomDaemon.editorFor(eventProject, members)
      return actor ? { actor } : { unknown: 'browser-actor-unwired' }
    },
    // The scheme has to be the LISTENER'S. These were hardcoded `http://`, so on
    // a TLS preview -- which is what `tlda-dev serve` stands up -- the server
    // talked to itself over a scheme it was not listening on. The push does not
    // error in a way anyone sees: it comes back `queued`, and no document ever
    // mounts, which is what has been blocking browser verification of anything
    // document-bound. See localServerBaseUrl, defined with the TLS detection.
    server: localServerBaseUrl(),
    token: process.env.TLDA_TOKEN_RW || getRwToken() || 'source-room-local',
    remoteUrlFor: name => new URL(`/git/${encodeURIComponent(name)}`, localServerBaseUrl()),
    // The browser path has no daemon control plane, so without this the
    // manager's default no-op would confirm nothing while reading as
    // success. This is the local equivalent of the source-proposal-admit
    // RPC: ref presence is verified before admission exactly as the RPC
    // does, and re-admission returns the existing row — so a resolved call
    // proves the exact revision queued, and anything else throws.
    onProposalSubmitted: async ({ project: eventProject, revision, proposalRef }) => {
      const parsed = parseDaemonProposalRef(proposalRef, sourceRoomDaemonKey(eventProject))
      if (!parsed || parsed.revision !== revision) throw new Error(`invalid proposal ref for ${eventProject}`)
      const git = await (await sourceLifecycleStore(eventProject)).gitRepository()
      const proposals = await listProposalRefs(git.gitDir)
      const proposal = proposals.find(item => item.ref === proposalRef && item.revision === revision)
      if (!proposal) throw new Error(`${eventProject}: proposal ref is not present`)
      await admitProposal({ project: eventProject, ...proposal })
    },
    // A refusal or failure of the room's save goes to the open rooms, where the
    // editor's status line shows it. Without this the manager's report had no
    // listener and the editor stayed at "Syncing..." (measured 2026-10-21).
    onSyncRefused: async ({ project: eventProject, reason }) => {
      sourceRoomDaemon.noteSyncRefused(eventProject, reason)
    },
    // Every refused save is told, not one per half hour: the editor's status
    // line answers each save, so a repeat of the same refusal is the answer.
    syncRefusalReminderMs: 0,
  })
  sourceRoomGitManagers.set(project, manager)
  return manager
}

const sourceRoomDaemon = createSourceRoomDaemon({
  checkAgentEdits: args => checkAgentDeckEdits({ ...args, fleetStore }),
  projectDir: getProjectDir,
  readProject,
  sourceLifecycleStore,
  readClientSourceManifest,
  gitSyncManagerForProject: sourceRoomGitManager,
  closeGitSyncManager: async project => {
    const manager = sourceRoomGitManagers.get(project)
    if (!manager) return
    await manager.closeAll()
    sourceRoomGitManagers.delete(project)
  },
  recordHeldEdit: recordSourceSyncRefusal,
  clearHeldEdit: clearSourceSyncRefusal,
  serializedPublication,
})

function activityDeliverySnapshot() {
  return {
    jsonlIndexBgFailures,
    server: serverActivityDeliveryCounters.snapshot(),
    daemons: [...daemonActivityDeliverySnapshots.entries()].map(([daemonKey, snapshot]) => ({
      daemonKey,
      ...snapshot,
    })),
  }
}

const serverIsolation = resolveServerIsolation({ env: process.env, scriptPath: fileURLToPath(import.meta.url) })
if (serverIsolation.refuseReason) {
  console.error(serverIsolation.refuseReason)
  process.exit(1)
}

// Load .env from project root (for MYSCRIPT_APP_KEY, etc.)
try {
  const _envFile = join(__dirname, '..', '.env')
  const _envContent = readFileSync(_envFile, 'utf8')
  let _envCount = 0
  for (const line of _envContent.split('\n')) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)/)
    if (m && !process.env[m[1]]) { process.env[m[1]] = m[2].trim(); _envCount++ }
  }
  if (_envCount > 0) console.log(`[env] Loaded ${_envCount} vars from ${_envFile}`)
} catch (e) { console.warn('[env] Failed to load .env:', e.message) }

const PORT = process.env.PORT || DEFAULT_PORT
const HOST = process.env.HOST || '0.0.0.0'
const PROJECTS_DIR = process.env.PROJECTS_DIR || join(__dirname, 'projects')
// The current name of a project `name` used to be called, or null when
// `name` is a project now or never was one (S1's resolver).
async function renamedProject(name) {
  if (await fs.promises.access(join(PROJECTS_DIR, name, 'project.json')).then(() => true, () => false)) return null
  const resolved = await resolveProjectName(name).catch(() => null)
  return resolved?.former ? resolved.current : null
}
const classroomStore = new ClassroomStore()


// Initialize stores
await traceStartupPhase('init-project-store', () => initProjectStore(PROJECTS_DIR))
// Records from before every document was a declared root (project-store
// declareMainFileRoots): their main file becomes one, once, before any daemon
// reads roots from this server.
await traceStartupPhase('declare-main-file-roots', () => declareMainFileRoots())
// The source-Part reverse index is the inverse of every parts manifest.
for (const { name } of await listProjects()) {
  try { sourcePartsIndex.load(name, (await readProjectPartsManifest(name)).parts) }
  catch (error) { console.error(`[source-parts] ${name}: parts manifest unreadable; its source windows will not live-update: ${error.message}`) }
}
initSyncRooms(PROJECTS_DIR, {
  onSignalFailure: reportSyncSignalFailure,
  onShapeChanged: emitShapeChangedDebounced,
})
initBuildDispatcher()

// Fleet store (SQLite-backed agent registry + chat).
// TLDA_FLEET_DB overrides the default path — used by integration tests
// to isolate from the live /tmp/fleet.db.
const fleetStore = new FleetStoreClient(process.env.TLDA_FLEET_DB, {
  taskDoc: true,
  taskDocOptions: { projectsDir: PROJECTS_DIR },
})
await traceStartupPhase('fleet-store-ready', () => fleetStore.ready())
const existingTldaIdentity = await fleetStore.getAgent('fleet:tlda')
await fleetStore.upsertAgent({
  id: 'fleet:tlda',
  friendly_name: 'tlda',
  registered_at: existingTldaIdentity?.registered_at || new Date().toISOString(),
  dead: false,
  human: false,
})
if (process.env.TLDA_TEST_THROW_ON_FULL_ROSTER === '1') {
  for (const method of ['getAliveAgents', 'getAliveAgentsPage']) {
    const original = fleetStore[method]?.bind(fleetStore)
    if (!original) continue
    fleetStore[method] = async (...args) => {
      throw new Error(`test full roster call blocked: ${method}`)
    }
  }
}
const fleetSearchStore = new FleetSearchClient(fleetStore.dbPath)
await fleetSearchStore.ready()
const fleetOperationContext = new AsyncLocalStorage()
let serverTimerScheduler = null

const TASK_DOC_STARTUP_FLUSH_DELAY_MS = Number(process.env.TLDA_TASK_DOC_STARTUP_FLUSH_DELAY_MS ?? -1)
function scheduleStartupTaskDocFlush() {
  if (TASK_DOC_STARTUP_FLUSH_DELAY_MS < 0) return
  setTimeout(() => {
    Promise.resolve(fleetStore.flushTaskDocs?.()).catch(e => {
      console.warn(`[task-doc] startup flush failed: ${e.message}`)
    })
  }, TASK_DOC_STARTUP_FLUSH_DELAY_MS).unref?.()
}
scheduleStartupTaskDocFlush()

const SESSION_BACKFILL_STARTUP_DELAY_MS = Number(process.env.TLDA_SESSION_BACKFILL_STARTUP_DELAY_MS || 60_000)

const HOT_OP_WARN_MS = Number(process.env.TLDA_HOT_OP_WARN_MS || 50)
const inFlightRequestTracker = createInFlightRequestTracker()
const sourceProposalAdmissionHandler = createSourceProposalAdmissionHandler({
  parseDaemonProposalRef,
  sourceLifecycleStore,
  listProposalRefs,
  admitProposal,
  updateProject,
  recordServerPerfEvent,
  slowThresholdMs: HOT_OP_WARN_MS,
  // A save admitted from a checkout can end its "not published".
  onAdmitted: ({ project }) => emitGlobalEvent('sync-changed', { name: project }),
  renamedProject,
})
const eventLoopDelay = monitorEventLoopDelay({ resolution: 20 })
const stopMemorySampler = startMemorySampler()
eventLoopDelay.enable()
let lastEventLoopLag = { maxMs: 0, meanMs: 0, at: Date.now() }
let lastHeartbeatLagAt = 0
setInterval(() => {
  lastEventLoopLag = {
    maxMs: Number(eventLoopDelay.max) / 1e6,
    meanMs: Number(eventLoopDelay.mean) / 1e6,
    at: Date.now(),
  }
  if (lastEventLoopLag.maxMs >= WS_HEARTBEAT_LAG_GRACE_MS) lastHeartbeatLagAt = lastEventLoopLag.at
  if (lastEventLoopLag.maxMs >= HOT_OP_WARN_MS) {
    console.warn(`[event-loop-lag] max=${lastEventLoopLag.maxMs.toFixed(1)}ms mean=${lastEventLoopLag.meanMs.toFixed(1)}ms`)
    recordServerPerfEvent('event-loop-lag', {
      maxMs: lastEventLoopLag.maxMs,
      meanMs: lastEventLoopLag.meanMs,
    })
  }
  eventLoopDelay.reset()
  inFlightRequestTracker.tick()
}, 1000).unref()

// The lag numbers above say WHEN the loop stalled but never WHAT stalled it, and
// the per-query `[slowquery]` logger cannot close that gap: it thresholds each
// query at 25ms, so 190 x 4ms is invisible, and it wraps only `.all()`/`.get()`,
// so synchronous `.run()` writes are never measured at all. The sampler sees the
// thread itself, so a stall names its own cause without anyone being attached.
// The profile itself: every window written to disk as a `.cpuprofile`, quiet
// windows included, so a question about any recent interval can be answered
// afterwards by speedscope or profview. The lag profiler below is supplemental
// to this — it keeps a slice around a stall and nothing else.
const continuousProfiler = createContinuousProfiler({ dir: join(CONFIG_DIR, 'profiles'), context: profileContext,
  maxFiles: Infinity, retentionMs: 14 * 24 * 60 * 60 * 1000, compress: true })
continuousProfiler.start().catch(e => {
  console.error('[profiler] FAILED TO START — no profile will be recorded:', e)
  recordServerPerfEvent('profiler-start-failed', { error: e?.message || String(e) })
})

const lagProfiler = createLagProfiler({ dir: join(CONFIG_DIR, 'lag-profiles'), context: profileContext })
lagProfiler.start().catch(e => {
  // A diagnostic failing to start must not take the server down with it, but it
  // must not go quiet either — a sampler everyone believes is running and isn't
  // is worse than none. Loud on the log AND in the perf ring that
  // /api/diagnostics/live-perf serves, so its absence is discoverable.
  console.error('[lag-profiler] FAILED TO START — stalls will not be captured:', e)
  recordServerPerfEvent('lag-profiler-start-failed', { error: e?.message || String(e) })
})

// One line per fleet-search over TLDA_SEARCH_REQUEST_LOG_MS (default 1000),
// to stdout and slowquery.log beside the store's, the search pool's and the
// document search's lines. requestId joins it to their lines for the same
// search. Leg timings and counts only: no query text.
function recordSlowFleetSearch(clock, context, outcome) {
  const ms = performance.now() - clock.startedAt
  if (ms < Number(process.env.TLDA_SEARCH_REQUEST_LOG_MS || 1000)) return
  const phases = Object.fromEntries(Object.entries(clock.phases).map(([name, value]) => [name, Math.round(value)]))
  const entry = {
    ts: new Date().toISOString(), kind: 'fleet-search', ms: Math.round(ms), ...outcome, phases,
    requestId: context?.requestId || null, caller: context?.caller || null, surface: context?.surface || null,
  }
  console.warn(`[slowquery] fleet-search ${JSON.stringify(entry)}`)
  appendSlowQueryLine(entry, 'fleet-search')
}

async function measureHotOp(label, details, fn) {
  const start = performance.now()
  try {
    return await fn()
  } finally {
    const ms = performance.now() - start
    if (ms >= HOT_OP_WARN_MS) {
      const suffix = details ? ` ${details}` : ''
      console.warn(`[hot-op] ${label} ${ms.toFixed(1)}ms${suffix} lag_max=${lastEventLoopLag.maxMs.toFixed(1)}ms lag_mean=${lastEventLoopLag.meanMs.toFixed(1)}ms`)
      recordServerPerfEvent('hot-op', { label, details, durationMs: ms })
    }
  }
}

function logWsClose(kind, ws, code, reason) {
  if (code === 1006 || lastEventLoopLag.maxMs >= HOT_OP_WARN_MS) {
    const identity = ws?._daemonKey || ws?._tldaAgentId || ws?._agentFilter || ws?._connId || 'unknown'
    console.warn(`[ws-close] kind=${kind} code=${code} identity=${identity} reason=${reason || ''} lag_max=${lastEventLoopLag.maxMs.toFixed(1)}ms lag_mean=${lastEventLoopLag.meanMs.toFixed(1)}ms`)
    recordServerPerfEvent('ws-close', { kind, code, identity, reason: reason || '' })
  }
}

// Name provenance: stamp each event/result row with the friendly name its
// sender/recipient ACTUALLY held at the row's timestamp (via name_history),
// plus the current name when it has since changed. Resolution lives here on the
// server where the DB is — the MCP and client just display fromName/toName and
// always pair them with the durable fleet id. Mutates rows in place and returns
// them. A null period name means the agent was nameless then (reach it by id).
// A thread is a few dozen agents talking across thousands of rows, so the same
// ids repeat constantly and the work should be proportional to the agents, not
// to the rows. One call fetches every participant's name spans and current
// name; everything after that is in memory. Nothing outlives the request, so a
// rename has nothing to invalidate.
//
// This replaced a per-row lookup that ran `nameAt` + `getAgent` for each of
// from/to/agentId on every row, against a limit of 5,000 — up to 30,000
// synchronous point queries to render one events reply, each `getAgent`
// hydrating an entire agent to read one column.
//
// The historical name is time-dependent and must NOT be memoized on id alone:
// that would collapse an agent's distinct historical names into whichever
// resolved first and silently rewrite history in every thread view. Resolving
// against the spans keeps every instant distinct.
async function stampNames(rows) {
  if (!Array.isArray(rows)) return rows
  const names = await fleetStore.nameSpansFor(
    rows.flatMap(r => [r.from, ...(r.recipients || []), r.agentId]),
  )
  const nameAt = (id, timestamp) => {
    const entry = names.get(id)
    const at = resolveNameAt(entry, timestamp)
    const current = entry?.current ?? null
    return { at, now: current !== at ? current : null }
  }
  const stamp = (r, id, nameKey, nowKey) => {
    if (!id) return
    const { at, now } = nameAt(id, r.timestamp)
    r[nameKey] = at
    if (now !== null) r[nowKey] = now
  }
  for (const r of rows) {
    stamp(r, r.from, 'fromName', 'fromNameNow')
    // Every recipient keeps its own name-at-time, so a group send renders each
    // member with the name that member actually held when it was sent — the
    // same provenance the single recipient had, not a current-name lookup.
    const recipients = r.recipients || []
    r.toNames = recipients.map(id => nameAt(id, r.timestamp).at)
    r.toNamesNow = recipients.map(id => nameAt(id, r.timestamp).now)
    stamp(r, r.agentId, 'agentName', 'agentNameNow')
  }
  return rows
}

// A source project's new head reaches the open source-Part windows onto its
// changed paths through the destinations' existing narrow reload signal
// (`signal:project-parts-changed`, which reloads only the listed windows).
async function notifySourcePartWindows(project, revision) {
  if (!sourcePartsIndex.pathsOf(project).length) return
  const git = await (await sourceLifecycleStore(project)).gitRepository()
  const blobs = new Map((await git.readManifest(revision)).map(entry => [entry.path, entry.sha256]))
  const timestamp = Date.now()
  for (const window of sourcePartsIndex.changed(project, blobs)) {
    broadcastSignal(`doc-${window.destination}`, 'signal:project-parts-changed', { files: [window.outputFile], timestamp })
  }
}

// Fleet state: in-memory
const wsFleetClients = new Set()            // active /ws/fleet connections
const FLEET_FRAME_ACCESS_EPOCH = Symbol('fleet-frame-access-epoch')
const agentFleetConnections = new Map()     // agent_id -> latest /ws/fleet connection

// Daemon connections — keyed by machine_id:env_name. Each value is the live WS
// for that daemon config lane. Used for RPC routing and agent updates.
const daemonConnections = new Map()         // machine_id:env_name -> ws
setBuildHeadNotifier(async (project, revision, acceptSeq = null) => {
  // NOT awaited. This notifier runs inside the worker's `publishBuildInstance`
  // RPC, which the worker abandons after PARENT_RPC_TIMEOUT_MS (240s) and then
  // reports as a build failure. Delivery also starts before source-room sync:
  // that independent notification can fail after publication, and must not
  // keep the successfully built revision off the separate preview frontend.
  void previewDelivery.deliver(project, revision, acceptSeq)
  await sourceRoomDaemon.headChanged(project, revision)
  await notifySourcePartWindows(project, revision).catch(error =>
    console.error(`[source-parts] ${project}@${revision}: open windows were not told of this revision: ${error.message}`))
  const message = JSON.stringify({ type: 'head-changed', project, revision })
  for (const ws of daemonConnections.values()) {
    if (ws.readyState !== 1) continue
    try { ws.send(message) } catch {
      // The disconnected daemon receives the same head on its next hello.
    }
  }
})
// The build scheduler reads viewed-ness through this: whether `project` —
// and, for a document row, `document` among its open sources — is viewed
// right now, off the live viewing presence the browsers report.
// Every open connection counts, so a second tab never demotes the first's.
// `viewingPresence` is declared below; this closure only runs at build
// time, long after module init.
setBuildIsViewedProvider((project, document) => isViewedFromViewing(viewingPresence.connectionContexts(), project, document))
setBuildViewingEntriesProvider(() => viewingPresence.connectionContexts())
setAdmissionOutcomeNotifier(detail => publishAdmissionOutcome(detail))

/**
 * Deliver a published revision to the environment that mirrors it.
 *
 * Driven by the post-publish notifier: an event that already fires when a
 * revision becomes the published head. Nothing polls and nothing is held
 * between builds.
 *
 * `previewDelivery` maps project name to destination environment, so this acts
 * on the projects a deployment names rather than on every build it runs.
 *
 * Not exactly-once: a repeat is possible and harmless. Promotion verifies the
 * bundle head against the revision requested and reports `promoted: false`
 * when the destination already holds that render, so a repeat writes nothing.
 *
 * The route, not the CLI: `tlda project promote` prints its refusal and exits
 * zero, so a caller reading its status would record a delivery that did not
 * happen.
 */
const previewDelivery = createPreviewDelivery({
  loadServerConfig,
  resolveEnvironmentOrigin: getServerUrl,
  activeEnvironment: getActiveEnvName,
  writeSentinelWarning,
})

const SOURCE_BINDING_REGISTRY_PATH = process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH
  || join(CONFIG_DIR, 'server-source-bindings.json')

function readSourceBindingRegistry() {
  try {
    return existsSync(SOURCE_BINDING_REGISTRY_PATH)
      ? JSON.parse(readFileSync(SOURCE_BINDING_REGISTRY_PATH, 'utf8'))
      : { version: 1, bindings: {} }
  } catch (error) {
    console.error(`[source-bindings] registry read failed: ${error.message}`)
    return { version: 1, bindings: {} }
  }
}

function writeSourceBindingRegistry(registry) {
  mkdirSync(dirname(SOURCE_BINDING_REGISTRY_PATH), { recursive: true })
  const pending = `${SOURCE_BINDING_REGISTRY_PATH}.pending-${process.pid}-${randomUUID()}`
  writeFileSync(pending, `${JSON.stringify(registry, null, 2)}\n`)
  const pendingFd = openSync(pending, 'r')
  try { fs.fsyncSync(pendingFd) } finally { fs.closeSync(pendingFd) }
  fs.renameSync(pending, SOURCE_BINDING_REGISTRY_PATH)
  const registryFd = openSync(SOURCE_BINDING_REGISTRY_PATH, 'r')
  try { fs.fsyncSync(registryFd) } finally { fs.closeSync(registryFd) }
  const parentFd = openSync(dirname(SOURCE_BINDING_REGISTRY_PATH), 'r')
  try { fs.fsyncSync(parentFd) } finally { fs.closeSync(parentFd) }
}

function recordDaemonSourceBindings(daemonKey, reported) {
  const registry = readSourceBindingRegistry()
  for (const [bindingId, row] of Object.entries(registry.bindings || {})) {
    if (row.daemonKey === daemonKey) delete registry.bindings[bindingId]
  }
  const reportedAt = new Date().toISOString()
  for (const binding of reported || []) {
    if (!binding?.bindingId || !binding?.project) continue
    registry.bindings[binding.bindingId] = {
      bindingId: binding.bindingId,
      project: binding.project,
      daemonKey,
      reportedAt,
      // Display metadata only. Older daemons omit it; directories stay local.
      ...((binding.pickerParent === null || typeof binding.pickerParent === 'string')
        ? { pickerParent: binding.pickerParent } : {}),
      ...(binding.kind === 'git' ? { kind: 'git' } : {}),
      ...(binding.kind === 'git' && typeof binding.remote === 'string' ? { remote: binding.remote } : {}),
      ...(binding.kind === 'git' && ['fast-forward', 'auto-merge', 'tlda-project'].includes(binding.mirrorMode) ? { mirrorMode: binding.mirrorMode } : {}),
    }
  }
  writeSourceBindingRegistry(registry)
  broadcastEvent('projects-updated', {})
}

function sourceBindingsForProject(project) {
  return Object.values(readSourceBindingRegistry().bindings || {})
    .filter(binding => binding.project === project)
    .sort((a, b) => a.bindingId.localeCompare(b.bindingId))
}

async function sendProjectSourceDaemon(project, operation, params = {}) {
  const bindings = sourceBindingsForProject(project).filter(binding => !params.bindingId || binding.bindingId === params.bindingId)
  if (!bindings.length) throw new Error(`Project ${project} has no source checkout binding`)
  const failures = []
  for (const binding of bindings) {
    if (!daemonConnections.has(binding.daemonKey)) continue
    try {
      return await sendDaemonEphemeral(binding.daemonKey, operation, { ...params, project }, { timeoutMs: 120000 })
    } catch (error) {
      failures.push(`${binding.daemonKey}: ${error.message}`)
    }
  }
  throw new Error(failures.length
    ? `No source daemon could answer for ${project}: ${failures.join('; ')}`
    : `No source daemon is connected for ${project}`)
}

function sourceBindingForDaemon(bindingId, daemonKey) {
  if (!bindingId || !daemonKey) return null
  const binding = readSourceBindingRegistry().bindings?.[bindingId] || null
  return binding?.daemonKey === daemonKey ? binding : null
}
const daemonWelcomeSeenAt = new Map()       // machine_id:env_name -> last successful hello setup

function daemonTerminalInputAllowed(daemonKey) {
  const ws = daemonConnections.get(daemonKey)
  return ws?._capabilities?.terminalInputAllowed === true
}

// Each daemon's transport state, projected into its agents' rows on the way
// out rather than written into every one of them.
// A cloud machine's route never says hello: its session runs in Anthropic's
// cloud. serverRuntimeConfig is read on each call; it is defined further down.
const daemonTransport = createDaemonTransport({
  helloless: daemonKey => Object.hasOwn(serverRuntimeConfig.cloudMachines || {}, String(daemonKey).split(':')[0]),
})

// A route whose key no daemon ever greets has no daemon behind it: nothing
// there holds the agent's process, so nothing there can kill it, capture its
// pane, list its native children or hibernate it. The route itself stays --
// delivery to such a seat goes by its route -- but every path that reaches for
// the agent's process asks this first, rather than each path knowing which
// kinds of machine have no daemon.
function daemonless(daemonKey) {
  return !!daemonKey && daemonTransport.get(daemonKey) === null
}

// The course lock's mirror (shared/course-lock.mjs). Membership is decided
// here and sent to each daemon, which writes one file per local agent for the
// tool hook to read; no tool call reaches the server. Sent when a daemon
// connects, and again, coalesced per daemon, whenever an input can have moved:
// an agent minted, logged in or re-routed; a binding set; a project changed.
const courseLockSyncTimers = new Map()

function scheduleCourseLockSync(daemonKey = null, delayMs = 500) {
  for (const key of daemonKey ? [daemonKey] : [...daemonConnections.keys()]) {
    if (!key || courseLockSyncTimers.has(key)) continue
    courseLockSyncTimers.set(key, setTimeout(() => {
      courseLockSyncTimers.delete(key)
      syncCourseLock(key).catch(e => console.warn(`[course-lock] sync to ${key} failed: ${e?.message || e}`))
    }, delayMs).unref?.() ?? true)
  }
}

async function syncCourseLock(daemonKey) {
  if (!fleetStore || daemonless(daemonKey) || daemonConnections.get(daemonKey)?.readyState !== 1) return
  const courseProject = configuredPrimaryBook()
  const knownProjects = (await listProjects()).map(project => project.name)
  const { collections } = courseProject ? await deriveBookCollections() : { collections: [] }
  const rows = courseLockRows({
    daemonKey, courseProject, knownProjects, collections,
    agents: await fleetStore.getAliveAgents(),
    parents: app.locals.projectPickerParents?.() || {},
  })
  await sendDaemonEphemeral(daemonKey, 'sync-course-lock', { courseProject, rows }, { timeoutMs: 10_000 })
}

async function processRoute(agentId) {
  const route = agentId ? await fleetStore?.getAgentDaemonRoute?.(agentId) : null
  return route && !daemonless(route.daemon_key) ? route : null
}

function agentWithTerminalCapability(agent) {
  if (!agent) return agent
  const daemonKey = agent.route_daemon_key
  return { ...agent, terminalInputAllowed: daemonKey ? daemonTerminalInputAllowed(daemonKey) : false }
}

function agentWithDaemonCapabilities(agent) {
  return agent && daemonTransport.projectAgent(agentWithTerminalCapability(agent))
}

// The agents panel renders an agent's subscriptions in its expanded row, so the
// rows travel with the agent on both paths that carry one to the browser — the
// page and the delta. A delta replaces the whole agent object client-side, so a
// field present on only one path would disappear the moment an agent moved.
//
// Every subscription is a row now, including the default the agent asked for at
// login, so there is nothing to synthesise here and nothing that could disagree
// with what the matcher does. That matters more than the saved code: the panel
// is the instrument Skip uses to tell whether any of this works, and while the
// floor existed it displayed `to:fleet:<id>` as though that were the rule that
// delivered the message when nothing evaluated that string at all. What it shows
// now is the row the matcher reads.
// The subscriptions a mint asks for, as they arrive from the daemon.
//
// A daemon that sends none gets the mint slots — not as a floor, but because a
// mint with nothing at all is a daemon too old to know about this, and an agent
// nobody can reach is worse than one holding rows it may delete. They are
// ordinary rows either way: visible in the panel, evaluated by the matcher, and
// removable, because "if someone wants to, like, have their agents be
// completely unaddressable, that's their fucking choice."
function normalizeMintSubscriptions(sent) {
  const defaultSlots = MINT_SLOTS.map(slot => ({
    query: slot.query,
    notification_policy: slot.policy || DEFAULT_SUBSCRIPTION_POLICY,
  }))
  if (!Array.isArray(sent)) return defaultSlots
  const wanted = sent
    .map(s => (typeof s === 'string'
      ? { query: s, notification_policy: DEFAULT_SUBSCRIPTION_POLICY }
      : { query: s?.query, notification_policy: s?.notification_policy || s?.policy || DEFAULT_SUBSCRIPTION_POLICY }))
    .filter(s => typeof s.query === 'string' && s.query.length > 0)
  return wanted.length ? wanted : defaultSlots
}

function agentWithSubscriptions(agent, byOwner) {
  if (!agent) return agent
  return { ...agent, subscriptions: (byOwner?.[agent.id] || []).map(s => ({ ...s, origin: 'held' })) }
}

// Gate 1 observability: correlates one daemon WS connection attempt across
// server and client logs, keyed by client-minted `connection_attempt_id`
// (echoed back in daemon-welcome alongside ws._wsSessionId). Observability
// only — no new liveness authority, no self-poll, no delivery-policy change.
// Content-free: no token, URL query, session/resume/terminal capability.
function traceGate1(stage, detail) {
  console.log(`[gate1-trace] ${stage} ${JSON.stringify({ ts: new Date().toISOString(), ...detail })}`)
}

function startHelloOperationTiming(helloTrace, operation, detail = {}) {
  const operationTimings = helloTrace?.operationTimings
  if (!Array.isArray(operationTimings)) return null
  const timingContext = { ...helloTrace }
  delete timingContext.operationTimings
  delete timingContext.daemon_key
  delete timingContext.boot_id
  delete timingContext.connection_attempt_id
  delete timingContext.ws_session_id
  const startedAt = performance.now()
  return (completionDetail = {}) => operationTimings.push({
    ...timingContext,
    ...detail,
    ...completionDetail,
    operation,
    await_wall_ms: performance.now() - startedAt,
  })
}

// Runtime status truth. Positive process evidence remains true until the daemon
// explicitly reports absence/death. A missing heartbeat, a daemon disconnect,
// or copied route state does not fabricate hibernation.
const runtimeStatusStore = createAgentRuntimeStatusStore({
  onHostedExpiry: (agentId, atMs) => {
    fleetStore.recordRuntimeState(agentId, { kind: RUNTIME_KIND.AI, status: RUNTIME_STATUS.HIBERNATING }, new Date(atMs).toISOString())
      .catch(e => console.error(`[runtime-status] hosted expiry write failed: ${e?.message || e}`))
  },
  onChange: agentId => {
    syncRuntimeProjection(agentId).catch(e => console.error(`[runtime-status] projection refresh failed for ${agentId}: ${e?.message || e}`))
    if (typeof broadcastState === 'function') broadcastState(agentId)
  },
})
fleetStore.setRuntimeProjector(agent => runtimeStatusStore.project(agent))

async function syncRuntimeProjection(agentId) {
  const agent = await fleetStore.getAgent(agentId)
  if (!agent) return
  await fleetStore.refreshAgentLiveness(agentId, agent.runtime_status)
}

const humanPresence = createHumanPresenceTracker({
  onEdge: ({ humanId, status, atMs }) => {
    const source = status === RUNTIME_STATUS.HERE
      ? 'browser-connections-0-to-1'
      : 'browser-connections-1-to-0'
    runtimeStatusStore.markHumanPresence(humanId, status, source, { atMs })
    fleetStore.recordRuntimeState(
      humanId,
      { kind: RUNTIME_KIND.HUMAN, status },
      new Date(atMs).toISOString(),
    ).catch(e => console.error(`[human-presence] durable state write failed for ${humanId}: ${e?.message || e}`))
  },
})

// The presence line handed to agents by their hooks (/api/fleet/hook-status).
// Defined here, before broadcastEvent can run, because broadcastEvent feeds it.
const presenceContext = createPresenceContext({
  liveHumans: () => fleetStore.liveHumans(),
  lookupHuman: (agentId, humanIds) => fleetStore.resolveMostRecentSpokenHuman(agentId, humanIds),
  isHere: humanId => humanPresence.connectionCount(humanId) > 0,
  presenceSince: humanId => runtimeStatusStore.evidenceFor(humanId)?.human_presence_at_ms ?? null,
  viewingFor: humanId => viewingPresence.latestFor(humanId),
})

// Awake, projected from the agent ROW. It used to take an id and call back
// into the store for a seat — per check — while both of its callers already
// held the agent and its seat a couple of lines above. The seat facts now ride
// the row, so this looks nothing up.
// The two facts the store needs to count the roster, and the reason they are
// assembled at the call site rather than kept anywhere: they are inputs to one
// computation. `liveEvidenceIds` is the agents for which the daemon/process has
// supplied positive evidence without a later explicit negative observation.
function rosterCountInputs() {
  return { liveEvidenceIds: runtimeStatusStore.aliveAgentIds(), humanHereIds: humanPresence.hereIds() }
}

// How long a freshly reserved shell is allowed to take to reach `login()`.
// One constant, used by the spawn librarian's wedged-spawn detector and by
// requestWake's still-starting test, so the two cannot drift into disagreeing
// about when a mint has failed.
const SPAWN_LOGIN_DEADLINE_MS = Number(process.env.TLDA_SPAWN_LOGIN_DEADLINE_MS || 60_000)

function isReservedShellAgent(agent) {
  return !!agent?.metadata?.shell
}

// A reserved shell inside its login deadline is STILL STARTING: its process is
// being made right now, and anything that reports it as unreachable races the
// mint that is already running. Past the deadline it has FAILED to start, and it
// is then simply an agent with no MCP socket -- which is `no-channel`, exactly
// what a hibernating agent is, and the daemon's business rather than ours.
//
// `last_seen` is the right clock for this ONE question and for nothing else: the
// reserve-shell handler writes it at the moment the shell is reserved, so its
// age is the age of the reservation. See docs/naming-errata.md for why that
// column answers nothing about liveness.
function reservedShellStillStarting(agent) {
  if (!isReservedShellAgent(agent)) return false
  const reservedAtMs = timestampMs(agent.last_seen) || timestampMs(agent.registered_at)
  if (reservedAtMs == null) return false
  return Date.now() - reservedAtMs < SPAWN_LOGIN_DEADLINE_MS
}

function markAgentAlive(agentId, now = Date.now(), detail = {}) {
  const wasAlive = runtimeStatusStore.evidenceFor(agentId)?.liveness === 'alive'
  const evidence = runtimeStatusStore.markAlive(agentId, detail.source || 'server-positive-evidence', { ...detail, atMs: now })
  if (evidence?.liveness !== 'alive') return
  if (!wasAlive) {
    fleetStore.recordRuntimeState(agentId, { kind: RUNTIME_KIND.AI, status: RUNTIME_STATUS.AWAKE }, evidence.liveness_at)
      .catch(e => console.error(`[liveness] runtime status write failed for ${agentId}: ${e?.message || e}`))
  }
}

function markAgentNotAlive(agentId, detail = {}) {
  const previousLiveness = runtimeStatusStore.evidenceFor(agentId)?.liveness
  const evidence = detail.unknown
    ? runtimeStatusStore.markUnknown(agentId, detail.source || 'runtime-unknown', detail)
    : runtimeStatusStore.markNotAlive(agentId, detail.source || 'runtime-negative-evidence', detail)
  if (evidence?.liveness === 'alive') return Promise.resolve(false)
  if (detail.unknown) return Promise.resolve(false)
  const durableWrite = detail.durableRecorded || previousLiveness === evidence.liveness
    ? Promise.resolve()
    : fleetStore.recordRuntimeState(agentId, { kind: RUNTIME_KIND.AI, status: detail.status || RUNTIME_STATUS.HIBERNATING }, evidence.liveness_at)
  // Most observation callers are fire-and-forget; lifecycle callers await the
  // original promise below so a failed durable transition cannot acknowledge
  // success. This side catch keeps ignored observation writes from becoming
  // unhandled rejections without weakening the awaited result.
  durableWrite.catch(e => console.error(`[liveness] runtime status write failed for ${agentId}: ${e?.message || e}`))
  clearSourceEditsForAgent(agentId)
  clearEphemeralState(agentId)
  return durableWrite
}

// An agent with no daemon to report its process -- a cloud session -- is alive
// while its own MCP process holds a socket logged in as it. The grace keeps a
// transport reconnect from reading as the session ending.
const daemonlessSeatPresence = createIdentitySocketPresence({
  socketKey: '_tldaDaemonlessSeatId',
  graceMs: 60_000,
  onPresent: (agentId, atMs) => markAgentAlive(agentId, atMs, { source: 'cloud-mcp-connected' }),
  onAbsent: (agentId, atMs) => {
    // A seat retired meanwhile was already recorded dead; this is no verdict on it.
    void fleetStore.getAgent(agentId).then(agent => {
      if (agent && !agent.dead) return markAgentNotAlive(agentId, { source: 'cloud-mcp-disconnected', reason: 'cloud-mcp-socket-closed', atMs })
    }).catch(e => console.error(`[liveness] cloud seat ${agentId} disconnect not recorded: ${e?.message || e}`))
  },
})

function recordExplicitCheckAliveLiveness(liveness) {
  const agentId = liveness?.agent_id
  if (!agentId) return
  const atMs = Date.parse(liveness.ts) || Date.now()
  const detail = {
    source: 'daemon-check-alive',
    state: liveness.state,
    reason: liveness.reason,
    pid: liveness.pid,
    atMs,
  }
  if (liveness.state === 'alive') markAgentAlive(agentId, atMs, detail)
  else if (liveness.state === 'dead' || liveness.state === 'wedged') markAgentNotAlive(agentId, detail)
  else markAgentNotAlive(agentId, { ...detail, unknown: true })
}

// Which agents this daemon connecting or dropping changes the route state of.
//
// The route projection is indexed by daemon, so this does not scan the roster.
async function refreshRuntimeRoutesForDaemon(daemonKey) {
  if (!daemonKey) return
  const seated = await fleetStore.getAgentsByDaemonKey(daemonKey)
  const affected = seated.filter(agent => agent && !agent.human).map(agent => agent.id)
  if (affected.length) broadcastState(affected)
}


// Every accepted WebSocket is tracked until its ordinary close/error event.
// The heartbeat below terminates transport connections that stop answering
// trusted pings. Browser process and session ownership stays on the client
// machine; the server does not inspect or kill client processes.
const _trackedWs = new Set()

function trackWs(ws, meta) {
  ws._wsKind = meta.kind            // 'sync' | 'fleet'
  ws._wsDocName = meta.docName || null
  ws._wsSessionId = meta.sessionId
  ws._wsRemoteAddr = meta.remoteAddr
  ws._wsConnectedAt = Date.now()
  // Liveness is client evidence, never an artefact of when the server happened
  // to run its heartbeat sweep. A stalled event loop can delay a whole sweep.
  ws._wsLastPongAt = Date.now()
  ws._wsLastPingAt = 0
  recordServerPerfEvent('ws-open', {
    kind: ws._wsKind,
    doc: ws._wsDocName,
    sessionId: ws._wsSessionId,
    remoteAddr: ws._wsRemoteAddr,
  })
  ws.on('pong', () => { ws._wsLastPongAt = Date.now() })
  _trackedWs.add(ws)
  if (meta.kind !== 'sync') {
    ws.on('message', () => {
      if (ws._wsKind === 'fleet') ws._wsLastPongAt = Date.now()
    })
  }
  const cleanup = () => {
    recordServerPerfEvent('ws-cleanup', {
      kind: ws._wsKind,
      doc: ws._wsDocName,
      sessionId: ws._wsSessionId,
      connectedForMs: Date.now() - ws._wsConnectedAt,
    })
    _trackedWs.delete(ws)
  }
  ws.on('close', cleanup)
  ws.on('error', cleanup)
}

// --- WebSocket heartbeat ---
// Detect half-open connections (laptop sleep, network change) that TCP won't
// notice for minutes. Server pings every 30s; if a client doesn't pong before
// the next ping, terminate the socket. TLDraw's ClientWebSocketAdapter
// reconnects automatically once the close fires.
const WS_HEARTBEAT_INTERVAL_MS = 30_000
const WS_HEARTBEAT_LAG_GRACE_MS = Number(process.env.TLDA_WS_HEARTBEAT_LAG_GRACE_MS || 1000)
const WS_HEARTBEAT_LAG_COOLDOWN_MS = Number(process.env.TLDA_WS_HEARTBEAT_LAG_COOLDOWN_MS || WS_HEARTBEAT_INTERVAL_MS * 2)
let nextHeartbeatSweepDueAt = Date.now() + WS_HEARTBEAT_INTERVAL_MS
setInterval(() => {
  const now = Date.now()
  const sweepDelayMs = Math.max(0, now - nextHeartbeatSweepDueAt)
  nextHeartbeatSweepDueAt = now + WS_HEARTBEAT_INTERVAL_MS
  // A delayed sweep is evidence of server-side starvation, not client death.
  // Preserve existing sockets and require a fresh trusted ping before any
  // later termination, instead of killing the whole fleet in a catch-up burst.
  if (shouldSkipHeartbeatSweepForLag(
    lastEventLoopLag.maxMs,
    WS_HEARTBEAT_LAG_GRACE_MS,
    lastHeartbeatLagAt,
    now,
    WS_HEARTBEAT_LAG_COOLDOWN_MS,
    sweepDelayMs,
  )) {
    if (sweepDelayMs >= WS_HEARTBEAT_LAG_GRACE_MS) lastHeartbeatLagAt = now
    clearTrustedHeartbeatProbes(_trackedWs)
    console.warn(`[heartbeat] skipping sweep during/recent event-loop lag max=${lastEventLoopLag.maxMs.toFixed(1)}ms delay=${sweepDelayMs.toFixed(1)}ms`)
    recordServerPerfEvent('heartbeat-skip-lag', {
      lagMaxMs: lastEventLoopLag.maxMs,
      sweepDelayMs,
      cooldownMs: WS_HEARTBEAT_LAG_COOLDOWN_MS,
    })
    return
  }
  for (const ws of _trackedWs) {
    if (ws.readyState !== 1) continue
    // Stopgap (transport-unification): give EVERY socket kind the same 2× grace
    // fleet already had, so a live-but-jittery daemon/terminal/sync socket isn't
    // reaped at 30s. Observed: a healthy Mini daemon was terminated at 45s of
    // no-pong under event-loop/Tailscale jitter, tearing down cards + watcher
    // push. The client watchdogs (ResilientWS 90s, browser heartbeat) still
    // reconnect if a socket is genuinely dead; this only stops false kills.
    const heartbeatIntervalMs = WS_HEARTBEAT_INTERVAL_MS * 2
    if (shouldTerminateForMissedPong(ws._wsLastPongAt, ws._wsLastPingAt, now, heartbeatIntervalMs)) {
      console.log(`[heartbeat] terminating unresponsive ${ws._wsKind} ws=${ws._wsSessionId} doc=${ws._wsDocName || '-'}`)
      recordServerPerfEvent('heartbeat-terminate', {
        kind: ws._wsKind,
        doc: ws._wsDocName,
        sessionId: ws._wsSessionId,
        lastPongAgoMs: ws._wsLastPongAt ? now - ws._wsLastPongAt : null,
        lastPingAgoMs: ws._wsLastPingAt ? now - ws._wsLastPingAt : null,
      })
      if (ws._wsKind === 'daemon' && ws._daemonKey) {
        traceGate1('heartbeat-terminate', {
          daemon_key: ws._daemonKey,
          boot_id: ws._bootId,
          connection_attempt_id: ws._connectionAttemptId,
          ws_session_id: ws._wsSessionId,
          lastPongAgoMs: ws._wsLastPongAt ? now - ws._wsLastPongAt : null,
        })
      }
      ws.terminate()
      continue
    }
    ws._wsLastPingAt = now
    ws.ping()
  }
}, WS_HEARTBEAT_INTERVAL_MS).unref()

// Server owner — the human running this server process. Used as fallback
// identity for MCP agents and CLI operations. Browser users identify
// themselves via WS 'login' (returning) or 'register' (new human) messages.
const SERVER_OWNER_NAME = process.env.TLDA_USER || (() => { try { return os.userInfo()?.username } catch { return 'user' } })()
const SERVER_OWNER_ID = `fleet:${SERVER_OWNER_NAME}`
const SERVER_BOOT_ID = Date.now()   // unique per server start; daemon uses this to detect restarts
// How far before a reconnecting panel's newest row a post-restart catch-up
// starts reading; see subscribe-filter.
const CATCH_UP_OVERLAP_MS = 60_000
// Pending RPCs awaiting a daemon `rpc-reply`. Keyed by RPC id.
// Each entry is the shared ws-request-policy shape plus { machine_id, env_name }.
const pendingRpcs = new Map()
const DAEMON_RPC_RECONNECT_GRACE_MS = Number(process.env.TLDA_DAEMON_RPC_RECONNECT_GRACE_MS || 15_000)
const pendingRpcFailureTimers = new Map()

// ---------- Plan mode approval tracking ----------
//
// When a terminal frame shows the Claude Code plan mode approval prompt
// ("Would you like to proceed?"), we fire a plan_approval fleet event and
// track the pending approval so Skip's voice response can be routed back
// as a keystroke to the correct agent's tmux pane.
//
// keyed by agent_id -> { agent_id, eventId }
const pendingPlanApprovals = new Map()

// Chat idempotency cache: _tempId → { eventIds, recipients, receipts, ts }
// Prevents duplicate DB rows when the browser retries a timed-out send.
const _chatTempIds = new Map()
const _chatTempInflight = new Map()
const CHAT_TEMPID_TTL_MS = 60_000

// Spawn in-flight guard: operation_id -> the pending performSpawnRelay promise.
// A spawn that outlives the MCP client's FLEET_DURABLE_SEND_DEADLINE_MS (15s)
// gets retried by the client's own durable-send outbox ~1s later under the
// SAME operation_id. The outer clientOperationId dedup below only catches an
// ALREADY-COMPLETED spawn (it reads getTransportOperationResult, written by
// reply() only after performSpawnRelay finishes) -- nothing marked "in
// flight" before that, so a retry landing while the first spawn is still
// running started a second, fully independent performSpawnRelay for the same
// requested name, which collided with the first and got name-rotated into a
// spurious duplicate agent (2026-08-17: every recent mint under load produced
// exactly this ~16s-later, first-letter-decremented shadow agent). Same
// synchronous check-then-set shape as _chatTempInflight above.
const _spawnInflight = new Map()
setInterval(() => {
  const cutoff = Date.now() - CHAT_TEMPID_TTL_MS
  for (const [k, v] of _chatTempIds) { if (v.ts < cutoff) _chatTempIds.delete(k) }
}, 30_000).unref?.()

// Work that has not reached a paper, and how long it has been waiting.
//
// Skip's criterion for sync: "the goal is to not lose fucking data." Git is the
// floor, so the only losable edit is one that never got there -- sitting on a
// laptop that was refused, or in an editor room whose checkpoint failed. Both
// are recorded when they happen; neither writes anything at the moment it
// becomes old, so something has to look at the clock. This is that.
//
// One store call rather than a file read per project, and it logs nothing at
// all while nobody is stuck, which is almost always.
const SOURCE_SYNC_STUCK_MS = Number(process.env.TLDA_SOURCE_SYNC_STUCK_MS || 30 * 60_000)
const SOURCE_SYNC_SWEEP_MS = Number(process.env.TLDA_SOURCE_SYNC_SWEEP_MS || 5 * 60_000)
let lastStuckSourceSyncKeys = ''
async function sweepStuckSourceSync() {
  try {
    const stuck = staleSourceSyncEntries(await listProjects(), SOURCE_SYNC_STUCK_MS)
    // Say it when it changes, not every five minutes forever. A line repeated
    // until somebody mutes it is a line nobody reads.
    const key = stuck.map(entry => `${entry.project}\0${entry.stuckKey || entry.ownerKey}\0${entry.file}`).join('|')
    if (key === lastStuckSourceSyncKeys) return
    lastStuckSourceSyncKeys = key
    if (stuck.length === 0) {
      console.warn('[source-sync-stuck] nothing is waiting any more')
      return
    }
    for (const entry of stuck) console.warn(`[source-sync-stuck] ${describeStuckEntry(entry)}`)
    recordServerPerfEvent('source-sync-stuck', {
      count: stuck.length,
      oldestWaitingMs: stuck[0]?.waitingMs ?? null,
      unknownAge: stuck.filter(entry => entry.waitingMs == null).length,
      entries: stuck.slice(0, 20).map(entry => ({
        project: entry.project, file: entry.file, waitingMs: entry.waitingMs, reason: entry.reason || null,
      })),
    })
  } catch (error) {
    // The instrument must never be the thing that takes the server down.
    console.error(`[source-sync-stuck] sweep failed: ${error?.message || error}`)
  }
}
setInterval(() => { void sweepStuckSourceSync() }, SOURCE_SYNC_SWEEP_MS).unref?.()

const _subscriptionBatchWakes = new Map()
const INTERNAL_ATTACHMENTS_STORED = Symbol('internal-email-attachments-stored')

function wakeHarnessKind(agent) {
  return agent?.metadata?.kind || agent?.metadata?.harness || agent?.kind || agent?.harness || null
}

function wakeEnterDelayMs(agent) {
  return wakeHarnessKind(agent) === 'codex' ? 400 : 0
}

function wakeNotifyDelayMs(agent) {
  return wakeHarnessKind(agent) === 'claude' ? 2000 : 0
}

function wakeNotifyReadyTimeoutMs(agent) {
  return 90_000
}

function timestampMs(value) {
  if (!value) return null
  const ms = Date.parse(String(value))
  return Number.isFinite(ms) ? ms : null
}

// When the agent went away, for the "you were away N" notice.
//
// The durable span FIRST, and `last_seen` only as a fallback. `last_seen` is
// rewritten on the way back in, before the returning agent logs in, so by the
// time this runs the absence it is supposed to measure has been erased --
// measured 2026-09-12 on two agents, one told "1 minute" after eight and one
// told nothing at all after six. `runtime_status_history` is not touched by the
// wake, so the span still knows.
function agentAwaySinceMs(agent, status = RUNTIME_STATUS.HIBERNATING) {
  return timestampMs(fleetStore?.lastRuntimeStatusSince?.(agent?.id, status))
    || timestampMs(agent?.last_seen)
    || timestampMs(agent?.registered_at)
}

function formatAwayDuration(ms) {
  if (!Number.isFinite(ms) || ms < 60_000) return 'less than a minute'
  const units = [
    ['day', 24 * 60 * 60_000],
    ['hour', 60 * 60_000],
    ['minute', 60_000],
  ]
  for (const [name, size] of units) {
    const n = Math.floor(ms / size)
    if (n >= 1) return `${n} ${name}${n === 1 ? '' : 's'}`
  }
  return 'less than a minute'
}

// Below this, an agent was not away — it reconnected. Without this gate every
// reconnect would be met with "You were hibernating for less than a minute",
// which is both false and the kind of noise that teaches agents to stop reading
// their own login output.
//
// The previous note here said `last_seen` "is advanced by heartbeats while an
// agent runs, so a genuine hibernation leaves it stale by the length of the
// hibernation". BOTH HALVES WERE FALSE and the gate was reading that column.
// `last_seen` has one live writer for an agent (`GET /api/my-task`); and a
// hibernation does not leave it stale, because the way back in rewrites it
// before login. So this gate was comparing against a timestamp minted during
// the wake and suppressing the notice for genuinely long absences -- measured
// 2026-09-12, a six-minute hibernation produced no notice at all. It now reads
// the durable hibernating span, which the wake does not touch.
//
// It is the same threshold `formatAwayDuration` already uses to give up and say
// "less than a minute" — deliberately, so the notice can never print that phrase
// in the hibernating case. One number, one meaning.
const RETURN_NOTICE_MIN_AWAY_MS = 60_000

function agentReturnNoticeIfAway(agent) {
  if (agent?.metadata?.shell) return null
  const sinceMs = agentAwaySinceMs(agent)
  if (!sinceMs) return null
  if (Date.now() - sinceMs < RETURN_NOTICE_MIN_AWAY_MS) return null
  return agentReturnNotice(agent)
}

function agentReturnNotice(agent, status = 'hibernating', { reanimated = false } = {}) {
  const sinceMs = agentAwaySinceMs(agent, status)
  const duration = sinceMs ? formatAwayDuration(Date.now() - sinceMs) : 'an unknown amount of time'
  return systemMessage(reanimated
    ? `You were killed ${duration} ago and reanimated. Your open tasks were retired when you were killed.`
    : `You were ${status} for ${duration}.`)
}

async function waitForAgentDaemonRoute(agentId, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const seat = await fleetStore.getAgentDaemonRoute?.(agentId)
    if (seat) return seat
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  return await fleetStore.getAgentDaemonRoute?.(agentId) || null
}

async function reanimateAgent(agentQuery) {
  if (!agentQuery) throw new Error('reanimate requires agent')
  const before = await fleetStore.findAgentStored?.(agentQuery) || await fleetStore.findAgent(agentQuery)
  if (!before) {
    const err = new Error('agent not found')
    err.status = 404
    throw err
  }
  if (before.human) {
    const err = new Error('cannot reanimate a human')
    err.status = 400
    throw err
  }
  if (!before.dead) {
    const err = new Error(`${before.friendly_name || before.id} is not dead`)
    err.status = 409
    throw err
  }
  // `findAgentStored` intentionally returns the durable agent row. The owning
  // daemon is a separate durable address, so read it from its authority.
  const ownerRoute = await fleetStore.getAgentDaemonRoute?.(before.id)
  const daemonKey = ownerRoute?.daemon_key || null
  if (!daemonKey) {
    // "No daemon address" describes the symptom and hides the next action. A
    // route can be restored when the owning daemon announces agent-route, but
    // reanimate cannot choose a daemon until the server has that route.
    const err = new Error(
      `${before.friendly_name || before.id} has no daemon route on the server. ` +
      `The owning daemon may still hold the route and can re-establish it by ` +
      `announcing agent-route; reanimate cannot continue until that happens.`
    )
    err.status = 409
    throw err
  }
  const ownerDaemon = daemonConnections.get(daemonKey)
  if (!ownerDaemon || ownerDaemon.readyState !== 1) {
    const err = new Error(`No fleet-daemon connected for ${daemonKey}`)
    err.status = 503
    throw err
  }

  // Clearing `dead` IS the reanimate. It is the explicit request, it is honoured
  // immediately, and nothing after this point un-clears it.
  //
  // Skip, 2026-08-19 03:27 EDT: "An agent should never be marked dead. Unless
  // someone explicitly fucking requests that." And on this path specifically:
  // "A failed reanimate is a failed wake … if you reanimate an agent and it
  // doesn't work, on a process level, you have a fucking hibernating agent."
  //
  // So a wake that fails after this leaves a live row with no process, and that
  // is not a new state to be afraid of — it is what `hibernating` already means.
  // The `markDead` that used to sit in the catch below was an unrequested write
  // of the one flag only a request may set, and it undid what the caller had
  // just asked for.
  const revived = await fleetStore.markAlive(before.id)
  noteDaemonCapabilitiesChanged({ routes: true })
  // Clearing `dead` is the reanimate; clearing the daemon's retirement is the
  // other half of it. Before the wake below, deliberately: `rpcWake` refuses a
  // retired row, so a wake sent first would be refused by the flag this request
  // is in the middle of lifting.
  await retireAgentOnOwningDaemon(before.id, 'reanimated', { retired: false })
  broadcastState(before.id)
  let spawnResult
  try {
    // Bounded for the same reason as the drain's wake below: this is the same
    // unbounded 'wake' RPC, and an unanswered one here hangs the reanimate
    // request rather than the fleet-wide drain. The report names the drain; the
    // defect is the operation, and it has two call sites.
    spawnResult = await sendDaemonDurable(daemonKey, 'wake', { fleet_id: before.id }, wakeRpcOptions())
    if (!spawnResult?.ok) {
      throw new Error(spawnResult?.error || spawnResult?.reason || 'daemon returned ok:false with no reason')
    }
  } catch (e) {
    // Skip's words, and both halves in his order: what failed, then what state
    // you are in. "the wake phase of the reanimate failed. Agent left
    // hibernating." The second sentence is the one that saves the caller from
    // guessing at the consequence — it says the next verb is `wake` without
    // requiring them to know the model.
    //
    // "Hibernating" is reported without a qualifier because the route survives:
    // `markDead` does not touch `agent_daemon_routes` (only `removeAgent` does),
    // and `reanimate` refuses to start at all without a route. The daemon's
    // next verdict establishes the state; nothing is asserted here.
    broadcastState(before.id)
    throw new Error(
      `the wake phase of the reanimate failed for ${before.friendly_name || before.id}. ` +
      `Agent left hibernating: ${e.message}`
    )
  }
  const nextSeat = await waitForAgentDaemonRoute(before.id)
  if (!nextSeat?.daemon_key) throw new Error(`reanimate for ${before.id} did not establish a daemon route`)
  const noticeText = agentReturnNotice(before, 'dead', { reanimated: true })
  // Step 1: park it where login will hand it over. The reanimated agent's own
  // login is the delivery, and unlike the broadcast below it actually arrives —
  // §S1 established that `sendWakeNudge` emits a `channel-notification` with no
  // `wake_ack_id`, which every MCP drops, so the retry, the backoff, the route
  // refresh and the final throw underneath are all machinery around a message
  // that has never been delivered.
  //
  // The reanimate notice is handed over by `login()`. Parked here, delivered
  // there.
  //
  // What used to sit at this point was `sendReanimateNoticeWithRetry` around
  // `sendWakeNudge`, which broadcast a `channel-notification` carrying no
  // `wake_ack_id` — and the MCP delivers such a frame to nobody. So the two
  // attempts, the 500ms backoff, the route refresh, the final throw, and a
  // catch that reported the agent as running-but-untold were all machinery
  // around a message that had never once arrived. The reanimated agent is told
  // when it logs in, which is the only moment it can be told anything.
  await fleetStore.updateAgentMeta?.(before.id, { pendingReturnNotice: noticeText })
  // Step 2: prompt it. Parking the notice is not enough on its own: a resumed
  // session waits for input and never calls login() unprompted, and mail sent
  // while it was dead published nothing. See server/lib/reanimate-notification.mjs.
  const prompt = await publishAgentNotification(revived || before,
    reanimateNotificationText(await fleetStore.getInboxDeliveryCount?.(before.id)), null, {})
  if (!prompt.ok) console.warn(`[reanimate] ${before.id}: the prompt to log in was not published: ${prompt.error || prompt.reason}`)
  await measureHotOp('fleet-ws lifecycle reanimate insert', `agent=${before.id}`, () => fleetStore.insertEventRecord({
    type: 'lifecycle',
    timestamp: new Date().toISOString(),
    from: before.id,
    to: before.id,
    text: 'agent reanimated',
    unread: false,
  }, { notify: false }))
  broadcastState(before.id)
  return {
    ok: true,
    agent_id: before.id,
    agent: revived.friendly_name || before.id,
    notice: noticeText,
    notified: !!prompt.ok,
    wake: spawnResult,
  }
}

async function taskInboxStatusFor(agentId) {
  const status = (await fleetStore?.getAgent?.(agentId))?.metadata?.inboxStatus
  return normalizeInboxStatus(status)
}

// A notification is one line, so the message it previews cannot bring its own
// line breaks along: a quoted second line arrives unmarked and reads back as
// something Skip typed at the terminal.
function taskWakePreview(raw, max = 120) {
  const s = String(raw || '').replace(/\s+/g, ' ').trim()
  return s.length > max ? `${s.slice(0, max)}… (${s.length - max} more characters)` : s
}

async function taskDelegateWakeText(description, agentId, from) {
  const name = from ? (await fleetStore.getAgent?.(from))?.friendly_name || from : 'someone'
  return `${NOTIFICATION_MARKER} Check your inbox(). You have a task from ${name}: ${taskWakePreview(description)}`
}

// detectPlanApproval removed — plan detection is handled by the daemon

// Fuzzy match Skip's reply to an affirmative or negative.
// Returns '1' (approve) or '3' (reject) — matching Claude Code's numbered menu.
function matchApprovalResponse(text) {
  const t = text.trim().toLowerCase()
  // Negative — check first so "no go ahead" isn't misread as affirmative
  if (/\b(no|nope|stop|cancel|wait|hold on|don'?t|not yet|abort|reject|denied)\b/.test(t)) return '3'
  if (/\b(yes|yeah|yep|yup|go ahead|do it|approve|proceed|proceed|sounds good|let'?s go|sure|absolutely|okay|ok)\b/.test(t)) return '1'
  return null
}

/**
 * Send an RPC to the daemon owning a specific machine and wait for its
 * reply. Returns a promise that resolves with `result` or rejects with an
 * Error. If no daemon is connected for `machineId`, rejects synchronously
 * with a `NoDaemonError` so callers can return 503 immediately.
 *
 * Resilient callers reuse one request id across reconnect attempts. The daemon
 * binds that id to the operation and canonical payload, then replays the result
 * without repeating the side effect. The caller's deadline remains authoritative.
 */
const daemonRpcSender = createDaemonRpcSender({
  daemonConnections,
  daemonWelcomeSeenAt,
  pendingRpcs,
  waitForDaemonReady: (key, deadlineMs) => waitForDaemonReady(key, deadlineMs),
  isTransientRpcError: e => isTransientRpcError(e),
  logSpawnDaemonMiss: (key, context, detail) => logSpawnDaemonMiss(key, context, detail),
  reconnectGraceMs: DAEMON_RPC_RECONNECT_GRACE_MS,
})

function sendDaemonRpcAttempt(machineId, op, params = {}, opts = {}) {
  return daemonRpcSender.attempt(machineId, op, params, opts)
}

function rpcErrorMessage(error) {
  if (typeof error === 'string') return error
  if (error?.message && typeof error.message === 'string') return error.message
  try { return JSON.stringify(error) } catch { return String(error) }
}

function rpcReplyError(msg) {
  const error = new Error(rpcErrorMessage(msg.error))
  if (msg.reason) error.reason = msg.reason
  if (msg.code) error.code = msg.code
  return error
}

function logSpawnDaemonMiss(machineId, context, detail = {}) {
  if (!daemonWelcomeSeenAt.has(machineId)) return
  const ageMs = Date.now() - daemonWelcomeSeenAt.get(machineId)
  console.error(`[spawn-route] no routable daemon at spawn after welcome: machine_id=${machineId} age_ms=${ageMs} has_ws=${detail.hasWs ?? 'unknown'} ready_state=${detail.readyState ?? 'unknown'} route=${detail.route || 'unknown'} context=${context}`)
}

// When a daemon WS drops, fail any in-flight RPCs that targeted it. The
// HTTP caller decides whether to retry. A short grace prevents one heartbeat
// flap from synchronously rejecting every in-flight request for that daemon.
function failPendingRpcsForDaemon(machineId, envName, reason = 'daemon disconnected') {
  const key = daemonAddress(machineId, envName)
  if (pendingRpcFailureTimers.has(key)) return
  const timer = setTimeout(() => {
    pendingRpcFailureTimers.delete(key)
    const dws = daemonConnections.get(key)
    if (dws && dws.readyState === 1) return
    rejectMatchingWsRequests(
      pendingRpcs,
      entry => entry.machine_id === machineId && entry.env_name === envName,
      // The transport disappeared; no handler returned a failure verdict.
      // Keep the reason, but classify by the known condition so the durable
      // sender retries after reconnect regardless of the broker's wording.
      () => Object.assign(new Error(reason), { code: 'NO_DAEMON' })
    )
  }, DAEMON_RPC_RECONNECT_GRACE_MS)
  timer.unref?.()
  pendingRpcFailureTimers.set(key, timer)
}

// ── Event-based RPC retry across a transient daemon reconnect ──────────────────
// Base sendDaemonEphemeral() is deliberately "10s timeout, no retry" — the caller decides. But
// durable *control* ops (send-text / wake-nudge, check-alive, spawn-availability)
// should NOT hard-fail while the daemon WS is mid-reconnect (Fly deploy flap, 1006
// churn, off-launchd restart). Per Skip: the deadline is a caller-passed param with an
// event-based default — the op queues and completes on the reconnect event. This
// wrapper waits (event-driven, not a busy-poll) for the daemon to (re)register and
// retries, bounded by a total deadline. Every attempt uses the same request id;
// the daemon rejects mismatched reuse and replays an exact match.
const daemonReadyWaiters = new Map() // daemonKey -> Set<{ resolve, timer }>

// Called when a daemon (re)registers — wakes anything waiting to retry an RPC to it.
function notifyDaemonReady(daemonKey) {
  const pendingFailure = pendingRpcFailureTimers.get(daemonKey)
  if (pendingFailure) {
    clearTimeout(pendingFailure)
    pendingRpcFailureTimers.delete(daemonKey)
  }
  const set = daemonReadyWaiters.get(daemonKey)
  if (!set) return
  daemonReadyWaiters.delete(daemonKey)
  for (const w of set) { clearTimeout(w.timer); w.resolve() }
}

// Resolves immediately if a ready WS exists for the key, else when one registers,
// else rejects at the deadline. Purely event-driven (notifyDaemonReady + a timer).
function waitForDaemonReady(daemonKey, deadlineMs = null) {
  const dws = daemonConnections.get(daemonKey)
  if (dws && dws.readyState === 1) return Promise.resolve()
  if (deadlineMs !== null && !(deadlineMs > 0)) return Promise.reject(new Error(`daemon ${daemonKey} not connected`))
  return new Promise((resolve, reject) => {
    let set = daemonReadyWaiters.get(daemonKey)
    if (!set) { set = new Set(); daemonReadyWaiters.set(daemonKey, set) }
    const w = { resolve, timer: null }
    if (deadlineMs !== null) {
      w.timer = setTimeout(() => {
        set.delete(w)
        if (set.size === 0) daemonReadyWaiters.delete(daemonKey)
        reject(new Error(`daemon ${daemonKey} did not reconnect within ${deadlineMs}ms`))
      }, deadlineMs)
    }
    set.add(w)
  })
}

function isTransientRpcError(err) {
  if (err?.code === 'NO_DAEMON') return true
  if (err?.code === 'RPC_DEADLINE') return true
  const m = rpcErrorMessage(err)
  return /RPC timeout after|daemon disconnected|not connected|did not reconnect/i.test(m)
}

// Event-based retry across reconnect for idempotent control ops. Retries only on
// transient (reconnect-class) failures; op-level errors propagate immediately.
// The loop itself lives in server/lib/spawn-launch-rpc.mjs so a test can drive it.
function sendDaemonRpcDurableAttempt(machineId, op, params = {}, opts = {}) {
  return daemonRpcSender.durable(machineId, op, params, opts)
}

const serverDaemonTransport = createFleetOperationTransport({
  name: 'server-daemon',
  sendEphemeral: (operation, payload, options) =>
    sendDaemonRpcAttempt(payload.machineId, operation, {
      ...payload.params,
      operation_id: payload.params?.operation_id || options.envelope.operation_id,
      fleet_operation: options.envelope,
    }, options.rpcOptions),
  sendDurable: (operation, payload, options) =>
    sendDaemonRpcDurableAttempt(payload.machineId, operation, {
      ...payload.params,
      operation_id: payload.params?.operation_id || options.envelope.operation_id,
      fleet_operation: options.envelope,
    }, { ...options.rpcOptions, requestId: options.envelope.operation_id }),
  observe: event => {
    if (event.stage === 'started') {
      fleetStore.beginTransportOperation(event.envelope)
        .catch(e => console.error(`[server-daemon] begin transport operation failed for ${event.envelope?.operation_id}: ${e?.message || e}`))
      return
    }
    fleetStore.recordTransportOperationResult(
      event.operation_id,
      event.operation,
      event.ok ? 'result' : 'error',
      event.ok ? { ok: true, queued: event.queued === true } : { message: event.error },
      event.envelope,
    ).catch(e => console.error(`[server-daemon] record transport result failed for ${event.operation_id}: ${e?.message || e}`))
  },
})

function sendDaemonEphemeral(machineId, operation, params = {}, rpcOptions = {}) {
  const parent = fleetOperationContext.getStore()
  return serverDaemonTransport.ephemeral(operation, { machineId, params }, {
    rpcOptions,
    sender: 'server',
    destination: machineId,
    parentOperationId: parent?.operation_id || null,
  })
}

function sendDaemonDurable(machineId, operation, params = {}, rpcOptions = {}) {
  const parent = fleetOperationContext.getStore()
  return serverDaemonTransport.durable(operation, { machineId, params }, {
    rpcOptions,
    sender: 'server',
    destination: machineId,
    parentOperationId: parent?.operation_id || null,
  })
}

// Mirror-back is event-based and idempotent (same hash → same ref): use the
// resilient sender so a daemon WS reconnect flap retries instead of throwing a
// 10s timeout that masquerades as a failure. (Skip 7/22)
// The durable sender retries across a reconnect — but only if an attempt ever
// ENDS. `attemptTimeoutMs` defaults to null, so with no rpcOptions each attempt
// waits forever, `isTransientRpcError` is never consulted, and the retry loop
// never iterates. The resilience above was unreachable in exactly the case it was
// written for.
//
// 2026-08-17 is what that costs. The daemon received a mirror at 17:25:50, did the
// whole job in two seconds, committed it, and logged `mirrored bregman@edc2989`.
// Its reply was lost in a WS flap, so the server waited, the build worker awaiting
// the server waited, and the queue never released — a mirror that had SUCCEEDED
// recorded as `no daemon accepted the mirror`.
//
// Bounding the attempt is what makes the existing retry work: the attempt fails
// with `RPC timeout after …`, which isTransientRpcError already classifies as
// retryable, so it waits for a ready daemon and re-sends under the same stable
// requestId. The mirror is idempotent (same hash → same ref), so a re-send after a
// lost ack returns the same result rather than doing the work twice.
//
// The total stays under MIRROR_KEY_TIMEOUT_MS so these retries happen INSIDE the
// fan-out's deadline; that deadline remains the outer backstop for a daemon that
// is genuinely gone, not the first line of defence against a dropped reply.
// These four numbers are ONE budget and must stay ordered. Each layer waits on
// the one below it, so a layer that gives up before the layer beneath it is
// allowed to finish turns slow work into a reported failure:
//
//   build worker callParent   240s   waits on the server
//   mirror fan-out per key    180s   waits on the durable sender
//   durable total deadline    150s   spends attempts
//   durable attempt            60s   waits on the daemon
//   daemon mirrorShadowRef    ~50s   its own sequential git budget
//
// The daemon's figure is not a guess: mirrorShadowRef grants itself 5s
// rev-parse + 10s bundle verify + 3×30s fetch under gitRetryOnLock + 5s cat-file
// + 5s preserve/update-ref. Measured on 2026-08-17, a healthy mirror took ~35s
// end to end while the server was allowing 10s per attempt — so the server gave
// up three times on a daemon that was still working and reported
// `no daemon accepted the mirror` for a mirror that then completed.
//
// Sizing these to the payload is the mistake that produced that: the bundle is
// ~450KB and transfers in well under a second. What takes the time is the
// daemon's own serialized git work, and that is what the budget has to cover.
const MIRROR_ATTEMPT_TIMEOUT_MS = Number(process.env.TLDA_MIRROR_ATTEMPT_TIMEOUT_MS) || 60000
const MIRROR_TOTAL_DEADLINE_MS = Number(process.env.TLDA_MIRROR_TOTAL_DEADLINE_MS) || 150000

// A wake RPC had no attempt timeout and no total deadline: `sendDaemonDurable`
// passed no rpcOptions, so `startWsRequest` set no timer at all and the call was
// bounded only by the socket closing. A daemon that holds its socket open and
// never answers therefore parked the caller forever. That is the shape of the
// 2026-08-01 eighteen-hour outage, reached by a route the guard there does not
// cover.
//
// The amplifier is gone and the bound still matters. It used to park
// `drainWakeQueue`, which was serialized behind one `_wakeDraining` flag and
// called unawaited, so a single silent daemon stopped every notification in the
// fleet. That queue and its drain were deleted with the server's remedy
// selection, so the blast radius is now the one caller that is waiting — but an
// unbounded RPC to a machine that has stopped answering is still an unbounded
// RPC, and the two remaining callers are the reanimate wake and the daemon
// route lifecycle.
//
// It is also why the existing retry machinery was unreachable: a retry needs a
// bounded attempt to retry *after*. Same defect and same function as the mirror
// timeouts above, which is where these are sized from.
//
// Sized to what a wake legitimately takes, not to the payload. The daemon may
// spawn a process and wait for a harness prompt — `wakeNotifyReadyTimeoutMs` is
// 90s on its own — so an attempt ceiling below that would abort work that was
// going to succeed, which is the mistake the mirror comment above records.
const WAKE_ATTEMPT_TIMEOUT_MS = Number(process.env.TLDA_WAKE_ATTEMPT_TIMEOUT_MS) || 120000
const WAKE_TOTAL_DEADLINE_MS = Number(process.env.TLDA_WAKE_TOTAL_DEADLINE_MS) || 300000
const wakeRpcOptions = () => ({
  attemptTimeoutMs: WAKE_ATTEMPT_TIMEOUT_MS,
  totalDeadlineMs: WAKE_TOTAL_DEADLINE_MS,
})

const mirrorShadowViaDaemon = createShadowMirrorRpcHandler({
  readProject,
  sendDaemonEphemeral: (machineId, operation, params) => sendDaemonDurable(machineId, operation, params, {
    attemptTimeoutMs: MIRROR_ATTEMPT_TIMEOUT_MS,
    totalDeadlineMs: MIRROR_TOTAL_DEADLINE_MS,
  }),
  // Every connected daemon, not just the one that pushed last — a machine that
  // does not hold the project declines for itself.
  listDaemonKeys: () => [...daemonConnections.keys()],
})

setShadowMirrorHandler(mirrorShadowViaDaemon)

// No server-side echo suppression. Dedup is client-side: the WS reply
// includes the event ID, which the client maps to its optimistic event
// before the echo arrives (WS message ordering guarantees this).

// Filter subscriptions — a chat is a filter, and the server answers it.
//
const filterSubscriptions = createFilterSubscriptions({
  getAgentsByIds: async (agentIds) => {
    const ids = [...new Set((agentIds || []).filter(Boolean))]
    if (!ids.length) return []
    const agents = await fleetStore?.getAgentsByIds?.(ids) || []
    const seen = new Set(agents.map(agent => agent.id))
    let frontier = [...new Set(agents.map(agent => agent?.parent_agent_id).filter(Boolean))]
    while (frontier.length) {
      const parents = await fleetStore?.getAgentsByIds?.(frontier) || []
      frontier = []
      for (const parent of parents) {
        if (seen.has(parent.id)) continue
        seen.add(parent.id)
        agents.push(parent)
        if (parent.parent_agent_id && !seen.has(parent.parent_agent_id)) {
          frontier.push(parent.parent_agent_id)
        }
      }
    }
    return agents
  },
  loadMembershipSpans: async (labels, bounds) =>
    await fleetStore?.filterMembershipSpans?.(labels, bounds) || [],
})

// Liveness counters for the filter push.
//
// The deletion of the client spool is gated on a comparator staying quiet — and
// a quiet comparator is indistinguishable from one that never ran. These make
// the difference checkable: subscriptions 0 or eventsSeen 0 on a live server
// with panels open means the path is not running, not that it agrees.
// startedAt/uptimeMs are NOT optional. These are process-lifetime counters, so a
// zero after a restart is indistinguishable from a zero that never moved — and on
// 2026-07-25 that ambiguity misled a teammate within minutes of shipping: a
// sample taken between a 12:53:02Z restart and the 12:56:09Z resumption read
// eventsMatched: 0 and was reported as "the rebuild matches nothing", when it had
// matched at 12:52:29Z and matched again three minutes later.
//
// Invariant 5 in scratch/server-side-filter-handoff.md, closed here: a counter
// that can reset must say when it started.
const filterPushCounters = {
  eventsSeen: 0,
  eventsMatched: 0,
  deliveries: 0,
  evaluations: 0,
  matchFaults: 0,
  lastEventAt: null,
  lastDeliveryAt: null,
}
const filterPushStartedAt = new Date().toISOString()

async function pushFilteredEvent(data, { updateOnly = false } = {}) {
  if (!data) return
  const startedAtMs = performance.now()
  const traceId = traceIdFromFleetEvent(data)
  filterPushCounters.eventsSeen++
  filterPushCounters.lastEventAt = new Date().toISOString()
  let matched
  try {
    matched = await filterSubscriptions.match(data)
  } catch (e) {
    // A filter fault must never take down the broadcast everyone still relies on.
    filterPushCounters.matchFaults++
    console.warn('[filter-subs] match failed:', e.message)
    return
  }
  filterPushCounters.evaluations += matched.evaluations || 0
  if (traceId) {
    controlPlaneTraces.append({
      trace_id: traceId,
      component: 'server',
      operation: 'broadcast.filter-match',
      status: 'matched',
      detail: {
        event_id: data?.id || data?.event_id,
        evaluations: matched.evaluations || 0,
        deliveries: matched.length,
        duration_ms: Number((performance.now() - startedAtMs).toFixed(1)),
      },
    })
  }
  if (matched.length) {
    filterPushCounters.eventsMatched++
    filterPushCounters.deliveries += matched.length
    filterPushCounters.lastDeliveryAt = filterPushCounters.lastEventAt
  }
  const publicData = { ...data }
  delete publicData._filter_agents
  for (const { conn, subId } of matched) {
    try {
      // updateOnly rides the ENVELOPE, never publicData. It is a fact about this
      // delivery, not about the event, so it must not reach a panel's store or
      // travel anywhere a live row is compared against a fetched one.
      sendFleetPush(conn, { event: 'filter-event', data: { subId, event: publicData, ...(updateOnly ? { updateOnly: true } : {}) } })
    } catch { /* the socket's own close path cleans up */ }
  }
  if (traceId) {
    controlPlaneTraces.append({
      trace_id: traceId,
      component: 'server',
      operation: 'broadcast.filter-send',
      status: 'sent',
      detail: {
        event_id: data?.id || data?.event_id,
        deliveries: matched.length,
        duration_ms: Number((performance.now() - startedAtMs).toFixed(1)),
      },
    })
  }
}

function broadcastFleet(msg) {
  const operation = fleetOperationContext.getStore()
  const data = JSON.stringify(operation && !msg.fleet_operation
    ? { ...msg, fleet_operation: operation }
    : msg)
  for (const ws of wsFleetClients) {
    try { sendFleetPush(ws, data) } catch { wsFleetClients.delete(ws) }
  }
}
function broadcastEvent(type, data, options = {}) {
  if (type === 'fleet-event' && data?.type === 'activity') {
    serverActivityDeliveryCounters.record(ACTIVITY_DELIVERY_STAGES.SERVER_BROADCAST, data, 1, {
      type: 'activity',
      agent: data.from_id || data.from || data.agent || null,
      tool: data.metadata?.tool || data.text || null,
    })
  }
  const traceId = traceIdFromFleetEvent(data)
  if (traceId) {
    controlPlaneTraces.append({
      trace_id: traceId,
      component: 'server',
      operation: `broadcast.${type}`,
      status: 'queued',
      detail: {
        event_type: data?.type,
        event_id: data?.id || data?.event_id,
        from: data?.from_id || data?.from,
        to: data?.recipients,
      },
    })
  }
  if (type === 'fleet-event') {
    if (isChatHistoryEventType(data?.type)) void pushFilteredEvent(data, { updateOnly: !!options.updateOnly })
    if (!options.updateOnly) {
      presenceContext.observe(data).catch(error => console.error(`[presence] observe failed for event ${data?.id}: ${error?.message || error}`))
    }
    const directRecipients = new Set(data?.recipients || [])
    const immediateObservers = new Set((data?.metadata?.subscription_deliveries || [])
      .filter(delivery => delivery.delivery === 'notified')
      .map(delivery => delivery.recipient))
    for (const observerId of immediateObservers) {
      if (directRecipients.has(observerId)) continue
      const ws = agentFleetConnections.get(observerId)
      try {
        if (ws) sendFleetPush(ws, { event: 'fleet-event', data })
      } catch { /* the socket's own close path cleans up */ }
    }
    return
  }
  if (type === 'event-update' && data?.metadata_patch?.reviewedAction) {
    const { reviewedAction, ...metadata_patch } = data.metadata_patch
    data = { ...data, metadata_patch }
  }
  broadcastFleet({ event: type, data })
  if (type === 'read-receipt' && Array.isArray(data?.event_ids)) {
    void (async () => {
      for (const eventId of data.event_ids) {
        const event = await fleetStore.getEventById?.(Number(eventId))
        if (!event || !isChatHistoryEventType(event.type)) continue
        const [resolved] = await fleetStore.resolveChatRows([event], {
          serverOwnerId: SERVER_OWNER_ID,
          serverOwnerName: SERVER_OWNER_NAME,
        })
        if (resolved) await pushFilteredEvent(resolved, { updateOnly: true })
      }
    })().catch(e => console.warn('[fleet] read-receipt projection failed:', e.message))
  }
}

serverTimerScheduler = new ServerTimerScheduler({
  store: fleetStore,
  broadcast: broadcastEvent,
  notify: ({ to, event, message }) => requestWake(
    to,
    `${NOTIFICATION_MARKER} Check your inbox(). You have a timer: ${taskWakePreview(message || event?.metadata?.message || event?.text || 'Timer fired')}`,
    event?.from || null,
    event?.metadata?.trace_id || null,
    { sourceEventId: event?.id || null, sourceTaskId: event?.metadata?.task_id || null, priority: 'urgent' },
  ),
})
// Not awaited: this is module top level, where there is no async context to
// await into. A failing first refresh is reported rather than becoming an
// unhandled rejection at startup.
serverTimerScheduler.start().catch(e => console.error(`[timer-scheduler] initial refresh failed: ${e?.message || e}`))

function compactObject(obj = {}) {
  const out = {}
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined && value !== null) out[key] = value
  }
  return out
}

function describeFleetWsPeer(ws) {
  const parts = []
  if (ws?._tldaAgentId) parts.push(`agent=${ws._tldaAgentId}`)
  if (ws?._tldaHumanId) parts.push(`human=${ws._tldaHumanId}`)
  if (ws?._agentFilter) parts.push(`filter=${ws._agentFilter}`)
  if (ws?._connId) parts.push(`conn=${ws._connId}`)
  return parts.length ? parts.join(' ') : 'anonymous fleet ws'
}

async function surfaceFleetWsError(ws, msg, err) {
  try {
    const type = msg?.type || 'unparsed'
    const requestId = msg?.id || null
    const peer = describeFleetWsPeer(ws)
    const message = err instanceof Error ? err.message : String(err)
    const stack = err instanceof Error && err.stack ? err.stack : message
    let rpcReplyFailure = null

    if (requestId && !msg?._fleetReplied && ws?.readyState === 1) {
      try {
        sendFleetResponseFrame(ws, { id: requestId, error: { message } })
        msg._fleetReplied = true
      } catch (sendErr) {
        rpcReplyFailure = sendErr?.stack || sendErr?.message || String(sendErr)
      }
    }

    const fullStack = rpcReplyFailure
      ? `${stack}\n\nRPC error reply failed:\n${rpcReplyFailure}`
      : stack
    fleetWsLog.error({ peer, type, requestId, stack: fullStack }, 'fleet WS message failed')

    // The report is itself a chat through this handler: a chat that fails
    // while reporting a failure stays in this log instead of reporting itself.
    if (!fleetStore || msg?.metadata?.type === 'fleet_runtime_error') return
    const text = [
      '**Fleet runtime error**',
      `peer: \`${peer}\``,
      `message type: \`${type}\`${requestId ? `, request: \`${requestId}\`` : ''}`,
      '',
      '```',
      fullStack.slice(0, 4000),
      '```',
    ].join('\n')
    // A server defect is the app lane's, never an owner address.
    await tellAppLane(text, { type: 'fleet_runtime_error', wsPeer: peer, messageType: type, requestId })
  } catch (reportErr) {
    fleetWsLog.error({
      originalError: err?.stack || err?.message || String(err),
      reportingError: reportErr?.stack || reportErr?.message || String(reportErr),
    }, 'fleet WS error reporting failed')
  }
}

// Nothing anywhere recorded that a fleet WS frame ARRIVED, and that is the exact
// gap in the first-load identity hang: the client sends `agents-page`, waits 45s,
// and times out, with no server-side record either way. So the two remaining
// shapes are indistinguishable —
//
//   frame recorded, never answered  -> it arrived and the handler stalled
//   never recorded                  -> it never reached the router, and the
//                                      question is connection acceptance
//
// Measured 2026-09-03 before building this: across the page-hang window
// (06:54–07:29Z) the lag profiler dumped every ~70s with no gaps, all 252–428ms
// and idle-dominated. The server took the frames, was not busy, and did not
// answer — so the loop is excluded and this is what is left to ask.
//
// NOT logged per frame. stdout is the wrong sink anyway: `fly logs` holds ~57
// seconds, which cannot answer a question asked after the fact. The hot path does
// a Map set and delete for id-bearing frames only — no string building, no I/O —
// and a low-frequency sweep appends only frames that are still unanswered. A
// healthy server writes nothing at all.
const FLEET_FRAME_STALL_MS = resolveStallMs()
const FLEET_FRAME_STALL_LOG = join(CONFIG_DIR, 'fleet-frame-stalls.log')
const fleetFrameStalls = createFleetFrameStallTracker({
  stallMs: FLEET_FRAME_STALL_MS,
  // Async on purpose: sync IO on this process's loop is the documented hazard here,
  // and a diagnostic must never be the thing that stalls the server.
  append: lines => fs.appendFile(FLEET_FRAME_STALL_LOG, lines, () => {}),
})

setInterval(() => fleetFrameStalls.sweep(), Math.max(5000, Math.floor(FLEET_FRAME_STALL_MS / 2))).unref()

async function handleFleetWsFrame(ws, raw) {
  let msg = null
  let frameKey = null
  try {
    msg = JSON.parse(raw.toString())
    const access = ws._fleetAccess
    if (access?.required) {
      if (!mayUseFleetSocket(access.request) || (!access.active && msg.type !== 'login')) {
        ws.close(1008, 'Fleet authorization required')
        return
      }
      if (['login', 'register', 'reserve-shell', 'mint-shell', 'logout'].includes(msg.type)) {
        access.active = false
        access.epoch++
        filterSubscriptions.dropConnection(ws)
        humanPresence.detach(ws)
        daemonlessSeatPresence.detach(ws)
        if (agentFleetConnections.get(ws._tldaAgentId) === ws) agentFleetConnections.delete(ws._tldaAgentId)
        ws._tldaAgentId = null
        ws._tldaLaunchPrincipal = null
        if (msg.type === 'logout') {
          ws.close(1000, 'Logged out')
          return
        }
      }
      msg[FLEET_FRAME_ACCESS_EPOCH] = access.epoch
    }
    // Only frames that expect a reply can be "unanswered".
    if (msg?.id) frameKey = fleetFrameStalls.note(ws, msg)
    await fleetOperationContext.run(msg.fleet_operation || null, () => handleFleetWsMessage(ws, msg))
  } catch (err) {
    await surfaceFleetWsError(ws, msg, err)
  } finally {
    fleetFrameStalls.settle(frameKey)
  }
}

function hasOpenFleetSocketForAgent(agentId, exceptWs = null) {
  for (const client of wsFleetClients) {
    if (client !== exceptWs && client._tldaAgentId === agentId && client.readyState === 1) return true
  }
  return false
}

function openFleetSocketsForAgent(agentId) {
  return [...wsFleetClients].filter(client => client._tldaAgentId === agentId && client.readyState === 1)
}



const spawnLibrarian = new SpawnLibrarian({
  loginDeadlineMs: SPAWN_LOGIN_DEADLINE_MS,
  wedgedWindowMs: Number(process.env.TLDA_WEDGED_JOIN_MS || 90_000),
  onWedged: async ({ agent_id, liveness }) => {
    const agent = await fleetStore?.getAgent?.(agent_id)
    const label = agent?.friendly_name || agent_id
    const metadata = {
      type: 'agent_wedged',
      agentId: agent_id,
      agentLabel: label,
      reason: liveness?.reason || 'delivered chat produced no agent-activity advance',
      ts: new Date().toISOString(),
    }
    // Before this line the verdict left NO trace of any kind. broadcastEvent
    // appends a control-plane trace only when the payload carries a trace id (see
    // traceIdFromFleetEvent) and this payload has none, so there was no log line,
    // no trace, and no persisted event -- the same structural blindness
    // teardownWatchers documents in bin/fleet-daemon.mjs.
    //
    // And the broadcast below reaches NOTHING. The comment under it claims the
    // event is "consumed by the per-agent status line"; there is no such consumer.
    // `agent-wedged` does not occur anywhere in src/, and the client's only
    // msg.event dispatch chain (src/fleet/fleet-data.mjs:1119-1186) has no branch
    // for it. So the detector runs, decides, broadcasts, and the verdict dies on
    // the wire. broadcastState(agent) on the next line still refreshes the roster
    // row, which is why a wedged agent looks ordinary rather than stuck.
    //
    // That matters right now because the ONLY thing that cancels the pending
    // verdict is SpawnLibrarian.observeActivity, whose single caller is the
    // 'agent-activity' dispatcher case -- and nothing sends 'agent-activity'.
    // So the cancel path is unreachable while observeDelivery (:7482) and this
    // callback are both live, and agent-liveness keeps the state at 'alive' past
    // the guard. Whether that produces false verdicts in practice could not be
    // measured, because of the blindness this line removes. Measure before
    // changing the detector.
    console.warn(`[spawn-librarian] agent-wedged ${label} (${agent_id}): ${metadata.reason}`)
    // Wedged is convergent agent state — surface it via the agent-wedged event
    // (consumed by the per-agent status line), NOT as a chat message. Posting it
    // to chat spammed every idle recipient of a broadcast/fan-out delivery. (Skip 6/27)
    broadcastEvent('agent-wedged', metadata)
    broadcastState(agent)
  },
  onLateLogin: (agent) => {
    const label = agent.friendly_name || agent.id
    const metadata = { type: 'spawn_late_login', agentId: agent.id, agentLabel: label, ts: new Date().toISOString() }
    // Silence on success: a late-arriving spawn is still just a success. Surface it
    // as state (event + roster), not a "it's now available" chat line. (Skip 7/22)
    broadcastEvent('spawn-late-login', metadata)
    broadcastState(agent)
  },
})
const mailboxLibrarian = new MailboxLibrarian({
  onExpire: (entry) => {
    if (entry.kind !== 'spawn') return
    // A timeout is not a failure. A spawn that hasn't logged in within the mailbox
    // deadline is event-based and still in flight — it either logs in later (the
    // agent shows up in the roster; onLateLogin handled that) or the launch itself
    // threw a REAL error, which surfaces separately with a real reason. Firing a
    // "deadline exceeded → failed" chat at the requesting agent manufactures a
    // failure out of a timeout and disrupts that agent for nothing. Whether a
    // spawn is genuinely stuck belongs on a live status surface, not a chat push.
    // (Skip 7/22)
    //
    // That ruling stands: this still does not fail the spawn, retract its task, or
    // push anything at the requester. It writes one line, because "not a failure"
    // is not the same as "not worth recording" -- and this expiry was the last
    // point at which the server still held the facts. It is the one moment where
    // the process knows the name, the reserved agent id, the daemon it asked, and
    // how long it has been waiting; after it returns, nothing carries them and a
    // spawn that never came up is indistinguishable from one nobody requested.
    // hw3-writer expired through here leaving no trace at all.
    console.error(spawnMailboxExpiryLine(entry, Date.now()))
    // P2: "not a failure" is not "not worth recording" — the expiry writes
    // its spawn_mailbox record (still no shell fail, no retract, no push).
    deliverSpawnMailboxCompletion(entry, 'expired', { reason: 'deadline-exceeded', label: entry.meta?.name || entry.meta?.agentId || 'mint' })
  },
})
const _contextState = new Map()    // agentId → { percent, inputTokens }
// Last activity per agent, transcribed from daemon-reported timestamps —
// never from server-side observation. Chat, delegate, hook, transcript,
// scrape and heartbeat evidence all arrive as daemon traffic carrying its
// own ts; this map writes down what the daemon said. Latest wins.
const _lastDaemonActivityAt = new Map()  // agentId → timestamp (ms)
// Most recent touch attributable to daemon-pipe processing (activity-event,
// agent-status, admitted heartbeat, agent-activity). Read by
// /api/fleet/trusted-idle as the map's freshness signal — under a delivery
// stall it ages while idles go stale. A quiet fleet ages it too; that is
// the consumer's to interpret, and the server never withholds the map
// for it.
let _lastDaemonPipeTouchAtMs = null
const viewingPresence = createViewingPresence()   // per browser connection: { doc, page, sourceLine, ... , updatedAt }
let _lastReaperStatus = null       // latest reaper snapshot from daemon
// The app lane is one address, the on-call label, sent like any other chat:
// the chat path resolves who holds it now (a name changes hands, as app-pm's
// did on 2026-11-11). With nobody holding it, the notice stays in this log and
// /api/health shows its holders as none, resolved on each request.
async function tellAppLane(text, metadata = {}) {
  try {
    return await dispatchInternalChat({ from: 'fleet:tlda', to: APP_LANE_ADDRESS, message: text, metadata })
  } catch (error) {
    if (!/No recipients matched/.test(error?.message || '')) throw error
    console.warn(`[app-lane] nobody holds ${APP_LANE_LABEL}; not sent: ${String(text).slice(0, 300)}`)
    return null
  }
}

const syncWarningNotices = createSyncWarningNotices({
  fleetStore,
  sendDaemonEphemeral,
  daemonless,
  tellAppLane,
  broadcastEvent: (...args) => broadcastEvent(...args),
})
const publishSyncWarningEvent = syncWarningNotices.publish

async function publishAdmissionOutcome({ project, ref, revision, error, stage = null }) {
  // Identity is the revision when one exists, else the explicit known stage —
  // never an invented revision. Stage and revision alarms keep distinct keys.
  const slot = revision ?? stage
  if (!error) {
    // The outcome succeeded: clear only this slot's own refusal alarms,
    // leaving every other slot's standing.
    const prefix = `${project || ''}|admission|${slot}|`
    for (const key of syncWarningNotices.slots.keys()) {
      if (key.startsWith(prefix)) syncWarningNotices.slots.delete(key)
    }
    return
  }
  const message = String(error?.message || error)
  // The warning carries the failure's meaningful tail, not its first line.
  // execFile failures put the cause AFTER the command line:
  // `Command failed: <cmd>\n<stderr>` — the first line names a tmpdir command
  // that explains nothing and differs every attempt (so repeats never
  // coalesce), while distinct causal failures behind one command shape alias
  // into a single slot. So a `Command failed:` first line is dropped and the
  // stderr tail kept in full; every other error keeps all of its nonempty
  // lines. A bare command with no stderr keeps the command line. Nothing is
  // truncated here: the cause is also the dedup identity, so any cut would
  // alias distinct failures into one slot. Length is bounded upstream by the
  // producer (exec maxBuffer), not by this boundary.
  const lines = message.split('\n').map(line => line.trim()).filter(Boolean)
  const tailed = lines[0]?.startsWith('Command failed:') ? lines.slice(1) : lines
  const cause = (tailed.length ? tailed : lines).join('\n')
  const subject = revision != null ? `proposal ${revision} refused` : `stage ${stage} failed`
  console.error(`[${project}] ${subject}: ${error?.message || error}`)
  // Dedup scopes to the refusal's own payload identity: repeats of the same
  // project, slot, and cause coalesce, while a distinct slot or cause stays
  // visible rather than vanishing behind another refusal's count.
  const named = revision != null ? `proposal ${String(revision).slice(0, 12)} refused` : `stage ${stage} failed`
  await publishSyncWarningEvent({
    project,
    baseText: `⚠️ admission failure on **${project}**: ${named} (${cause})`,
    metadataType: 'admission_failure',
    severity: 'warning',
    keySuffix: `|admission|${slot}|${cause}`,
  })
}
const MY_TASK_TASK_LIMIT = 20
const MY_TASK_DELIVERY_LIMIT = 50

function transcribeDaemonActivity(agentId, atMs) {
  if (!agentId || !Number.isFinite(atMs)) return
  const prev = _lastDaemonActivityAt.get(agentId)
  if (prev === undefined || atMs > prev) _lastDaemonActivityAt.set(agentId, atMs)
}

// A touch arrived via daemon-pipe processing. Called alongside
// transcribeDaemonActivity at the daemon-message sites only.
function markDaemonPipeTouch() {
  _lastDaemonPipeTouchAtMs = Date.now()
}

// ---- Turn-end synthetic event ----
// An agent's "turn" ends when the authoritative daemon status result moves it
// from thinking to another activity, so we also persist a synthetic
// `turn_ended` row for subscribers.
async function emitTurnEnded(agentId, startedAtMs) {
  if (!fleetStore || !agentId) return
  // Only real agents have turns — skip humans/bots (Skip, todd, tlda, …).
  const a = await fleetStore.getAgent?.(agentId)
  if (a?.human) return
  recordSourceEditTurnEnded(agentId)
  const endedAt = new Date()
  const durationMs = startedAtMs ? (endedAt.getTime() - startedAtMs) : null
  Promise.resolve(fleetStore.share({
    type: 'turn_ended',
    from: agentId,
    agentId,
    text: null,
    metadata: {
      kind: 'turn-end',
      startedAt: startedAtMs ? new Date(startedAtMs).toISOString() : null,
      endedAt: endedAt.toISOString(),
      durationMs,
    },
    unread: false,
  })).catch(e => console.error('[turn_ended] emit failed:', e.message))
}

// Read-only authoritative idle fact for lifecycle-policy consumers such as Todd.
// This function never changes agent state and never applies a policy threshold.
// The returned duration is capped by continuous observed liveness, so a newly
// rediscovered seat cannot inherit an older idle clock and immediately qualify.
// Iterates the agents this server currently believes are alive, not the whole
// roster. That is not a shortcut — it is the same set, arrived at cheaply.
//
// The loop's fourth filter requires a finite alive_since_ms, and that field is
// written only by runtimeStatusStore.markAlive and cleared only by
// markNotAlive/markUnknown. Those are called from exactly two places,
// markAgentAlive and markAgentNotAlive, each immediately after the matching
// _aliveAgents.add / .delete. So _aliveAgents is a superset of the candidate
// set: nothing outside it can survive filter four. Agents inside it whose
// evidence has since aged past the TTL are still filtered by the awake check
// below, exactly as before.
//
// The roster scan cost a full getAllAgents() plus a projection per row to
// discover a handful of agents the main thread already had in a Set. One
// bounded getAgentsByIds instead — the same inversion as the roster count.
// Every alive agent gets an idle figure or the reason it has none.
async function getTrustedIdleSeconds() {
  const nowMs = Date.now()
  const idleSecondsByAgent = {}
  const excludedByAgent = {}
  const candidates = runtimeStatusStore.aliveAgentIds()
  if (!candidates.length) return { idleSecondsByAgent, excludedByAgent }
  const rows = new Map((await fleetStore.getAgentsByIds(candidates)).map(agent => [agent.id, agent]))
  for (const agentId of candidates) {
    const agent = rows.get(agentId) || null
    const entry = trustedIdleEntry({
      agent,
      runtime: agent ? runtimeStatusStore.project(agent) : null,
      evidence: runtimeStatusStore.evidenceFor(agentId),
      nowMs,
      lastActivityAtMs: _lastDaemonActivityAt.get(agentId) ?? null,
      daemonless,
    })
    if (entry.excluded) excludedByAgent[agentId] = entry.excluded
    else idleSecondsByAgent[agentId] = entry.idleSeconds
  }
  return { idleSecondsByAgent, excludedByAgent }
}

// Pending targeted agent deltas for broadcastState(). A live-state tick must
// never rescan the full live roster; callers that know which agent changed pass
// that agent/id, and no-arg calls only publish bounded ephemeral maps.
const _pendingBroadcastAgentIds = new Set()
// Last-sent comparison key per agent (stableAgentKey), not the raw row JSON.
const _lastAgentJson = new Map()
// Rows sent while their daemon was down, resent at its hello (see the ledger).
const _outageRows = createOutageRowLedger()

// The daemon-capabilities event: each daemon's terminal-input capability and
// transport state, sent once per daemon rather than as a change to every agent
// row on it. _lastDaemonCapabilities is what each daemon key last sent.
const _lastDaemonCapabilities = new Map()
// Entries change only at a daemon hello, close or error, so a broadcast looks at
// them only after one of those (or a route change) and otherwise costs nothing.
let _daemonCapabilitiesChanged = false
// The daemons that route at least one live agent: every socket that receives
// rows sees every live agent, so these are the daemons the map may name.
const _routedDaemonKeys = createRoutedDaemonKeys(async () => await fleetStore?.getAliveAgents?.() || [])
// `routes` when the set of daemons routing a live agent may have changed: a
// route set, a death or a revival, a daemon transition.
function noteDaemonCapabilitiesChanged({ routes = false } = {}) {
  _daemonCapabilitiesChanged = true
  if (routes) _routedDaemonKeys.invalidate()
}
// The whole map to one socket when it becomes eligible for fleet pushes (on
// upgrade, and when a login rebinds it), so a client that missed a transition
// replaces what it holds. It is one small entry per daemon.
function sendDaemonCapabilitiesSnapshot(ws) {
  void daemonCapabilitiesSnapshot()
    .then(entries => sendDaemonCapabilities([ws], { snapshot: true, entries }, sendFleetPush))
    .catch(error => console.warn(`[fleet] daemon-capabilities snapshot for ${ws._tldaAgentId || ws._tldaHumanId || 'socket'} failed: ${error?.message || error}`))
}
async function daemonCapabilitiesSnapshot() {
  return daemonCapabilityEntries(await _routedDaemonKeys.get(), daemonKey => {
    const transport = daemonTransport.get(daemonKey)
    return {
      terminalInputAllowed: daemonTerminalInputAllowed(daemonKey),
      transport: transport ? { state: transport.state, boundary: transport.boundary, reason: transport.reason, ts: transport.ts, lastConnectedAt: transport.lastConnectedAt } : null,
    }
  })
}

// After a restart this map starts empty while the daemons re-declare every
// agent they host, so every re-declared agent counted as changed and went to
// every browser. It is seeded once from the live roster before the first
// broadcast, so a re-declare that changes nothing sends nothing.
let _agentKeysSeeded = null
function seedAgentBroadcastKeys(pendingIds) {
  _agentKeysSeeded ??= (async () => {
    const agents = await fleetStore.getAliveAgents() || []
    const subscriptionsByOwner = await fleetStore.getSubscriptionsByOwners?.(agents.map(agent => agent.id)) || {}
    // Never seed an agent with a change waiting, whether it was pending when
    // this broadcast began or was queued while the store read was out.
    seedAgentKeys(
      _lastAgentJson,
      agents.map(agent => _agentWithEphemeralState(agent, subscriptionsByOwner)),
      id => pendingIds.has(id) || _pendingBroadcastAgentIds.has(id),
    )
  })().catch(e => console.error(`[broadcast] seeding agent keys failed: ${e?.message || e}`))
  return _agentKeysSeeded
}

function _queueBroadcastAgents(agentUpdates = null) {
  if (!agentUpdates) return
  const updates = Array.isArray(agentUpdates) ? agentUpdates : [agentUpdates]
  for (const item of updates) {
    const id = typeof item === 'string' ? item : item?.id
    if (id) _pendingBroadcastAgentIds.add(id)
  }
}

// The row as stored plus its ephemeral decorations, before daemon transport is
// projected into it. The broadcast compares this, and projects only what it
// sends: a daemon flip changes the projection, not the agent.
function _agentWithEphemeralState(agent, subscriptionsByOwner) {
  if (!agent) return null
  return agentWithSubscriptions(agentWithTerminalCapability(agent), subscriptionsByOwner)
}

// async because building the delta reads each changed agent through the store.
// The debounce below keeps one run in flight at a time — see the note there.
async function _broadcastStateNow() {
  if (!fleetStore) return
  const pendingIds = [..._pendingBroadcastAgentIds]
  _pendingBroadcastAgentIds.clear()
  await seedAgentBroadcastKeys(new Set(pendingIds))

  const changed = []
  const removed = []
  const subscriptionsByOwner = await fleetStore.getSubscriptionsByOwners?.(pendingIds) || {}
  // One bounded getAgentsByIds instead of a store round-trip per pending id —
  // the same inversion as getTrustedIdleSeconds above. Under churn this loop
  // ran once per changed agent and each hop crosses to the store worker, so a
  // broadcast serialised N round-trips behind every other store read.
  const pendingAgents = new Map(
    (await fleetStore.getAgentsByIds(pendingIds) || []).map(agent => [agent.id, agent]),
  )
  for (const id of pendingIds) {
    const a = _agentWithEphemeralState(pendingAgents.get(id) || null, subscriptionsByOwner)
    if (!a) {
      if (_lastAgentJson.has(id)) {
        _lastAgentJson.delete(id)
        removed.push(id)
      }
      continue
    }
    const runtime = a.runtime_status || null
    const generation = runtime?.evidence?.liveness_generation || null
    const sent = agentRowToSend(_lastAgentJson, a, daemonTransport.projectAgent)
    const changedRowBuilt = !!sent
    if (sent) {
      changed.push(sent)
      _outageRows.noteSent(sent)
    }
    if (generation) recordLivenessProjection(agentLivenessTrace, {
      agentId: id,
      generation,
      runtime,
      changedRowBuilt,
    })
  }

  if (_daemonCapabilitiesChanged) {
    _daemonCapabilitiesChanged = false
    const daemonCapabilities = changedDaemonCapabilities(_lastDaemonCapabilities, await daemonCapabilitiesSnapshot())
    if (Object.keys(daemonCapabilities).length) {
      sendDaemonCapabilities(wsFleetClients, { snapshot: false, entries: daemonCapabilities }, sendFleetPush)
    }
  }
  broadcastFleet({
    event: 'agents-delta',
    data: {
      changed,
      removed,
      // Footer totals cover the full non-dead roster, not only the bounded
      // client page receiving this delta.
      ...(pendingIds.length ? { agentTotals: await fleetStore.getAliveAgentCounts(rosterCountInputs()) } : {}),
      task_delta: await fleetStore.consumeTaskChanges?.() || { changed: [], removed: [], overflow: false },
      context: Object.fromEntries(_contextState),
    },
  })
}

// Debounced entry point for bounded fleet state. No-arg calls only push bounded
// ephemeral maps; pass an agent/id when the caller knows a concrete row changed.
let _broadcastTimer = null
function broadcastState(agentUpdates = null) {
  _queueBroadcastAgents(agentUpdates)
  if (_broadcastTimer) return
  // The timer handle is cleared only AFTER the run settles, not before it
  // starts. _broadcastStateNow is async now, and it drains the pending set at
  // the top but writes _lastAgentJson after its awaits — so two overlapping
  // runs would compare against a half-updated map and re-broadcast rows that
  // had not changed. Same interleaving the outbox flush had to be chained
  // against; here holding the handle is enough, because the handle IS the
  // "one in flight" flag.
  //
  // Anything queued while a run was in flight would otherwise sit there until
  // the next unrelated call, so the drain re-arms itself if the set refilled.
  _broadcastTimer = setTimeout(() => {
    _broadcastStateNow()
      .catch(e => console.error(`[broadcast] state broadcast failed: ${e?.message || e}`))
      .finally(() => {
        _broadcastTimer = null
        if (_pendingBroadcastAgentIds.size) broadcastState()
      })
  }, 50)
}

function mintFleetId() {
  return `fleet:${randomUUID().slice(0, 8)}`
}

function surfaceSpawnBounce(error) {
  const payload = {
    ...(error.payload || {}),
    message: error.message,
    ts: Date.now(),
  }
  // 2a: raise the collision as a notification card via the real notif spine
  // (collision detected + surfaced — the refactor's value). Action buttons
  // (pick-another / respawn behavior) are a tracked post-cutover follow-up (2b),
  // OMITTED here so we don't ship dead buttons. The notif Item type has actions
  // optional and the adapter handles no-actions safely.
  const agentId = payload.existing?.id || payload.name || 'unknown'
  const item = {
    id: `spawn-bounce:${agentId}`,
    kind: 'bounce',
    from: agentId,
    title: 'Spawn name collision',
    body: error.message,
    present: { chat: true, hud: true },
    priority: 'high',
  }
  payload.item = item
  raiseItem(SERVER_OWNER_ID, item)
  broadcastEvent('spawn-bounced', payload)
  throw error
}

// A fresh spawn is a new-agent intent. If its tentative name is occupied, the
// registering agent gets a deterministic variant from FleetStore's allocator.
// Non-fresh spawns keep the old convenience behavior: a live exact-name match
// wakes the existing agent by durable fleet id.
async function resolveSpawnTarget(name, respawn, { fresh = false, requested = {} } = {}) {
  if (respawn || !name || !fleetStore) return { name, respawn }
  let resolved
  try {
    resolved = resolveSpawnCollision({
      name,
      respawn,
      fresh,
      requested,
      liveMatches: await fleetStore.getLiveAgentsByFriendlyName(name),
    })
  } catch (e) {
    if (e instanceof SpawnBounceError) return surfaceSpawnBounce(e)
    throw e
  }
  const existing = resolved.existing
  if (!existing) return { name: resolved.name, respawn: resolved.respawn }
  try {
    await fleetStore.share({
      type: 'activity', from: existing.id, to: existing.id,
      text: 'spawn', metadata: { tool: 'spawn', synthetic: true }, unread: false,
    })
    broadcastState(existing)
  } catch (e) {
    console.error(`[spawn] synthetic activity failed for ${existing.id}: ${e.message}`)
  }
  // Carry the resolved fleet-id, NOT the friendly name, into the wake. The name
  // is re-resolvable to the wrong (dead/corrupted) namesake downstream; the id is
  // the permanent anchor. fleet-spawn's `fleet:`-prefix branch resumes that exact
  // identity's session. This is the S2 half of the wake fix (identity, not
  // name-grep) — see scratch/registration-rules.md.
  return { name: resolved.name, respawn: resolved.respawn }
}

function deliverSpawnMailboxCompletion(entry, status, detail) {
  if (entry.kind !== 'spawn') return
  const label = detail.label || entry.meta?.name || detail.agentId || entry.meta?.agentId || 'mint'
  Promise.resolve(fleetStore?.share?.({
    type: 'spawn_mailbox',
    from: 'fleet:tlda',
    text: `spawn mailbox ${status}: ${label}`,
    unread: false,
    agentId: detail.agentId || entry.meta?.agentId || null,
    metadata: {
      type: 'mailbox_complete',
      mailbox_id: entry.id,
      mailbox_kind: entry.kind,
      owner_id: entry.ownerId,
      label,
      status,
      ...detail,
    },
  })).catch(e => console.error(`[spawn-mailbox] failed to record ${entry.id}: ${e.message}`))
}

// The record above is written for every settle and addressed to nobody, which is
// right for a record. It is not a delivery: share() builds its recipient list
// from `to`, so an entry with none reaches no inbox, and no reader of type
// `spawn_mailbox` exists. The caller is told "failure will arrive from the server
// mailbox" and, for the whole life of this path, nothing ever did — four mints
// died that way on 8/8 and every caller was told it worked.
//
// Delivered only where the daemon refused or threw, which carries a real error
// string. NOT for the login clock at the readiness settle: a timeout is not a
// failure (Skip 7/22, reasoned out in the onExpire comment above), and that
// decision is left exactly as it is.
// A cap refusal names the box's own remedies (hibernate one, raise the cap)
// and not the one that adds no load to it: a cloud machine, which the daemon
// cannot name because cloud machines are server configuration. Callers on a
// loaded Mini kept retrying the mint instead.
function cloudLaunchAlternative(reason) {
  if (!/refused: .*\bcap is \d+/.test(reason)) return ''
  const machines = Object.entries(serverRuntimeConfig.cloudMachines || {})
    .filter(([, machine]) => machine?.launch).map(([name]) => name)
  if (!machines.length) return ''
  return `\n\nA cloud session runs off this box and outside its cap: \`cloud_launch\` with machine ${machines.map(name => `\`${name}\``).join(' or ')}, a name, and the prompt as its first turn.`
}

const chatMintProgress = createMintProgressNotice({
  getAgent: id => fleetStore.getAgent(id),
  chat: (...args) => fleetStore.chat(...args),
})

function deliverSpawnLaunchFailure(entry, detail) {
  if (entry.kind !== 'spawn' || !entry.ownerId) return
  const label = detail.label || entry.meta?.name || entry.meta?.agentId || 'mint'
  const agentId = detail.agentId || entry.meta?.agentId || null
  const reason = detail.error || detail.reason || 'launch-failed'
  // NOT optional-chained. This alarm exists because four mints died on 8/8 and
  // every caller was told it worked; a delivery that silently no-ops when the
  // method is missing reproduces exactly that failure one layer up. Let it throw
  // into the catch below, which says so.
  Promise.resolve(fleetStore.chat(
    'fleet:tlda',
    entry.ownerId,
    `**mint failed** — \`${label}\` never launched.\n\n${reason}${cloudLaunchAlternative(reason)}\n\nagent_id: \`${agentId || '(none)'}\` · mailbox: \`${entry.id}\``,
    { type: 'spawn_launch_failed', mailbox_id: entry.id, agent_id: agentId, reason },
  )).catch(e => console.error(`[spawn-mailbox] failed to deliver ${entry.id}: ${e.message}`))
}

const LIFECYCLE_WAKE_REPLY_WAIT_MS = Number(process.env.TLDA_LIFECYCLE_WAKE_REPLY_WAIT_MS || 20_000)

// The wake twin of the above. A wake failure reported as `mint failed`
// asserts something untrue about what was attempted and sends the 3am reader
// looking for a mint that never happened; the agent exists, it has history,
// and what failed is bringing it back. Same delivery contract (missing method
// throws rather than no-ops), truthful wording.
function deliverWakeLaunchFailure(entry, detail) {
  if (entry.kind !== 'spawn' || !entry.ownerId) return
  const label = detail.label || entry.meta?.name || entry.meta?.agentId || 'agent'
  const agentId = detail.agentId || entry.meta?.agentId || null
  const reason = detail.error || detail.reason || 'wake-failed'
  Promise.resolve(fleetStore.chat(
    'fleet:tlda',
    entry.ownerId,
    `**wake failed** — \`${label}\` did not come back.\n\n${reason}\n\nagent_id: \`${agentId || '(none)'}\` · mailbox: \`${entry.id}\``,
    { type: 'wake_launch_failed', mailbox_id: entry.id, agent_id: agentId, reason },
  )).catch(e => console.error(`[spawn-mailbox] failed to deliver ${entry.id}: ${e.message}`))
}

// Mint and wake share the spawn outcome path; the failure notice must say
// which was attempted. pendingAgentId is set only for fresh mints.
function deliverSpawnOutcomeFailure(entry, detail, pendingAgentId) {
  // A launch stopped because its agent was killed while starting: the kill
  // is the outcome, and its requester already has it.
  if (isRetiredDuringLaunch(detail)) return
  if (pendingAgentId) return deliverSpawnLaunchFailure(entry, detail)
  return deliverWakeLaunchFailure(entry, detail)
}

// The readiness settle — the mint launched, and the agent had not logged in by
// the deadline. It is the ONLY settle with no delivery: the three launch-failure
// sites above all reach the owner, and this one wrote a `to`-less record and
// stopped. So the caller was told an outcome would arrive and, for a timeout,
// none ever did — three mints died that way on 08-13 alone.
//
// This does NOT reclassify it. Skip's 7/22 decision is that a timeout is not a
// failure, and it stands: the wording says the agent has not answered, not that
// the mint failed, and it does not go through deliverSpawnLaunchFailure. His
// reasoning was against manufacturing a failure out of a deadline; it was never
// a reason to leave a waiting caller with nothing. (The `onExpire` no-op that
// carries that decision is a different path and is untouched.)
//
// It carries the PANE. The notice firing with nothing actionable in it is the
// defect this half closes: the launch did not work, the system does not know how
// to fix it, and Skip's rule for exactly that case is to report what it has
// rather than to name the failure and stop --
//
//   "if the app doesn't know how to fix it, at least report the info it has so
//    it's easy for the agent"
//
// The inability is what makes the report load-bearing. Every cause of this
// notice is obvious on sight in the pane and opaque as a sentence: a kickoff
// unsent at the composer, a confirm dialog nobody recognised, a trust prompt.
// Asking the daemon for the pane is the sanctioned direction -- a fact request,
// not the server modelling machine-local state.
//
// The pane is best-effort and the notice is not. A capture that fails still
// delivers, saying it could not look, because a missing pane must never turn
// into a missing notice.
function deliverSpawnNoAnswer(entry, detail) {
  if (entry.kind !== 'spawn' || !entry.ownerId) return
  const label = detail.label || entry.meta?.name || entry.meta?.agentId || 'mint'
  const agentId = detail.agentId || entry.meta?.agentId || null
  const observed = async () => {
    if (!agentId) return 'No agent id on this mailbox, so there is no terminal to look at.'
    try {
      const agent = await fleetStore.getAgent?.(agentId)
      if (!agent) return `I could not look at ${label}'s terminal: no agent row for \`${agentId}\`.`
      // An agent that has not logged in has no daemon route -- login is what
      // writes one -- so asking for the route here failed on every notice this
      // sends. The mint recorded which daemon it launched on; ask that one.
      const route = await fleetStore.getAgentDaemonRoute?.(agent.id)
      const daemonKey = route?.daemon_key || agent.metadata?.spawn_daemon_key || null
      if (!daemonKey) return `I could not look at ${label}'s terminal: no daemon route and no recorded launch daemon for \`${agentId}\`.`
      const observedAt = new Date().toISOString()
      const { pane } = await sendDaemonEphemeral(daemonKey, 'capture-pane', { agent_id: agent.id, lines: 60 })
      if (typeof pane !== 'string' || !pane.trim()) return `I looked at ${label}'s terminal at ${observedAt} and it was empty.`
      return observedTerminalReport(label, pane, observedAt)
    } catch (e) {
      return `I could not look at ${label}'s terminal: ${e.message}.`
    }
  }
  // Not optional-chained, for the same reason the launch-failure delivery is not:
  // a delivery that silently no-ops when the method is missing reproduces the
  // exact defect it exists to close.
  Promise.resolve(observed()).then(terminal => chatMintProgress(
    entry,
    // Worded as what it is: a launch still in progress. Ending this with the
    // label `login-timeout` read as a failure, and on 2026-11-11 a caller killed
    // eight mints at this notice that were on their way to logging in.
    `**\`${label}\` has not logged in yet** — it launched and is still starting; under load a launch can take a few minutes to reach login. Nothing has failed: the mint keeps waiting, and the agent appears in the roster, with its task, when it logs in. Killing or re-minting it now throws away a launch that may be about to arrive.\n\n${terminal}\n\nagent_id: \`${agentId || '(none)'}\` · mailbox: \`${entry.id}\``,
    { type: 'spawn_no_answer', mailbox_id: entry.id, agent_id: agentId, reason: detail.reason || 'login-timeout' },
  )).catch(e => console.error(`[spawn-mailbox] failed to deliver no-answer for ${entry.id}: ${e.message}`))
}

// A spawn that SUCCEEDS with a narrower grant than was asked for is the quietest
// failure this system has. `deliverSpawnMailboxCompletion` above is a record
// addressed to nobody, so the caller is told the mint worked and never told the
// request was refused: a `math` seat asked for `app-dev` on every mint for a day,
// got `math` every time, and found out by watching four agents fail to commit.
//
// Delivered to the owner, not the server owner — a routine clamp is not Skip's
// business, and the person who needs it is the one who asked. Fires only when the
// granted profile differs from the requested one, so it is rare and always
// actionable: the reason names which knob to reach for.
function deliverSpawnPermissionClamp(entry, detail) {
  if (entry.kind !== 'spawn' || !entry.ownerId) return
  const clamp = detail?.permissionClamp
  if (!clamp?.requested) return
  const label = detail.label || entry.meta?.name || 'mint'
  const agentId = detail.agentId || entry.meta?.agentId || null
  Promise.resolve(fleetStore.chat(
    'fleet:tlda',
    entry.ownerId,
    `**permissions clamped** — \`${label}\` launched, but not on the profile you asked for.\n\n`
    + `requested \`${clamp.requested}\` · granted \`${clamp.granted}\` · clamped by ${clamp.by}`
    + `${clamp.byProfile ? ` \`${clamp.byProfile}\`` : ''}\n\n`
    + `agent_id: \`${agentId || '(none)'}\``,
    { type: 'spawn_permission_clamped', mailbox_id: entry.id, agent_id: agentId, ...clamp },
  )).catch(e => console.error(`[spawn-mailbox] failed to deliver clamp notice for ${entry.id}: ${e.message}`))
}

function isIndeterminateSpawnOutcome(value) {
  const reason = value?.reason || value?.code
  const message = value?.error || value?.message || String(value || '')
  return reason === 'indeterminate-after-restart'
    || /outcome is indeterminate after process restart/i.test(message)
}

function loginDaemonRouteProof(msg = {}) {
  const machineId = msg.machine_id || null
  const envName = msg.env_name || null
  const daemonKey = msg.daemon_key || (machineId && envName ? daemonAddress(machineId, envName) : null)
  if (!daemonKey) return null
  const keyParts = daemonKey.split(':')
  const resolvedMachineId = machineId || keyParts[0] || null
  const resolvedEnvName = envName || keyParts.slice(1).join(':') || null
  if (!resolvedMachineId || !resolvedEnvName) return null
  if (machineId && envName && daemonKey !== daemonAddress(machineId, envName)) {
    const err = new Error(`login daemon route mismatch: daemon_key ${daemonKey} does not match ${daemonAddress(machineId, envName)}`)
    err.status = 400
    throw err
  }
  return {
    daemon_key: daemonKey,
    machine_id: resolvedMachineId,
    env_name: resolvedEnvName,
  }
}

function settleSpawnMailboxIndeterminate(mailbox, detail) {
  const error = detail.error || 'spawn outcome is indeterminate after daemon restart'
  const settled = mailboxLibrarian.indeterminate(mailbox.id, error, {
    reason: 'indeterminate-after-restart',
    ...detail,
    error,
  })
  if (settled) deliverSpawnMailboxCompletion(settled, 'indeterminate', {
    reason: 'indeterminate-after-restart',
    ...detail,
    error,
  })
}

// An agent's project is a label, in the one namespace names and labels share,
// so a project filter and a project chip are ordinary label matches with
// nothing behind them. An agent has one project, so a new one replaces the old
// rather than accumulating; no project leaves whatever it already had, since a
// login from outside a repository is not a statement that the agent moved.
const PROJECT_LABEL_PREFIX = 'project:'

function withProjectLabel(labels, project) {
  const existing = Array.isArray(labels) ? labels : []
  if (!project) return existing
  const label = `${PROJECT_LABEL_PREFIX}${project}`
  const kept = existing.filter(entry => !String(entry).startsWith(PROJECT_LABEL_PREFIX))
  return kept.includes(label) ? kept : [...kept, label]
}

// What death does, in one place.
//
// Five call sites held the identical pair -- `markDead` then a DEAD runtime
// state -- and none of them stopped the agent's process. Skip's ruling,
// 2026-10-03 (message 8895663, "lol yes" to "when an agent is killed, should
// any process still running for it be stopped too? Today it isn't.") makes the
// process part of what death means, so it belongs here rather than bolted onto
// whichever site happens to be the one that killed something.
//
// The daemon is told, not asked: it owns machine-local process liveness, and
// retirement is the server's fact about the identity. Telling it also closes
// the wake routes, which is the half that matters -- a kill without the flag
// leaves an identity that anything may start again, which is the 2026-10-03
// defect exactly.
//
// Retirement is best-effort and the death is not: an unreachable daemon must
// not leave an agent that the server still believes is alive and delivering to.
// So a failure warns and the death stands, which is the weaker of the two bad
// states -- a stopped delivery with a stray process, rather than a live row
// nobody retired. The stray process announces itself at its next login.
async function retireAgentOnOwningDaemon(agentId, reason = null, { retired = true, cause = null } = {}) {
  try {
    if (!agentId || !fleetStore) return false
    const route = await fleetStore.getAgentDaemonRoute?.(agentId)
    const agent = route ? null : await fleetStore.getAgent?.(agentId)
    const daemonKey = route?.daemon_key || agent?.metadata?.spawn_daemon_key || null
    if (daemonless(daemonKey)) return false
    if (!daemonKey) {
      console.warn(`[fleet] retirement for ${agentId} not sent: no owning daemon resolvable`)
      return false
    }
    // Its own bound, not the launch options. Retirement is a flag write plus a
    // kill, which a reachable daemon answers in milliseconds, and this is
    // awaited inside request paths -- `kill-session` among them. The launch
    // bounds are 60s per attempt and 330s total because a launch really can
    // take minutes; borrowing them here would mean a kill hanging for five and
    // a half minutes whenever the daemon is down, which is a worse failure than
    // the one being fixed.
    await sendDaemonDurable(daemonKey, 'agent-retired', { agent_id: agentId, retired, reason, ...(cause ? { cause } : {}) },
      { attemptTimeoutMs: 10_000, totalDeadlineMs: 20_000 })
    return true
  } catch (e) {
    console.warn(`[fleet] retirement for ${agentId} failed: ${e?.message || e}`)
    return false
  }
}

// `reason` is a code; `cause` is what the failing operation reported, carried
// beside it so the daemon's record of the retirement says why.
async function markAgentDeadAndRetire(agentId, reason = null, { cause = null } = {}) {
  if (!agentId) return
  // Who to tell if a process turns up for this identity afterwards, read
  // BEFORE the death. `markDead` retires the agent's tasks, so the party who
  // was waiting on it stops being findable in the very motion that creates the
  // thing they would need to be told about.
  //
  // Measured on the live testing server, 2026-10-03 09:52:43Z: the login notice
  // fired correctly for `dead-login-probe`, resolved its owner from active
  // tasks, found none because the death had just retired the only one, and
  // reached nobody. The lifecycle event landed; the chat did not.
  let noticeOwner = null
  try {
    const tasks = await fleetStore.getActiveTasksByAgent?.(agentId) || []
    const agent = await fleetStore.getAgent?.(agentId)
    noticeOwner = tasks[0]?.delegated_by || agent?.parent_agent_id || null
  } catch (e) {
    // Swallowed deliberately: this is a provenance read on the way to a death
    // that must not fail. Losing the owner costs the notice its addressee and
    // the lifecycle event still announces the state; failing the death instead
    // would leave a live row the server keeps delivering to, which is the
    // defect this whole change exists to remove.
    console.warn(`[fleet] death notice owner for ${agentId} unresolved: ${e?.message || e}`)
  }
  await fleetStore.markDead?.(agentId)
  noteDaemonCapabilitiesChanged({ routes: true })
  // Every death path comes through here; the dead row leaves open tabs only if
  // it is broadcast.
  broadcastState(agentId)
  await fleetStore.recordRuntimeState(agentId, { kind: RUNTIME_KIND.AI, status: RUNTIME_STATUS.DEAD }, Date.now())
  if (noticeOwner) {
    await fleetStore.updateAgentMeta?.(agentId, { retiredNoticeOwner: { id: noticeOwner, reason: reason || null } })
  }
  await retireAgentOnOwningDaemon(agentId, reason, { cause })
  await fleetBroker?.deleteAgentConsumers(agentId)
}

async function failServerMintShell(agentId, reason, { cause = null } = {}) {
  if (!agentId) return
  spawnLibrarian.failPending(agentId, reason || 'launch-failed')
  const shell = await fleetStore.getAgent?.(agentId)
  if (!shell?.metadata?.shell) return
  // A composed mint+delegate attaches the task to this shell before the daemon
  // is asked to launch, so a launch that fails must take the task with it. The
  // two-call form got this for free by refusing to send leg 2 after a join
  // failure; composing the operation moves that guard here, where it also covers
  // a caller that stopped listening.
  //
  // A handed-off task is someone else's work, delegated before this mint, so
  // retracting it would close the upstream delegator's task because a
  // successor failed to start. It goes back to the agent that handed it off.
  for (const task of await fleetStore.getActiveTasksForGoneAgent?.(agentId) || []) {
    const handedOffBy = task.metadata?.handoff_from
    if (handedOffBy && handedOffBy !== agentId) {
      await transferTaskLifecycle({
        fleetStore,
        task,
        fromAgentId: null,
        toAgentId: handedOffBy,
        message: `The successor minted to take this task (${agentId}) did not start (${reason || 'mint-launch-failed'}${cause ? `: ${cause}` : ''}), so the task is back with you.`,
        eventMetadata: { transfer: true, previous_agent: agentId, handoff_returned: true, reason: reason || 'mint-launch-failed' },
        taskMetadataPatch: { handoff_from: undefined },
      })
      continue
    }
    await fleetStore.retractTask?.(task.id, { retractedBy: 'mint-launch-failed' })
  }
  await markAgentDeadAndRetire(agentId, reason || 'mint-launch-failed', { cause })
  // F3(a): the launch failed server-side — tell the owning daemon so it can
  // examine its mint row now (a live process emits the P1 leaked-alive
  // verdict) rather than waiting for the sweep. Unawaited by design: the
  // death is recorded above, and the loud path must not wait on a daemon.
  // The helper is total (never rejects), so floating it is safe.
  void notifyOwningDaemonOfFailure({
    store: fleetStore,
    send: (daemonKey, op, params) => sendDaemonDurable(daemonKey, op, params, launchRpcOptions()),
    log: console,
  }, agentId, reason)
  // The id is the point: a no-arg broadcast queues nothing, so no agents-delta
  // ever carries this death and browsers render the shell's stale status forever.
  broadcastState(agentId)
}

// The delegate operation, callable from somewhere other than the WS case that
// used to hold it inline. `performSpawnRelay` composes mint+delegate into one
// server-side operation, and it needs to attach the task itself rather than
// handing the caller an agent id and trusting it to come back for leg 2.
//
// Returns `{ error }` for a refusal the caller should surface, or
// `{ reply, finish }` on success. `finish` is the post-reply work (the wake);
// the WS case runs it after replying, exactly as the inline body did.
async function performDelegate(msg) {
  const {
    agent: agentQuery,
    description,
    message: taskMsg,
    success_criteria,
    blocked_by,
    from,
    requires_approval,
    at,
    notify_every,
    expires_at,
    allow_pending_agent,
    operation_id,
    task_id,
    handoff,
  } = msg
  if (!agentQuery || (!description && !task_id)) return { error: 'missing agent or description' }
  if (task_id && !taskMsg) return { error: 'missing message for existing task delegation' }
  if (handoff && !task_id) return { error: 'handoff requires task_id: it hands an existing task to a successor' }
  const previous = operation_id ? await fleetStore.getDelegateOperationResult?.(operation_id) : null
  if (previous?.delegateEventId) {
    return {
      reply: {
        ok: true,
        task_id: previous.taskId,
        delegate_event_id: previous.delegateEventId,
        event_id: previous.delegateEventId,
        event_ids: previous.eventIds,
        operation_id,
        idempotent: true,
      },
    }
  }
  const traceId = msg.trace_id || (operation_id ? `delegate:${operation_id}` : createTraceId('delegate'))
  controlPlaneTraces.append({
    trace_id: traceId,
    component: 'server',
    operation: 'delegate.ingress',
    status: 'received',
    detail: { from, agent: agentQuery, operation_id: operation_id || null },
  })
  const resolved = await fleetStore.findAgent(agentQuery) || (
    allow_pending_agent && typeof agentQuery === 'string' && agentQuery.startsWith('fleet:')
      ? { id: agentQuery, friendly_name: null }
      : null
  )
  if (!resolved) return { error: `agent not found: ${agentQuery}` }
  const existingTask = task_id ? await fleetStore.getTask?.(task_id) : null
  if (task_id && !existingTask) return { error: `task not found: ${task_id}` }
  if (existingTask && (existingTask.status === 'done' || existingTask.status === 'retracted')) return { error: `cannot delegate closed task: ${task_id}` }
  const fromAgent = from ? await fleetStore.findAgent(from) : null
  // No authorization gate here. The fence lives in the MCP layer, which is where
  // agents act — see the authorization gate section in AGENTS.md. The HTTP twin at
  // POST /api/tasks/delegate is ungated in the same way, so the two agree on who
  // may re-delegate. They do NOT otherwise agree — the HTTP route sends no wake,
  // has no operation_id idempotency, and drops at/expires_at and
  // requires_approval. That divergence is a known bug, not a licence to add a
  // gate back here.
  const taskId = previous?.taskId || task_id || `${resolved.id.slice(0, 10)}-${Date.now().toString(36)}`
  const nowMs = Date.now()
  const now = new Date(nowMs).toISOString()
  const atMs = at ? Date.parse(at) : nowMs
  const expiresAtMs = expires_at ? Date.parse(expires_at) : Infinity
  if (at && !Number.isFinite(atMs)) return { error: 'at must be an ISO timestamp' }
  if (notify_every != null && (!Number.isFinite(Number(notify_every)) || Number(notify_every) <= 0)) return { error: 'notify_every must be a positive number of seconds' }
  if (expires_at && !Number.isFinite(expiresAtMs)) return { error: 'expires_at must be an ISO timestamp' }
  if (Number.isFinite(expiresAtMs) && Number.isFinite(atMs) && expiresAtMs <= atMs) return { error: 'expires_at must be later than at' }
  const notifyEverySeconds = notify_every != null ? Number(notify_every) : null
  const reminderAtMs = atMs > nowMs
    ? atMs
    : notifyEverySeconds
      ? nowMs + notifyEverySeconds * 1000
      : NaN
  const metadata = {
    trace_id: traceId,
    ...(operation_id ? { client_operation_id: operation_id } : {}),
    ...(requires_approval ? { requires_approval: true } : {}),
    ...(allow_pending_agent && !await fleetStore.findAgent(agentQuery) ? { pending_spawn_delegate: true } : {}),
    ...(task_id ? { transfer: true, previous_agent: existingTask.agent, ...(handoff ? { handoff: true } : {}) } : {}),
    at: new Date(atMs).toISOString(),
    ...(notify_every != null ? { notify_every: Number(notify_every) } : {}),
    ...(expires_at ? { expires_at: new Date(expiresAtMs).toISOString() } : {}),
  }
  const delegateMetadata = {
    trace_id: traceId,
    ...(operation_id ? { client_operation_id: operation_id } : {}),
    fromLabel: fromAgent?.friendly_name || from || '',
    toLabel: resolved.friendly_name || resolved.id,
    criteria: success_criteria || [],
    message: taskMsg || '',
    ...(at ? { at: new Date(atMs).toISOString() } : {}),
    ...(Number.isFinite(reminderAtMs) && reminderAtMs < expiresAtMs
      ? { next_fire_at: new Date(reminderAtMs).toISOString() }
      : {}),
    ...(notifyEverySeconds ? { repeat_seconds: notifyEverySeconds } : {}),
    ...(expires_at ? { expires_at: new Date(expiresAtMs).toISOString() } : {}),
    ...(task_id ? { transfer: true, previous_agent: existingTask.agent, ...(handoff ? { handoff: true } : {}) } : {}),
  }
  let delegateEvent
  if (existingTask) {
    const transfer = await transferTaskLifecycle({
      fleetStore,
      task: existingTask,
      fromAgentId: from || null,
      toAgentId: resolved.id,
      message: taskMsg,
      // `delegate` has always accepted `description`; on this branch it was
      // silently dropped, so a caller restating a standing task got its old
      // headline back. Absent, the existing description stands.
      description,
      delegatedAt: now,
      handoff: !!handoff,
      eventMetadata: delegateMetadata,
      eventOptions: { unread: atMs <= nowMs },
      taskMetadataPatch: {
        at: new Date(atMs).toISOString(),
        notify_every: notify_every != null ? Number(notify_every) : undefined,
        expires_at: expires_at ? new Date(expiresAtMs).toISOString() : undefined,
        // Who handed it over, so a successor that never launches can give the
        // task back (failServerMintShell). The transfer keeps `delegated_by`,
        // which is what routes the successor's report upstream.
        handoff_from: handoff ? existingTask.agent : undefined,
      },
    })
    delegateEvent = transfer.event
  } else {
    const task = {
      id: taskId, agent: resolved.id, description,
      message: taskMsg || description,
      delegated_by: from || null, delegated_at: now,
      status: blocked_by?.length ? 'blocked' : 'pending',
      acknowledged: false,
      blockedBy: blocked_by || undefined,
      success_criteria: success_criteria || undefined,
      metadata: Object.keys(metadata).length ? metadata : undefined,
    }
    await fleetStore.upsertTask(task)
    delegateEvent = await fleetStore.delegate?.(from, resolved.id, taskId, description, delegateMetadata, {
      unread: !Number.isFinite(atMs) || atMs <= Date.now(),
    })
  }
  if (existingTask) {
    const pendingTimers = await fleetStore.listPendingTimerEvents?.() || []
    for (const timer of pendingTimers) {
      if (timer.metadata?.task_id === taskId) await serverTimerScheduler?.cancel(Number(timer.id))
    }
  }
  if (Number.isFinite(reminderAtMs) && reminderAtMs < expiresAtMs) {
    await fleetStore.share({
      type: 'timer',
      from: from || resolved.id,
      to: resolved.id,
      text: `⏱ ${description}`,
      metadata: {
        pending: true,
        fire_at: new Date(reminderAtMs).toISOString(),
        message: `Task reminder: ${description}`,
        task_id: taskId,
        ...(notifyEverySeconds ? { repeat_seconds: notifyEverySeconds } : {}),
        ...(expires_at ? { expires_at: new Date(expiresAtMs).toISOString() } : {}),
      },
      unread: false,
    })
    await serverTimerScheduler?.refresh()
  }
  if (Number.isFinite(expiresAtMs)) {
    await fleetStore.share({
      type: 'timer',
      from: from || resolved.id,
      to: resolved.id,
      text: `Task expired: ${description}`,
      metadata: {
        pending: true,
        fire_at: new Date(expiresAtMs).toISOString(),
        task_id: taskId,
        task_expiry: true,
      },
      unread: false,
    })
    await serverTimerScheduler?.refresh()
  }
  controlPlaneTraces.append({
    trace_id: traceId,
    component: 'fleet-store',
    operation: existingTask ? 'delegate.transfer' : 'delegate.insert',
    status: 'stored',
    detail: { task_id: taskId, event_id: delegateEvent?.id, from, to: resolved.id },
  })
  broadcastState(resolved.id)
  return {
    reply: {
      ok: true,
      task_id: taskId,
      delegate_event_id: delegateEvent?.id || null,
      event_id: delegateEvent?.id || null,
      event_ids: [delegateEvent?.id].filter(id => id != null),
      operation_id: operation_id || null,
      trace_id: traceId,
    },
    finish: async () => {
      if (!Number.isFinite(atMs) || atMs <= Date.now()) {
        await requestWake(resolved.id, await taskDelegateWakeText(description, resolved.id, from), from, traceId, { sourceEventId: delegateEvent?.id || null, sourceTaskId: taskId, priority: 'urgent' })
      }
    },
  }
}

// One turn keyed to the agent's newest unread delivery, as for a notification
// (cloud-machine-wake.mjs). Nothing unread is refused by name there.
async function wakeCloudMachineAgent(agent) {
  const [newest] = await fleetStore.getInboxDeliveriesLimited(agent.id, 1, 1, { view: 'recent' })
  const result = await cloudMachineWake.notify(agent.id, newest ? { sourceEventId: newest.id } : {})
  const label = agent.friendly_name || agent.id
  if (!result.ok) return { ok: false, agent: label, agent_id: agent.id, channel: 'claude-cloud-cli', reason: result.reason, error: `no turn was queued into ${label}'s cloud session: ${result.reason}` }
  return { ok: true, agent: label, agent_id: agent.id, ...result }
}

async function performSpawnRelay(caller, msg) {
  if (!caller?.id) throw new Error('spawn caller identity is required')
  const {
    name, agent, model, project: requestedProject, cwd: requestedCwd, respawn, fresh, refresh, effort, mode,
    permissionRequest, enroll, routeAgent,
    iLikeToLiveDangerously, mailboxTarget, modelOptions, force, machine, claudeCenter,
    pretty_name: requestedPrettyName,
  } = normalizeSpawnRelayInput(msg)
  let project = requestedProject
  let cwd = requestedCwd
  if (refresh) {
    throw new Error('refresh is disabled through MCP spawn; recover the original resume handle before respawning')
  }
  const shouldRespawn = !!respawn || (!fresh && !refresh && !!agent)
  let spawnName = fresh ? name : (agent || name)
  let refreshTarget = null
  let routeTarget = null
  if ((shouldRespawn || refresh) && agent) {
    const existing = await fleetStore?.findAgent(agent)
    routeTarget = existing || null
    // Carry the fleet-id (not the friendly name) so the wake targets that exact
    // identity's session — fleet-spawn re-resolves a name to the wrong namesake,
    // but resumes a `fleet:` id directly. findAgent is now liveness-aware, so it
    // already picked the live holder; pass that choice through, don't re-grep.
    spawnName = existing?.id || agent
    if (refresh) refreshTarget = existing
  }
  if (fresh && routeAgent) {
    routeTarget = await fleetStore?.findAgent(routeAgent) || null
    if (!routeTarget) throw new Error(`spawn route anchor not found: ${routeAgent}`)
    ;({ cwd, project } = inheritedMintPlace(routeTarget, { cwd, project }))
  }
  if (!spawnName) throw new Error(fresh ? 'fresh spawn requires name' : 'agent name required')
  if (refresh && !refreshTarget) refreshTarget = await fleetStore?.findAgent(spawnName)
  if ((shouldRespawn || refresh) && !routeTarget) routeTarget = await fleetStore?.findAgent(spawnName) || null
  if ((shouldRespawn || refresh) && !routeTarget) throw new Error(`spawn target not found: ${spawnName}`)
  // A Claude cloud agent has no daemon process to start: its wake is a turn
  // queued into its joined session, the transport requestWake selects for it.
  if (shouldRespawn && !refresh && await cloudMachineWake?.route(routeTarget.id)) return wakeCloudMachineAgent(routeTarget)
  const requestedSpec = { model, project }
  const route = await resolveSpawnMachine({
    caller,
    targetAgent: routeTarget,
    fresh: !!fresh,
    respawn: shouldRespawn && !refresh,
    refresh: !!refresh,
    machine,
    fleetStore,
    daemonConnections,
    onDaemonMissing: (machineId, context, detail) => logSpawnDaemonMiss(machineId, context, detail),
  })
  const machineId = route.machine_id
  if (fresh && project) {
    const record = await readProject(project)
    if (!record || !mintableProjects([record], Object.values(readSourceBindingRegistry().bindings || {}), route).length) {
      throw new Error(`Project "${project}" is not an active project bound on ${route.machine_id}:${route.env_name}`)
    }
  }
  const resolved = resolveSpawnTarget
    ? await resolveSpawnTarget(spawnName, shouldRespawn && !refresh, {
        fresh: !!fresh,
        requested: requestedSpec,
      })
    : { name: spawnName, respawn: shouldRespawn && !refresh }
  const pendingAgentId = (!resolved.respawn && !refresh) ? mintFleetId() : null
  const targetAgentId = pendingAgentId || routeTarget?.id || (resolved.name?.startsWith?.('fleet:') ? resolved.name : null)
  const mailbox = mailboxLibrarian.start({
    kind: 'spawn',
    ownerId: caller.id,
    timeoutMs: Number(process.env.TLDA_SPAWN_MAILBOX_DEADLINE_MS || 5 * 60_000),
    meta: {
      name: spawnName,
      agentId: targetAgentId,
      machineId,
      fresh: !!fresh,
      respawn: refresh ? false : resolved.respawn,
      refresh: !!refresh,
    },
  })
  const readiness = pendingAgentId
    ? spawnLibrarian.awaitLogin({
      id: pendingAgentId,
      name: spawnName,
      spec: requestedSpec,
      // Past the deadline the owner hears that it has not answered yet; the
      // mint keeps waiting and completes if it logs in.
      onDeadline: () => deliverSpawnNoAnswer(mailbox, { reason: 'login-timeout', label: spawnName, agentId: pendingAgentId }),
    })
    : null
  // What the agent will actually run as, not what the caller asked for.
  //
  // This wrote `model` straight through, and a caller almost never names one --
  // so the field was simply absent on most mints, and stayed absent, because
  // the only other writer is a fill-only RPC. Skip: "we are not supposed to
  // record the requested model, ie nothing for default ... we are supposed to
  // record (by alias) the one used ... this field is not supposed to be blank."
  //
  // Measured before this changed: 752 of the 1,483 agents minted since the
  // daemon default moved had no model recorded, so it was still accumulating
  // while a display default made the column look full.
  //
  // A first guess, written so the row is never blank on arrival where the
  // server holds daemon config. It usually does not -- daemon.yaml lives on
  // the daemon's machine, not the server's -- so an unnamed model resolves to
  // nothing here and the row starts blank. The daemon's mint reply carries
  // the alias it actually resolved, and that truth overwrites this guess
  // below. A spawn never fails for want of a label either way.
  let mintedModelAlias = null
  try {
    const mintDaemonConfig = cwd ? readDaemonConfigForCwd(cwd) : readDaemonConfig()
    mintedModelAlias = resolveModelSpec(model, { config: withDaemonModelAliases({}, mintDaemonConfig) })?.alias || null
  } catch {
    mintedModelAlias = String(model || '').trim() || null
  }
  let reservedFriendlyName = null
  if (pendingAgentId) {
    const now = new Date().toISOString()
    const assignedName = await fleetStore.allocateFreshFriendlyName(spawnName, { excludeId: pendingAgentId })
    reservedFriendlyName = assignedName
    await fleetStore.upsertAgent({
      id: pendingAgentId,
      friendly_name: assignedName,
      pretty_name: requestedPrettyName ?? null,
      // Project membership is a label and belongs on the initial row, so its
      // label_history span opens at registered_at.
      labels: withProjectLabel([], project),
      registered_at: now,
      last_seen: now,
      dead: false,
      human: false,
      // The spawn already knows all three — `project`, `cwd` and `model` come in on
      // the request and are handed to the daemon — but none of them were written
      // to the row, so the agent directory had nothing to group by. Every living
      // agent read as project-less, and the index's per-project cells could only
      // ever show the handful of agents someone had labelled by hand, which is
      // why the names in them were old.
      metadata: {
        shell: true,
        ...(project ? { project } : {}),
        ...(cwd ? { cwd } : {}),
        ...(mintedModelAlias ? { model: mintedModelAlias } : {}),
        // P1 ownership: the daemon this spawn was sent to, written where the
        // choice is made. Daemon verdicts for this row must arrive from this
        // key. Additive — no other mint consumer reads it.
        spawn_daemon_key: `${machineId}:${route.env_name}`,
        // Preserve the requester as launch provenance.
        minted_by: caller.id,
      },
    })
    // Both slots, written where the row is made, because this is the mint.
    //
    // A spawn allocates the fleet id and writes the agent row right here, sends
    // the daemon a request carrying no subscriptions, and the agent arrives later
    // at `login`, which writes none either. So an agent minted this way — by
    // another agent, or from the app — came up addressable with nothing listening
    // on its behalf, including itself. Delivery has no floor, so that is silence
    // rather than a degraded inbox: nothing wakes it, and the sender gets no
    // receipt saying so, which from outside is indistinguishable from an agent
    // that heard you and ignored you.
    //
    // The other mint, the daemon's shell reservation, has always done this. That
    // is why agents spawned from the CLI worked all day while every agent spawned
    // by an agent was deaf, and why the repair kept being a keyed one-shot
    // backfill — three in one day, each fixing the rows that existed and leaving
    // the next mint broken.
    //
    // Two slots, because there are two ways of being talked to: someone addressed
    // me, or someone addressed a set I am in. Not three — splitting name from id
    // is meaningless as a preference and lets two slots that both mean "you"
    // drift apart, since names move and ids do not.
    //
    // Written at creation, so it happens once and never re-asserts itself over a
    // later choice. Turning a slot down to `hold` survives every wake and
    // re-login.
    // The slots and their levels are declared in server.yaml under
    // `subscriptions:`, not written into this file. Which queries an agent starts
    // with, and how loud each one starts, is configuration.
    //
    // server.yaml rather than daemon.yaml because the server is not allowed to
    // read daemon.yaml, and minting happens here. The daemon's own set still
    // travels with a shell reservation, which is the other mint; this is the one
    // the app and `delegate(mint:)` use.
    //
    // The constants are the floor for a config that declares nothing. An agent
    // with no slots hears nothing at all, which is the failure this exists to
    // prevent, so silence is not an available outcome of an empty key.
    const slots = loadServerConfig().subscriptions
    for (const slot of (slots?.length ? slots : MINT_SLOTS)) {
      await fleetStore.ensureSubscription?.({
        owner: pendingAgentId,
        query: slot.query,
        notificationPolicy: slot.policy || DEFAULT_SUBSCRIPTION_POLICY,
        mandatory: true,
      })
    }
  }
  // mint+delegate is ONE operation, and the delegation happens here rather than
  // in a second call from the client.
  //
  // It used to be two: the MCP client sent `spawn` with await_ready, then sent
  // `delegate` once it had the agent id back. await_ready resolves only from the
  // agent's real login (~20s for a Claude seat), the client's durable send gives
  // up at 15s and answers "queued", and the mint path treated queued as "stop" --
  // so leg 2 was never sent. Not sometimes: 15 < 20 with no concurrency, so the
  // delegation was dropped on every mint from df3bbb9b1 (2026-08-08) onward.
  //
  // Composing it server-side removes the failure rather than moving it: there is
  // no second leg to abandon, one operation_id covers both halves, and the ack no
  // longer has to arrive before a deadline for the task to exist. The task is
  // attached to the shell row that was just reserved above, so it is in the store
  // before the daemon is even asked to launch -- and it is retracted below if the
  // launch fails, which is the guard the old two-call form got from waiting.
  let attachedDelegate = null
  let deliverAttachedDelegate = null
  // A delegation can only ride on a mint, because only a mint reserves the shell
  // row it attaches to. A wake or respawn carries no such row, so there is
  // nowhere to put the task -- and dropping it quietly is the same defect in a
  // different place: the caller is told the spawn succeeded and the task is
  // nowhere. No current caller does this; it fails so that none can start.
  if (msg.delegate && !pendingAgentId) {
    throw new Error('a delegation may only ride on a fresh mint; this spawn is a wake or respawn and has no reserved row to attach it to')
  }
  if (msg.delegate) {
    const outcome = await performDelegate({
      ...msg.delegate,
      agent: pendingAgentId,
      allow_pending_agent: true,
    })
    if (outcome.error) {
      await failServerMintShell(pendingAgentId, 'delegate-refused')
      throw new Error(`mint delegation refused: ${outcome.error}`)
    }
    attachedDelegate = outcome.reply
    // The wake is held until the agent has actually joined. A shell row has no
    // session to wake, and a wake that lands on nothing is not delivery -- the
    // agent's own login/inbox() is what surfaces the task until then.
    deliverAttachedDelegate = outcome.finish || null
  }
  const spawnRequest = {
    agent_id: targetAgentId,
    friendly_name: reservedFriendlyName || undefined,
    pretty_name: pendingAgentId ? (requestedPrettyName ?? undefined) : undefined,
    name: resolved.name || undefined,
    model: model || undefined,
    modelOptions,
    project: project || undefined,
    cwd: cwd || undefined,
    enroll: !!enroll || undefined,
    effort: effort || undefined,
    mode: mode || undefined,
    permissionRequest: permissionRequest || undefined,
    acknowledgeNoSecurity: !!iLikeToLiveDangerously,
    // An exhausted seat refuses the mint (the daemon's rpcMint) unless forced.
    ...(force ? { force: true } : {}),
    // The Claude account the person chose; the daemon refuses an undeclared one.
    ...(claudeCenter ? { claudeCenter } : {}),
    requester: {
      id: caller.id,
      name: caller.friendly_name || caller.name || undefined,
      human: !!caller.human,
      permissionGrant: caller.metadata?.permissionGrant || undefined,
      daemonId: caller.route_daemon_key || undefined,
    },
    // A person minting an agent mints it for themself; the daemon bills a new
    // Claude agent to that person's account when one is configured. An agent's
    // mint carries no person, and the daemon passes on its own.
    for: caller.human ? caller.id : undefined,
    spawnRoute: route.source,
    daemon_env_name: route.env_name,
    respawn: refresh ? false : resolved.respawn,
    refresh: !!refresh,
  }
  const spawnOutcome = (async () => {
    try {
      let result
      try {
        const operation = pendingAgentId ? 'mint' : (resolved.respawn ? 'wake' : 'spawn')
        result = await sendDaemonDurable(machineId, operation, spawnRequest, launchRpcOptions())
        if (isIndeterminateSpawnOutcome(result)) {
          result = {
            ok: false,
            reason: 'indeterminate-after-restart',
            error: result.error || 'previous daemon RPC execution outcome is indeterminate after process restart; operation was not replayed',
          }
        }
        if (pendingAgentId && result?.ok === false) {
          if (!isIndeterminateSpawnOutcome(result)) {
            await failServerMintShell(pendingAgentId, result.code || result.reason || 'launch-failed', { cause: result.error || null })
          }
        }
        const resolvedAgentId = pendingAgentId || targetAgentId || result?.fleet_id || result?.agent_id || null
        if (resolvedAgentId && result?.ok !== false) {
          const currentRow = await fleetStore?.getAgent?.(resolvedAgentId)
          if (currentRow) {
            const launchPatch = launchMetadataDiffPatch(currentRow.metadata, result)
            const mintIdPatch = pendingAgentId && result?.mint_id && currentRow.metadata?.daemon_mint_id !== String(result.mint_id)
              ? { daemon_mint_id: String(result.mint_id) }
              : null
            if (launchPatch || mintIdPatch) {
              await fleetStore.updateAgentMeta?.(resolvedAgentId, { ...(launchPatch || {}), ...(mintIdPatch || {}) })
            }
          }
          // The daemon now holds the mint row that names the new agent's local id.
          scheduleCourseLockSync(`${machineId}:${route.env_name}`)
        }
      } catch (e) {
        // A transport error is not a launch failure. The daemon may still be
        // running rpcMint; nothing rejected this spawn, we just stopped hearing
        // about it. Treat it as still-in-flight and let the late-login path
        // settle it.
        //
        // This tested `/RPC timeout .*op=spawn/`, which could never match: the
        // op above is 'mint' whenever pendingAgentId is set, and 'spawn' only
        // when it is not -- so the two halves of the condition were mutually
        // exclusive and this branch never ran once. Every RPC timeout on the
        // spawn path therefore reported `spawn mailbox failed` while the agent
        // was still coming up, which is the false-failure run recorded in
        // AGENTS.md ("seven times in one evening for agents that were alive and
        // working"). Matching the op name by prose is what made it silently
        // dead; isTransientRpcError is the predicate this file already uses for
        // "no verdict came back".
        if (pendingAgentId && isTransientRpcError(e)) {
          result = { ok: false, reason: 'spawning' }
        } else if (isIndeterminateSpawnOutcome(e)) {
          result = {
            ok: false,
            reason: 'indeterminate-after-restart',
            error: e.message || 'previous daemon RPC execution outcome is indeterminate after process restart; operation was not replayed',
          }
        } else {
          if (pendingAgentId) await failServerMintShell(pendingAgentId, 'launch-failed', { cause: e.message || String(e) })
          const settled = mailboxLibrarian.fail(mailbox.id, e.message || 'launch-failed', {
            reason: e.code || 'launch-failed',
            error: e.message || String(e),
          })
          if (settled) deliverSpawnMailboxCompletion(settled, 'failed', { error: e.message || String(e), reason: e.code || 'launch-failed' })
          if (settled) deliverSpawnOutcomeFailure(settled, { error: e.message || String(e), reason: e.code || 'launch-failed' }, pendingAgentId)
          return
        }
      }
      if (pendingAgentId && mailboxTarget && result?.reason === 'spawning') {
        const shell = await fleetStore?.getAgent?.(pendingAgentId)
        if (shell?.metadata?.shell) {
          result = { ok: true, pending: true, agent: shell }
        }
      }
      if (isIndeterminateSpawnOutcome(result)) {
        if (pendingAgentId && readiness) {
          result = { ok: true, pending: true, reason: 'indeterminate-after-restart' }
        } else {
          settleSpawnMailboxIndeterminate(mailbox, {
            label: spawnName,
            agentId: targetAgentId,
            machineId,
            error: result.error || 'previous daemon RPC execution outcome is indeterminate after process restart; operation was not replayed',
          })
          return
        }
      }
      if (result?.ok === false && result.reason !== 'spawning') {
        if (pendingAgentId) await failServerMintShell(pendingAgentId, result.reason || 'launch-failed', { cause: result.error || null })
        const settled = mailboxLibrarian.fail(mailbox.id, result.error || result.reason || 'launch-failed', result)
        if (settled) deliverSpawnMailboxCompletion(settled, 'failed', { ...result, error: result.error || result.reason || 'launch-failed' })
        if (settled) deliverSpawnOutcomeFailure(settled, { ...result, error: result.error || result.reason || 'launch-failed' }, pendingAgentId)
        return
      }
      let ready = null
      if (readiness) {
        ready = await readiness
        if (!ready.ok) {
          const settled = mailboxLibrarian.fail(mailbox.id, ready.reason, ready)
          if (settled) deliverSpawnMailboxCompletion(settled, 'failed', { ...ready, error: ready.reason })
          return
        }
      }
      let agentRecord = ready?.agent || result?.agent || (result?.agent_id ? await fleetStore.findAgent(result.agent_id) : null) || (targetAgentId ? await fleetStore.findAgent(targetAgentId) : null)
      // Runtime route authority is the durable agent-daemon route path. Do not
      // patch legacy route columns from the spawn result; doing so lets generic
      // spawn completion bypass the daemon-route binding.
      const registeredPolicy = agentRecord?.metadata?.permissionGrant
      const permissionGrant = result?.permissionGrant || registeredPolicy
      const assignedName = agentRecord?.friendly_name || result?.assigned_name || result?.name || spawnName
      const requestedName = result?.requested_name || spawnName
      const completion = {
        ...result,
        agentId: agentRecord?.id || result?.agent_id || targetAgentId || null,
        label: assignedName,
        assigned_name: assignedName,
        requested_name: requestedName,
        name_changed: result?.name_changed ?? (assignedName !== requestedName),
        permissionGrant,
        // The daemon answers `mint` in snake_case and `spawn` in camelCase, and
        // `mint` is the op the delegate path takes. Reading one spelling would
        // have left the clamp silent on exactly the path that produced this bug.
        permissionClamp: result?.permissionClamp || result?.permission_clamp || null,
        spawnerPermission: result?.spawnerPermission,
        projectPermission: result?.projectPermission,
        modelPermission: result?.modelPermission,
        ...(attachedDelegate ? {
          task_id: attachedDelegate.task_id,
          delegate_event_id: attachedDelegate.delegate_event_id,
        } : {}),
      }
      const settled = mailboxLibrarian.complete(mailbox.id, completion)
      if (settled) deliverSpawnMailboxCompletion(settled, 'completed', completion)
      if (settled) deliverSpawnPermissionClamp(settled, completion)
      // Now that the agent exists there is a session to wake, so the task
      // attached at reservation time gets its notification.
      if (deliverAttachedDelegate) {
        await deliverAttachedDelegate().catch(e => console.error(`[spawn] mint delegate wake failed: ${e?.message || e}`))
      }
      broadcastState()
    } catch (e) {
      if (pendingAgentId) await failServerMintShell(pendingAgentId, 'launch-failed', { cause: e.message || String(e) })
      const settled = mailboxLibrarian.fail(mailbox.id, e.message || 'launch-failed', {
        reason: e.code || 'launch-failed',
        error: e.message || String(e),
      })
      if (settled) deliverSpawnMailboxCompletion(settled, 'failed', { error: e.message || String(e), reason: e.code || 'launch-failed' })
      if (settled) deliverSpawnOutcomeFailure(settled, { error: e.message || String(e), reason: e.code || 'launch-failed' }, pendingAgentId)
    }
  })()
  if (msg.await_ready) {
    // A wake answers with the daemon's result if it has one inside the window
    // a caller can wait (its client gives up a tools/call at 30s). Otherwise the
    // reply says the outcome is unconfirmed, under its operation id, and the
    // caller is told the outcome when the wake settles: a failure by
    // deliverWakeLaunchFailure as before, a success by deliverWakeCompletion
    // (in memory: a restart before the wake settles loses it).
    if (resolved.respawn) {
      const finished = await Promise.race([
        spawnOutcome.then(() => true),
        new Promise(resolve => setTimeout(resolve, LIFECYCLE_WAKE_REPLY_WAIT_MS).unref?.()).then(() => false),
      ])
      if (!finished) {
        const operationId = msg.operation_id || mailbox.id
        void spawnOutcome.then(() => deliverWakeCompletion(mailboxLibrarian.get(mailbox.id), { operationId, chat: (...args) => fleetStore.chat(...args) }))
        return {
          ok: true,
          async: true,
          status: 'pending',
          mailbox_id: mailbox.id,
          operation_id: operationId,
          agent_id: targetAgentId,
          name: spawnName,
          outcome_by_message: true,
        }
      }
    } else {
      await spawnOutcome
    }
    const settled = mailboxLibrarian.get(mailbox.id)
    if (settled?.status === 'completed') {
      return { ok: true, mailbox_id: mailbox.id, ...(settled.result || {}) }
    }
    return {
      ok: false,
      mailbox_id: mailbox.id,
      reason: settled?.result?.reason || settled?.status || 'spawn-failed',
      error: settled?.error || settled?.result?.error || settled?.result?.reason || 'spawn failed before the agent joined',
    }
  }
  void spawnOutcome
  return {
    ok: true,
    async: true,
    status: 'pending',
    mailbox_id: mailbox.id,
    agent_id: targetAgentId,
    name: spawnName,
    // The reserved name, which is what the agent will actually answer to: a
    // collision rotates it, and the caller was previously told the name it asked
    // for. This is known before the daemon is contacted, so the async ack can
    // carry it.
    assigned_name: reservedFriendlyName || spawnName,
    machine_id: machineId,
    env_name: route.env_name,
    ...(attachedDelegate ? {
      task_id: attachedDelegate.task_id,
      delegate_event_id: attachedDelegate.delegate_event_id,
    } : {}),
  }
}

// Wire fleet store events → WS broadcast
if (fleetStore) {
  fleetStore.onEvent?.((event) => {
    broadcastEvent('fleet-event', event)
    rebroadcastOnUsageLimitChange(event)
  })
}

// An agent row's `usage_limit` is derived from its newest events, so the event
// that sets it, and the first real activity after it, change the row. Only
// those two are rebroadcast; every other event leaves the field as it was.
function rebroadcastOnUsageLimitChange(event) {
  const from = event?.from_id
  if (!from) return
  if (isUsageLimitRefusal(event.type, event.metadata, event.text)
    || (isActualFleetActivity(event.type, event.metadata, event.text) && _lastAgentJson.get(from)?.includes('"usage_limit":{'))) {
    broadcastState(from)
  }
}

// Backfill session_entries from JSONL files as delayed background work.
function scheduleSessionEntryBackfill() {
  if (!fleetStore || SESSION_BACKFILL_STARTUP_DELAY_MS < 0) return
  const CLAUDE_PROJECTS = join(os.homedir(), '.claude', 'projects')
  setTimeout(() => {
    fleetStore.backfillSessionEntries(CLAUDE_PROJECTS).then(({ indexed, skipped }) => {
      if (indexed > 0) console.log(`[fleet-store] search backfill: indexed ${indexed} sessions (${skipped} already indexed)`)
    }).catch(e => console.error('[fleet-store] search backfill failed:', e.message))
  }, SESSION_BACKFILL_STARTUP_DELAY_MS).unref?.()
}
scheduleSessionEntryBackfill()

// Ensure server owner exists as a human agent in the DB on startup
if (fleetStore) {
  await fleetStore.upsertAgent(serverOwnerUpsertRow({
    id: SERVER_OWNER_ID,
    name: SERVER_OWNER_NAME,
    existing: await fleetStore.getAgent(SERVER_OWNER_ID),
  }))
  runtimeStatusStore.markHumanPresence(
    SERVER_OWNER_ID,
    RUNTIME_STATUS.AWAY,
    'server-startup-no-browser-connections',
  )
  await fleetStore.recordRuntimeState(
    SERVER_OWNER_ID,
    { kind: RUNTIME_KIND.HUMAN, status: RUNTIME_STATUS.AWAY },
  )
  // The server owner is created here rather than by a mint or a registration,
  // so this is its mint and its subscription belongs here too. Caught on the
  // preview: Skip's own row came back with an empty subscription list, which
  // once delivery is subscriptions and nothing else means he receives no chat
  // at all. He is the one recipient for whom silence is least survivable, and
  // he arrives by the one creation path that neither the daemon nor the browser
  // owns. Insert-if-absent like every other, so he can still unsubscribe.
  await fleetStore.ensureSubscription?.({
    owner: SERVER_OWNER_ID,
    query: DEFAULT_SUBSCRIPTION_QUERY,
    notificationPolicy: DEFAULT_SUBSCRIPTION_POLICY,
  })
  const configuredSpawnMachine = process.env.TLDA_SPAWN_MACHINE_ID || readDaemonConfig().spawnMachineId
  if (configuredSpawnMachine && !await fleetStore.getFleetPref(SERVER_OWNER_ID, SPAWN_MACHINE_PREF_KEY)) {
    await fleetStore.setFleetPref(SERVER_OWNER_ID, SPAWN_MACHINE_PREF_KEY, configuredSpawnMachine)
    console.log(`[spawn-route] configured ${SERVER_OWNER_ID} ${SPAWN_MACHINE_PREF_KEY}=${configuredSpawnMachine}`)
  }
}

// Full chat delivery pipeline used by tlda-feedback (push-channel
// notifications for doc annotations). The store write owns unread creation and
// live broadcast; hand-built echoes drift from the inserted row.
// The subscriptions table is the record of who monitors which doc; tlda-feedback
// reads it rather than keeping a second copy, and arms the room listeners for
// every persisted row at startup.
async function configureTldaFeedback() {
  tldaFeedback.configure({
    listDocSubscriptions: async () => (await fleetStore?.getSubscriptionsByAdapter?.('document_monitor') || [])
      .map(row => {
        const match = String(row.query || '').match(/^doc:([^\s]+)$/i)
        return match ? { owner: row.owner, doc: match[1] } : null
      })
      .filter(Boolean),
    deliverChat: deliverTldaFeedbackChat,
    findAgent: id => fleetStore.findAgent(id),
  })
  await tldaFeedback.armPersisted()
}

function deliverTldaFeedbackChat({ from, to, text, metadata }) {
  if (!fleetStore) return
  Promise.resolve(fleetStore.share?.({ type: 'chat', from, to, text, metadata }))
    .catch(e => console.error(`[fleet-feedback] delivery failed: ${e.message}`))
}

// Cache-failure notifications: a build that died on a stale compiler cache
// notifies who triggered it (routed via the edit attribution the daemon
// stamps at push) plus the agents monitoring the doc, with the clear-cache
// ways attached. Delivery is the same fleet chat any message uses.
function configureCacheFailureNotifications() {
  setCacheFailureNotifier(async ({ project, sourceRevision, triggeredBy, excerpt }) => {
    if (!fleetStore) return
    const recipients = new Set()
    if (triggeredBy) recipients.add(triggeredBy)
    try {
      const subs = await fleetStore?.getSubscriptionsByAdapter?.('document_monitor') || []
      for (const row of subs) {
        const match = String(row.query || '').match(/^doc:([^\s]+)$/i)
        if (match && match[1] === project && row.owner) recipients.add(row.owner)
      }
    } catch (e) {
      // Notify whoever resolves; a lookup failure must not break the build path.
      console.error(`[fleet-cache-failure] subscriber lookup failed: ${e.message}`)
    }
    if (recipients.size === 0) return
    const text = [
      `**Cache failure: ${project}** — the build died reading a stale compiler cache.`,
      '',
      excerpt ? `> ${excerpt}` : null,
      '',
      `Clear it and rebuild: \`tlda project clear-cache ${project}\`, or the Clear cache button on the project's build-failed notice.`,
    ].filter(line => line !== null).join('\n')
    for (const to of recipients) {
      try {
        await fleetStore.chat('fleet:tlda', to, text, { type: 'cache_failure', project, sourceRevision })
      } catch (e) {
        // One recipient's failure must not skip the rest.
        console.error(`[fleet-cache-failure] delivery to ${to} failed: ${e.message}`)
      }
    }
  })
}

await configureTldaFeedback()
configureCacheFailureNotifications()

async function reportFleetIncident({ severity = 'warning', component, operation, actors, impact, evidence, error }) {
  const text = [
    `**Fleet incident: ${component || 'unknown'}/${operation || 'unknown'}**`,
    '',
    `Severity: \`${severity}\``,
    `Impact: ${impact || 'unknown'}`,
    '',
    '```json',
    JSON.stringify(compactObject({ actors, evidence, error }), null, 2).slice(0, 3000),
    '```',
  ].join('\n')
  await tellAppLane(text, { type: 'fleet_incident', severity, component, operation, actors, impact, evidence, error })
}

async function reconcileActivityHealthIncident(agent, health, helloTrace = null) {
  if (!fleetStore || !agent || !health) return agent
  const freshTimer = startHelloOperationTiming(helloTrace, 'fleetStore.getAgent', {
    phase: 'transport-health',
    step: 'incident-reconciliation-read',
    agent_id: agent.id,
  })
  let fresh
  try {
    fresh = await fleetStore.getAgent?.(agent.id) || agent
  } finally {
    freshTimer?.()
  }
  const metadata = fresh.metadata || {}
  const incidents = { ...(metadata.activityHealthIncidents || {}) }
  const now = new Date()
  const decision = activityHealthIncidentDecision(incidents, agent, health)

  if (isActivityHealthOk(health)) {
    let updatedAgent = fresh
    for (const key of decision.clearKeys) {
      const incident = incidents[key]
      incidents[key] = { ...incident, clearedAt: health.ts || now.toISOString(), clearBoundary: health.boundary || null }
      const clearTimer = startHelloOperationTiming(helloTrace, 'fleetStore.updateAgentActivityHealthIncidents', {
        phase: 'transport-health',
        step: 'clear-incident',
        agent_id: agent.id,
        incident_key: key,
      })
      try {
        updatedAgent = await fleetStore.updateAgentActivityHealthIncidents?.(agent.id, incidents) || updatedAgent
      } finally {
        clearTimer?.()
      }
    }
    return updatedAgent
  } else {
    const key = activityHealthKey(agent.id, health.boundary)
    if (decision.raise) {
      // No human chat: transition reports are telemetry, not pages. The
      // metadata record below is the incident state operators read.
      incidents[key] = {
        key,
        eventId: null,
        boundary: health.boundary || null,
        state: health.state || null,
        raisedAt: health.ts || now.toISOString(),
        clearedAt: null,
        pending: false,
      }
      const raiseTimer = startHelloOperationTiming(helloTrace, 'fleetStore.updateAgentActivityHealthIncidents', {
        phase: 'transport-health',
        step: 'raise-incident',
        agent_id: agent.id,
        incident_key: key,
      })
      let updatedAgent
      try {
        updatedAgent = await fleetStore.updateAgentActivityHealthIncidents?.(agent.id, incidents) || fresh
      } finally {
        raiseTimer?.()
      }
      return updatedAgent
    }
  }

  return fresh
}

async function updateAgentActivityHealth(agentId, patch, helloTrace = null) {
  if (!fleetStore || !agentId) return null
  const writeTimer = startHelloOperationTiming(helloTrace, 'fleetStore.updateAgentActivityHealth', {
    phase: 'transport-health',
    step: 'health-write',
    agent_id: agentId,
  })
  let writeResult
  try {
    writeResult = await fleetStore.updateAgentActivityHealth(agentId, patch, Boolean(writeTimer))
  } finally {
    writeTimer?.(writeResult?.health_write_timing ? { health_write_timing: writeResult.health_write_timing } : {})
  }
  if (!writeResult?.agent) return null
  const withIncidentState = await reconcileActivityHealthIncident(writeResult.agent, writeResult.health, helloTrace)
  broadcastState(withIncidentState?.id || agentId)
  return withIncidentState
}

async function reportSyncSignalFailure(failure) {
  syncSignalLog.warn(failure, 'sync signal delivery failed')
  try {
    await reportFleetIncident({
      severity: 'warning',
      component: 'sync-signals',
      operation: failure.operation,
      actors: {
        docName: failure.docName,
        sessionId: failure.sessionId || null,
      },
      impact: `Transient sync signal ${failure.key || 'unknown'} failed during ${failure.operation || 'unknown operation'}.`,
      evidence: {
        key: failure.key || null,
        docName: failure.docName || null,
        sessionId: failure.sessionId || null,
        timestamp: failure.timestamp || null,
      },
      error: failure.error || null,
    })
  } catch (err) {
    syncSignalLog.error({
      failure,
      reportingError: err?.stack || err?.message || String(err),
    }, 'sync signal incident reporting failed')
  }
}

async function reportDaemonEventFailure(msg, operation, error) {
  const incident = daemonEventFailureIncident(msg, operation, error)
  daemonEventLog.warn({ incident }, 'daemon event delivery failed')
  try {
    await reportFleetIncident(incident)
  } catch (err) {
    daemonEventLog.error({
      incident,
      reportingError: err?.stack || err?.message || String(err),
    }, 'daemon event incident reporting failed')
  }
}

// Unattributed build cards reach the app lane once per project per window.
const noteUnattributedBuildCard = createUnattributedNotice()
const noteCompletionFailure = createUnattributedNotice()
const noteFigureProse = createFigureProseMemory()

// Tell browsers to refresh their project list when project state changes.
onGlobalEvent(async (event) => {
  if (event?.type === 'source-edit') {
    await pushFilteredEvent(event)
  }
  // The historical document index follows every recorded version. This
  // thread only queues it, in the project's order; the git reads, the
  // paragraph splitting and the write to doc-history.db run on the fleet
  // search child, separate from query deadlines. A failure costs search that
  // version, never the build.
  if (event?.type === 'version-committed' && event.name && event.hash) {
    const { shadowRepoDir } = await import('./lib/shadow-repo.mjs')
    const { feedVersionCommitted } = await import('./lib/doc-history-index.mjs')
    const job = { project: event.name, hash: event.hash, repoDir: shadowRepoDir(event.name) }
    feedVersionCommitted(job, version => fleetSearchStore.indexDocVersion(version)).catch(error => {
      console.error(`[doc-history] ${event.name}@${String(event.hash).slice(0, 7)} was not indexed for historical search: ${error?.message || error}`)
    })
  }
  if (event?.type === 'project-changed') {
    broadcastEvent('projects-updated', { name: event.name })
    scheduleCourseLockSync()
    const payload = JSON.stringify({ type: 'project-metadata-changed', project: event.name })
    for (const ws of daemonConnections.values()) {
      try { if (ws.readyState === 1) ws.send(payload) } catch { /* reconnect reloads current metadata */ }
    }
  }
  if (event?.type === 'build-card' && fleetStore && event.name) {
    if (event.completion) {
      try {
        await publishBuildCompletion(event.completion, {
          store: fleetStore, push: pushFilteredEvent,
          noteUnattributed: noteUnattributedBuildCard, tellAppLane,
        })
      } catch (error) {
        event.completionFailure = { name: event.name, hash: event.completion.hash,
          sourceRevision: event.completion.sourceRevision, reason: error.message, observedAt: new Date().toISOString() }
      }
    }
    if (event.completionFailure && noteCompletionFailure(event.name)) {
      const failure = event.completionFailure
      await tellAppLane(`Grammar completion publication failed for ${failure.name}, source ${failure.sourceRevision}, build ${failure.hash}: ${failure.reason}. Observed at ${failure.observedAt}. The committed build was recorded; this revision's automatic Grammar check is not established.`,
        { type: 'build_completion_failed', ...failure })
    }
    const { name: docName, hash, lintFindings = [], mirrorFailed, buildFailed, buildCancelled, katexError, errors = [], warnings = [], editedBy: rawEditedBy, syncRefused } = event
    let cardWarnings = warnings
    if (!buildFailed && !buildCancelled) {
      try {
        const courseWarnings = await courseLocationWarnings({
          project: docName, primaryBook: configuredPrimaryBook(),
          outputRoot: join(PROJECTS_DIR, docName, 'output'),
          checkLocation: async (project, courseProject) => {
            const courseBindings = sourceBindingsForProject(courseProject)
            const comparable = sourceBindingsForProject(project).filter(binding =>
              daemonConnections.has(binding.daemonKey)
              && courseBindings.some(course => course.daemonKey === binding.daemonKey))
            if (comparable.length !== 1) return null
            return sendDaemonEphemeral(comparable[0].daemonKey, 'project-course-location',
              { project, courseProject }, { timeoutMs: 5000 })
          },
        })
        cardWarnings = [...warnings, ...courseWarnings]
      } catch (error) {
        // Optional diagnostic failure, including an older daemon, must not
        // suppress the existing terminal build card or change its result.
        console.warn(`[build:${docName}@${hash}] course location warning unavailable: ${error.message}`)
      }
    }
    const text = buildCancelled
      ? `Build cancelled — ${docName}`
      : buildFailed
      ? `❌ Build failed — ${docName}: ${buildFailed}`
      : mirrorFailed
      ? `⚠️ Mirror failed — ${docName} (${hash}): ${mirrorFailed}`
      : katexError
      ? `⚠️ Math failed to render — ${docName}: ${katexError}`
      : `Build ${hash} — ${docName}`
    // A browser names its editor by the person's id, or by a device id when
    // nobody is signed in; either way no agent caused the save.
    const saver = rawEditedBy ? await fleetStore.findAgent(rawEditedBy) : null
    const editedBy = saver?.id || rawEditedBy
    const editorIsHuman = !!editedBy && (!saver || !!saver.human)
    // An agent that changed a figure and the prose beside it is asked what the
    // prose change does, on its own card only (figure-prose-lint.mjs).
    let figureFindings = []
    if (editedBy && !editorIsHuman && hash && !buildFailed && !buildCancelled) {
      try {
        const { shadowRepoDir } = await import('./lib/shadow-repo.mjs')
        const changes = await figureProseChangesInShadow({ shadowDir: shadowRepoDir(docName), hash })
        figureFindings = noteFigureProse({ project: docName, agent: editedBy, changes })
      } catch (figureErr) {
        // Fail soft by design: the finding is optional enrichment of the card,
        // so a lookup failure costs the finding and the card is still sent.
        console.error(`[build:${docName}@${hash}] figure-and-prose lint failed: ${figureErr?.message || figureErr}`)
      }
    }
    const cardText = figureFindings.length ? `${text}\n\n${figureFindings.map(finding => finding.text).join('\n\n')}` : text
    const metadata = buildCardMetadata(event, { cardWarnings, figureFindings })

    // Address the card to the agent whose edit triggered this build (resolved by
    // the daemon at proposal time) plus any monitor subscribers. With no saver,
    // the agents working on the project get it, and the app lane hears only
    // that the saver could not be identified. Never an owner address: see
    // build-card-recipients.mjs.
    // A paper is a project whose source is LaTeX; its unattributed cards go
    // to subscribers only (build-card-recipients.mjs).
    const cardProject = await readProject(docName).catch(() => null)
    const paper = !!cardProject && sourceFormat(cardProject) === 'tex'
    const subs = buildCardRecipients({
      subscribers: await Promise.all((await tldaFeedback.deliverySubscribers(docName)).map(id => fleetStore.findAgent(id))),
      diagnostic: !!(buildFailed || mirrorFailed || katexError || errors.length || cardWarnings.length || lintFindings.length || figureFindings.length),
      editedBy,
      editorIsHuman,
      paper,
    })
    // Existing recipients do not wait on a remote directory lookup or its
    // diagnostic. The fallback adds only recipients not already sent this card.
    for (const agentId of subs) {
      await fleetStore.chat('fleet:tlda', agentId, cardText, metadata)
    }
    const lookup = !fallsBackToProjectAgents({ editedBy, editorIsHuman, paper })
      ? { agentIds: [], incomplete: [] }
      : await workingAgentLookup(fleetStore, docName, sendDaemonEphemeral, { daemonless })
    const workingAgents = lookup.agentIds
    for (const agentId of workingAgents) {
      if (!subs.includes(agentId)) await fleetStore.chat('fleet:tlda', agentId, cardText, metadata)
    }
    // A refused sync is not a save: wildfire-plos's checkout standing on the
    // wrong branch reported "a save ... with no saver" every half hour.
    const unattributed = !editedBy && !syncRefused && !buildCancelled
    if ((unattributed || lookup.incomplete.length) && noteUnattributedBuildCard(docName)) {
      if (unattributed) {
        const destination = lookup.incomplete.length
          ? `${workingAgents.length} confirmed working agent(s); the lookup was incomplete, so other project workers could not be determined`
          : workingAgents.length ? `the ${workingAgents.length} awake agent(s) working on it` : 'no working agent, since none awake is working on it'
        const reached = paper
          ? `the card went to its ${subs.length} subscriber(s) only, since ${docName} is a paper and has no working-agent fallback`
          : `its working-agent fallback reached ${destination}`
        const notice = `A save of ${docName} built (${hash || 'no build'}) with no saver identified; ${reached}. Further unattributed saves of ${docName} in the next six hours are not reported.`
        await tellAppLaneSafely(tellAppLane, notice, { type: 'build_unattributed', name: docName, hash: hash || null })
      }
      await reportWorkingAgentLookup(tellAppLane, docName, lookup)
    }
  }
  if (event?.type === 'scratch-build-failed' && fleetStore && event.agentId) {
    const { doc, agentId, label, errors = [] } = event
    const errorList = errors.map(e => `  • ${e}`).join('\n')
    const text = `**Scratch build failed** — \`${label}\` in ${doc}\n\n${errorList}`
    await fleetStore.chat('fleet:tlda', agentId, text, { type: 'scratch_build_failed', doc, label })
  }
  if (event?.type === 'sync-error') {
    const { docName, shapeId, shapeType, error } = event
    const text = `**Sync validation error** in \`${docName}\`\n\`${shapeType}\` shape \`${shapeId}\`: ${error}`
    if (process.env.TLDA_DEBUG) {
      console.error(`[TLDA_DEBUG] FATAL sync error — crashing:\n  ${text}`)
      process.exit(1)
    }
    deliverTldaFeedbackChat({ from: 'fleet:tlda', to: SERVER_OWNER_ID, text, metadata: { type: 'sync_error', docName, shapeId, shapeType } })
  }
})

// ---------- RPC routing ----------
//
// `resolveRpc(op, agent)` decides where a fleet operation runs. The
// design is "all local ops go through the daemon for the owning
// machine". If no daemon is connected for that machine, the caller
// must return 503 — there is no inline fallback (per Phase 3 of the
// spec; surfacing the gap is the whole point).
//
// `op`    — operation name (e.g. 'send-key', 'capture-pane', 'spawn').
// `agent` — agent record from the fleet store, or null for machine-
//           targeted ops like spawn (not yet supported).
//
// Returns:
//   { via: 'daemon', machine_id, daemon: <ws> }   on success
//   { via: 'none', error: '...', code: 503 }      if no daemon
function resolveRpc(op, agent) {
  const daemonKey = agent?.route_daemon_key
  if (!daemonKey) {
    return { via: 'none', code: 503, error: `agent has no daemon address (op=${op})` }
  }
  const dws = daemonConnections.get(daemonKey)
  if (!dws || dws.readyState !== 1) {
    return { via: 'none', code: 503, error: `no fleet-daemon connected for ${daemonKey} (op=${op})` }
  }
  // `machine_id` carries the whole daemon key, not a machine id, and every
  // caller passes it straight to sendDaemonDurable/sendDaemonEphemeral as one.
  // It was already the joined key before this change; the name is recorded in
  // docs/naming-errata.md rather than renamed across twelve call sites here.
  // The sibling `daemon_address` and `env_name` are deleted: nothing read them.
  return { via: 'daemon', machine_id: daemonKey, daemon: dws }
}

function agentDaemonAddress(agent) {
  return agent?.route_daemon_key || null
}

async function usageLimitMoveFor(agent, choices) {
  if (!agent?.usage_limit) return null
  const evidence = limitEvidenceAgents(await fleetStore.getAliveAgents(), agent.id)
  const limited = await limitedAccounts(evidence, async other => {
    const { seat } = await agentRouteOrError(other)
    if (!seat || daemonConnections.get(seat.daemon_key)?.readyState !== 1) return null
    return sendDaemonDurable(seat.daemon_key, 'agent-accounts', { fleet_id: other.id })
  })
  return usageLimitMoveTarget({ agent, choices, limited })
}

// Liveness is checked here, explicitly, rather than inferred from the absence of
// a route. It used to be implicit: markDead deleted the route, so a dead agent
// fell out through the `!seat` branch. That coupling is what made agent death
// destroy routing information the server could not rebuild, so the route now
// survives death (see fleetStore.markDead) and the liveness test is stated.
async function agentRouteOrError(agent) {
  if (!agent?.id) return { error: 'agent has no daemon route', noDaemon: true }
  if (agent.dead) return { error: 'agent is dead' }
  const route = await fleetStore?.getAgentDaemonRoute?.(agent.id)
  if (!route) return { error: 'agent has no daemon route', noDaemon: true }
  if (daemonless(route.daemon_key)) return { error: `${route.daemon_key} runs no daemon, so nothing there holds this agent's process`, noDaemon: true, daemonless: route.daemon_key }
  return { seat: route }
}

function terminalRpcPayload(agent, seat, extra = {}) {
  return {
    agent_id: agent?.id,
    ...extra,
  }
}

const PROTECTED_AGENT_EDIT_FIELDS = new Set([
  'agent_id',
  'kind',
  'model',
  'cwd',
  'machine_id',
  'env_name',
  'daemon_key',
])

function protectedAgentEditFields(agentData = {}) {
  return Object.keys(agentData).filter(key => PROTECTED_AGENT_EDIT_FIELDS.has(key))
}

async function patchEventMetadata(eventId, updater, { broadcast = true } = {}) {
  const event = await fleetStore.getEventById?.(eventId)
  if (!event) return null
  const current = event.metadata || {}
  const next = updater(current)
  // Replace, not patch: the updater was handed the current metadata and
  // returns what it wants stored, so a key it dropped must stay dropped.
  await fleetStore.replaceEventMetadata(eventId, next)
  if (broadcast) broadcastEvent('event-update', { id: eventId, metadata_patch: next })
  return next
}

async function patchRecipientAttachmentState(eventId, recipientId, attachmentId, record, options) {
  const result = await fleetStore.updateRecipientAttachment(eventId, recipientId, attachmentId, record, options)
  if (result?.metadata) broadcastEvent('event-update', { id: eventId, metadata_patch: result.metadata })
  return result
}

// The event id is only known after insert, so provenance is backfilled here.
// The local path is not: only the recipient's daemon knows the recipient's
// home directory, so it is recorded once, by that daemon, on materialization.
function finalizeRecipientRefProvenance(metadata = {}, { recipientId, eventId, attachments }) {
  let next = metadata
  for (const attachment of attachments || []) {
    const ref = next?.recipient_refs?.[recipientId]?.attachments?.[String(attachment.id)]
    if (ref?.state !== 'pending') continue
    next = setRecipientAttachmentState(next, recipientId, attachment.id, {
      ...ref,
      provenance: {
        ...(ref.provenance || {}),
        eventId,
      },
    })
  }
  return next
}

function placeholderSeenByRecipient(metadata = {}, recipientId, attachmentId) {
  const recipient = metadata?.recipient_refs?.[recipientId]
  const seen = new Set((recipient?.placeholder_seen_attachment_ids || []).map(String))
  return seen.has(String(attachmentId))
}

async function insertMaterializationAmend({ eventId, metadata }) {
  const original = await fleetStore.getEventById?.(eventId)
  if (!original || original.type !== 'chat') return null
  const ts = new Date().toISOString()
  const meta = { ...(metadata || {}), amends: original.id }
  // This repeats the chat's rendered body after attachment delivery. It does
  // not own the authored request identity copied from the original metadata.
  delete meta.client_request_key
  delete meta.client_request_hash
  const inserted = await measureHotOp('materialization amend event insert', `event=${eventId} to=${original.to}`, () => fleetStore.insertEventRecord({
    type: 'amend',
    timestamp: ts,
    from: original.from,
    to: original.recipients,
    text: original.text,
    metadata: meta,
    unread: false,
  }, { notify: false }))
  const amendId = Number(inserted.id)
  broadcastEvent('fleet-event', {
    id: amendId,
    type: 'amend',
    timestamp: ts,
    from_id: original.from,
    recipients: original.recipients,
    text: original.text,
    metadata: meta,
  })
  return amendId
}

async function replaceMaterializedPlaceholder({ eventId, recipientId, attachment, metadata, supersededNow }) {
  if (!supersededNow) return
  const finalMetadata = metadata
  await insertMaterializationAmend({ eventId, metadata: finalMetadata || metadata })
  if (!placeholderSeenByRecipient(metadata, recipientId, attachment.id)) return
  const ref = finalMetadata?.recipient_refs?.[recipientId]?.attachments?.[String(attachment.id)]
  const label = ref ? pendingAttachmentPlaceholder(ref, attachment).replace(/\*$/, '') : (attachment.name || `attachment ${attachment.id}`)
  deliverTldaFeedbackChat({
    from: 'tlda-materializer',
    to: recipientId,
    text: `Reference materialized for message ${eventId}: ${label}`,
    metadata: {
      source: 'materialization',
      source_event_id: eventId,
      attachment_id: String(attachment.id),
      state: 'available',
    },
  })
}

// A recipient with no daemon route cannot materialize anything, now or ever:
// the file has to land on a machine, and there is no machine. That is a fact
// about the recipient, not about this message, so it will fail identically for
// every attachment anyone ever sends it.
//
// Raising it as `important` per message is what emptied the fleet-wide "what's
// broken" view: one routeless recipient receiving a message a minute produced
// 40 important raises an hour, 100% of the channel, so nothing else could be
// seen there. The condition itself is already owned and reported by the
// misconfigured-agents check, which reports it once per agent rather than once
// per message.
//
// The notification still goes out and the attachment is still recorded failed —
// only the escalation is withheld, and only when every failure in the batch is
// structural.
function isStructuralMaterializationFailure({ record = {} }) {
  return /has no daemon route/.test(String(record.error || ''))
}

function notifyRecipientMaterializationFailures({ eventId, recipientId, failures }) {
  const text = formatMaterializationFailureNotification({ eventId, failures })
  if (!recipientId || !eventId || !text) return
  const structural = failures.length > 0 && failures.every(isStructuralMaterializationFailure)
  deliverTldaFeedbackChat({
    from: 'tlda-materializer',
    to: recipientId,
    text,
    metadata: {
      source: 'materialization',
      source_event_id: eventId,
      attachment_id: null,
      failed_attachment_ids: failures.map(({ attachment }) => String(attachment.id)),
      state: 'failed',
      ...(structural ? {} : { priority: 'important' }),
    },
  })
}

async function materializeRecipientAttachment({ eventId, eventTimestamp, recipientId, sourceAgent, attachment, readerFetchOnly = false }) {
  const recipient = await fleetStore.getAgent?.(recipientId)
  if (!recipient || recipient.human) return
  const fail = async (error) => {
    const record = {
      kind: 'attachment',
      state: 'failed',
      status: 'failed',
      title: attachment.name || null,
      contentType: attachment.mimeType || null,
      hash: attachment.sha256 || null,
      sourceAgent: sourceAgent || 'unknown',
      provenance: {
        eventId,
        attachmentId: String(attachment.id),
        url: attachment.url || null,
      },
      error,
      daemonMaterializationError: error,
      updated_at: new Date().toISOString(),
    }
    await patchRecipientAttachmentState(eventId, recipientId, attachment.id, record)
    return { attachment, record }
  }
  const current = await agentRouteOrError(recipient, { requireTerminal: false })
  // A cloud machine's route has no daemon to write the file, but its session
  // runs the ordinary MCP server, which fetches and verifies the bytes itself
  // when it reads its inbox (readerFetchAttachment). The server did not
  // deliver, so the state says skipped, with the reason; it is not a failure.
  // An observer (readerFetchOnly) with a daemon is shown the upload and
  // nothing is copied to its machine (server/lib/reader-fetch-ref.mjs).
  const readerRecord = readerFetchRefRecord({ route: current, readerFetchOnly, attachment, eventId, sourceAgent })
  if (readerRecord) {
    await patchRecipientAttachmentState(eventId, recipientId, attachment.id, readerRecord)
    return null
  }
  // A hosted-adapter recipient (/mcp/hosted) has no route and no machine; it
  // reads the bytes through its own attachment tool, which checks it is a
  // recipient. Not a failure, and not delivered either.
  if (current.noDaemon && !current.daemonless && hostedEvents?.configured(recipientId)) {
    await patchRecipientAttachmentState(eventId, recipientId, attachment.id, {
      kind: 'attachment',
      state: 'skipped',
      status: 'skipped',
      title: attachment.name || null,
      contentType: attachment.mimeType || null,
      hash: attachment.sha256 || null,
      sourceAgent: sourceAgent || 'unknown',
      provenance: {
        eventId,
        attachmentId: String(attachment.id),
        url: attachment.url || null,
      },
      reason: `hosted recipient; read it with the attachment tool (event_id ${eventId}, attachment_id ${attachment.id})`,
      updated_at: new Date().toISOString(),
    })
    return null
  }
  if (current.error) {
    return fail(`${current.error} (op=materialize-attachment)`)
  }
  try {
    const result = await sendDaemonDurable(current.seat.daemon_key, 'materialize-attachment', {
      event_id: eventId,
      event_timestamp: eventTimestamp,
      attachment_id: attachment.id,
      source_agent: sourceAgent || 'unknown',
      server_url: getFleetServerUrl(),
      url: attachment.url,
      name: attachment.name,
      mimeType: attachment.mimeType,
      size: attachment.size,
      sha256: attachment.sha256,
    })
    const record = {
      kind: 'attachment',
      state: 'available',
      status: 'ready',
      title: attachment.name || null,
      localPath: result.localPath || result.path,
      contentType: attachment.mimeType || null,
      hash: result.hash || result.sha256,
      sourceAgent: sourceAgent || 'unknown',
      provenance: {
        eventId,
        attachmentId: String(attachment.id),
        url: attachment.url || null,
      },
      size: result.size,
      sha256: result.sha256,
      materialized_at: new Date().toISOString(),
    }
    const updated = await patchRecipientAttachmentState(eventId, recipientId, attachment.id, record, { supersede: true })
    await replaceMaterializedPlaceholder({ eventId, recipientId, attachment, metadata: updated?.metadata, supersededNow: updated?.supersededNow })
    return null
  } catch (e) {
    return fail(e.message || String(e))
  }
}

// A daemonless reader that opens a chat message it may read but was given no
// ref when it was sent -- a later subscriber or a fleetRead thread by id
// (event-by-id), or the fleet-wide raised view -- is written its reader-fetch
// ref here, before the event is returned, so its own session takes the bytes
// as an addressed one does. Whoever reads a message gets its attachments.
// The reader is the socket's own logged-in agent, never a name in the request,
// and only this server writes the ref. Readers with a daemon, humans and dead
// agents are left as they are: shown the upload.
async function grantOpenedEventReaderRefs(event, readerId) {
  if (!readerId || !event || event.type !== 'chat') return event
  const attachments = (event.metadata?.inline_attachments || []).filter(isMaterializableAttachment)
  const missing = attachments.filter(att => !event.metadata?.recipient_refs?.[readerId]?.attachments?.[String(att.id)])
  if (!missing.length) return event
  const reader = await fleetStore.getAgent?.(readerId)
  if (!reader || reader.human || reader.dead) return event
  const route = await agentRouteOrError(reader)
  if (!route.daemonless) return event
  for (const attachment of missing) {
    await patchRecipientAttachmentState(event.id, readerId, attachment.id,
      readerFetchRefRecord({ route, readerFetchOnly: true, attachment, eventId: event.id, sourceAgent: event.from }))
  }
  const stored = await fleetStore.getEventById(event.id)
  return stored ? { ...event, metadata: { ...event.metadata, recipient_refs: stored.metadata?.recipient_refs } } : event
}

function queueRecipientMaterialization({ eventId, eventTimestamp, recipientId, sourceAgent, attachments, readerFetchOnly = false }) {
  const materializable = (attachments || []).filter(isMaterializableAttachment)
  if (materializable.length === 0) return
  setImmediate(async () => {
    const results = []
    try {
      for (const attachment of materializable) {
        try {
          results.push(await materializeRecipientAttachment({ eventId, eventTimestamp, recipientId, sourceAgent, attachment, readerFetchOnly }))
        } catch (e) {
          const record = {
            kind: 'attachment',
            state: 'failed',
            status: 'failed',
            title: attachment.name || null,
            contentType: attachment.mimeType || null,
            hash: attachment.sha256 || null,
            sourceAgent: sourceAgent || 'unknown',
            provenance: {
              eventId,
              attachmentId: String(attachment.id),
              url: attachment.url || null,
            },
            error: e.message || String(e),
            updated_at: new Date().toISOString(),
          }
          await patchRecipientAttachmentState(eventId, recipientId, attachment.id, record)
          results.push({ attachment, record })
        }
      }
      const failures = results.filter(Boolean)
      notifyRecipientMaterializationFailures({ eventId, recipientId, failures })
    } catch (e) {
      // This queue is detached from the request; report a metadata-store failure here because no caller remains to receive it.
      console.error(`[materialization] batch notification failed for message ${eventId}: ${e.message}`)
    }
  })
}

// Auth
initAuth()

// Express app
const app = express()
const classroomSubmissionFiles = createClassroomSubmissionFiles(liveProjectDir)
app.locals.classroomSubmissionFiles = classroomSubmissionFiles
const serverRuntimeConfig = loadServerConfig()
const serveCourseContent = serverRuntimeConfig.serveCourseContent !== false
const requireFleetAuthentication = serverRuntimeConfig.requireFleetAuthentication === true
app.locals.classroomReaderUrls = classroomReaderUrls(serverRuntimeConfig.classroomReaderUrls)
const cloudCliQueue = createCliQueue()
const cloudMachineWake = serverRuntimeConfig.cloudMachines ? createCloudMachineWake({ machines: serverRuntimeConfig.cloudMachines, fleetStore, queueCli: cloudCliQueue }) : null
const hostedEvents = serverRuntimeConfig.hostedEvents ? createHostedEvents(serverRuntimeConfig.hostedEvents, {
  fleetStore,
  fleetSearchStore,
  log: console,
  projectAgent: agentWithDaemonCapabilities,
  onRead: (agent, event_ids) => broadcastEvent('read-receipt', { agent, event_ids }),
  onClaim: async agentId => broadcastState(await fleetStore.getAgent(agentId)),
  onTurn: async (agentId, phase, promptId) => {
    const result = runtimeStatusStore.reportHostedTurn(agentId, phase, promptId)
    if (result.applied) await fleetStore.recordRuntimeState(agentId, { kind: RUNTIME_KIND.AI, status: result.status }, new Date(result.atMs).toISOString())
    return result
  },
  sendChat: (payload, options) => dispatchInternalChat(payload, options),
  queueCli: cloudCliQueue,
  attachmentFiles: { uploadsDir: RESOLVED_UPLOAD_DIR, serverOrigins: [getServerUrl(), getFleetServerUrl()] },
  documents: createHostedDocuments({ serverUrl: getServerUrl(), configDir: CONFIG_DIR,
    environment: getActiveEnvName(), uploadsDir: RESOLVED_UPLOAD_DIR,
    sendChat: payload => dispatchInternalChat(payload, { hostedDocumentCompletionOwner: payload.from }) }),
}) : null
// An owner label's subscriptions outlive a restart but the in-memory binding
// that reads them did not, so an enrolled recipient was not recognized as
// hosted until its own conversation came back -- which a recipient reachable
// only through that route cannot do. Rebuild them from the store, then keep
// proved callbacks alive instead of letting the grant lapse on a recipient
// that has no other way to renew it.
// The hosted route waits on this, so no request is resolved against a
// half-restored set of bindings. It never rejects: a failed restore is logged
// and the route serves the configured bindings.
const hostedEventsReady = hostedEvents ? hostedEvents.rehydrate()
  .then(({ restored }) => { if (restored) console.log(`[hosted-events] restored ${restored} owner-label binding(s) from the store`) })
  .catch(error => console.warn(`[hosted-events] owner-label restore failed: ${error?.message || error}`)) : null
if (hostedEvents) hostedEvents.startRenewalSweep()
// The message broker: how agents are notified (docs/messaging-broker.md).
// Connected after listen: an unreachable broker must not hold up startup. Until it
// connects, a notification is held (heldNotifications) and released once it
// does, and again after each reconnect.
let fleetBroker = null
// Daemons are reached only through the broker too; see startDaemonBrokerLink.
let daemonBrokerLink = null
// Authenticate and apply the bounded MCP parser before general JSON/CORS.
const cloudJoin = createCloudJoin({ machines: serverRuntimeConfig.cloudMachines || {}, fleetStore, readSession: createCloudSessionReader() })
const _cloudLaunchInflight = new Map()
const cloudLaunch = createCloudLaunch({ machines: serverRuntimeConfig.cloudMachines || {}, fleetStore, fireRoutine: createRoutineFire(), cloudJoin, formatCollisions: formatNameCollisions })
const watchCloudLaunch = createCloudLaunchWatch({
  machines: serverRuntimeConfig.cloudMachines || {},
  readSessionState: createCloudSessionStateReader(),
  fleetStore,
  retire: (agentId, reason) => markAgentDeadAndRetire(agentId, reason),
  notify: (to, text, metadata) => fleetStore.chat('fleet:tlda', to, text, metadata),
})
// A cloud session's bearer names its binding; the binding's account context
// names the cloud machine; the machine names the daemon holding the surface.
async function cloudAppSurface(binding) {
  const entry = Object.entries(serverRuntimeConfig.cloudMachines || {})
    .find(([, machine]) => machine.accountContext && machine.accountContext === binding.claudeCloud.accountContext)
  if (!entry) return { ok: false, status: 404, error: `no cloud machine in server.yaml has account context ${binding.claudeCloud.accountContext}` }
  const [machineName, machine] = entry
  if (!machine.appSurfaceDaemon) return { ok: false, status: 404, error: `cloud machine ${machineName} names no appSurfaceDaemon in server.yaml` }
  const daemon = daemonConnections.get(machine.appSurfaceDaemon)
  if (!daemon || daemon.readyState !== 1) return { ok: false, status: 503, error: `no fleet-daemon connected for ${machine.appSurfaceDaemon} (cloud machine ${machineName}'s appSurfaceDaemon)` }
  const result = await sendDaemonDurable(machine.appSurfaceDaemon, 'app-surface', {})
  if (!result?.ok) return { ok: false, status: 502, error: `${machine.appSurfaceDaemon}: ${result?.error || 'no app surface'}` }
  return { ...result, source: `${machine.appSurfaceDaemon}:${result.path}` }
}
if (hostedEvents || serverRuntimeConfig.exposeHostedEndpoint === true) app.use(createHostedEventsRouter(hostedEvents, { ready: hostedEventsReady, observe: requestMetaTracer(controlPlaneTraces, () => createTraceId('hosted-request-meta')), appSurface: cloudAppSurface }))

app.use(createGitHttpHandler({
  resolveIdentity,
  async repositoryForProject(project) {
    return (await sourceLifecycleStore(project)).gitRepository()
  },
  admitProposal,
  reportAdmissionOutcome: detail => publishAdmissionOutcome(detail),
  renamedProject,
}))

app.use(express.json({ limit: '50mb' }))

// HSTS — after one visit over HTTPS, browser auto-upgrades localhost:5176 to HTTPS
if (hasTls) {
  app.use((req, res, next) => {
    res.header('Strict-Transport-Security', 'max-age=31536000')
    next()
  })
}

// CORS — allow cross-origin requests (needed when SPA is on a different domain, e.g. GitHub Pages)
app.use(classroomReaderCors(app.locals.classroomReaderUrls))

app.use((req, res, next) => {
  inFlightRequestTracker.start(req, res)
  const start = performance.now()
  res.locals.requestStartedAtMs = start
  attachProjectInfoObservation(req, res, { startedAt: start, recordServerPerfEvent })
  res.on('finish', () => {
    const durationMs = performance.now() - start
    if (res.statusCode >= 500 || durationMs >= 1000) {
      recordServerPerfEvent(res.statusCode >= 500 ? 'http-error' : 'http-slow', {
        method: req.method,
        path: req.originalUrl || req.url,
        statusCode: res.statusCode,
        durationMs,
        ...(res.locals.markdownPhasesMs ? { markdownPhasesMs: res.locals.markdownPhasesMs } : {}),
      })
    }
  })
  next()
})

// Health
app.get('/health', async (req, res) => {
  res.json({ ok: true, uptime: process.uptime(), pid: process.pid, buildWork: buildWorkState() })
})

app.get('/api/build-info', async (_req, res) => {
  res.set('Cache-Control', 'no-store')
  const result = readBuildInfo(join(__dirname, 'build-info.json'))
  if (!result.ok) {
    res.status(result.status).json({
      ok: false,
      error: result.error,
    })
    return
  }
  res.json({
    ok: true,
    ...result.buildInfo,
  })
})

// Kill playwright Chromium processes that may be poisoning Chrome's speech service.
// Called by voice.mjs watchdog when it detects unrecoverable mic failure.
// SIGKILL leaves profile.exit_type=Crashed behind, so the next test-browser
// launch replays the restore bubble — clear the flag after the kill so the
// relaunch stays bubble-free (same helper the pw wrapper uses pre-launch).
app.post('/api/voice/kill-playwright', async (req, res) => {
  try {
    const { execSync } = await import('child_process')
    const { readdirSync, readFileSync, writeFileSync, existsSync } = await import('fs')
    const { join } = await import('path')
    const { homedir } = await import('os')
    // Kill any Chromium processes launched by playwright (identified by user-data-dir pattern)
    try { execSync('pkill -9 -f playwright_chromiumdev_profile 2>/dev/null', { timeout: 5000 }) } catch {}
    try { execSync('pkill -9 -f "remote-debugging-port.*no-startup-window" 2>/dev/null', { timeout: 5000 }) } catch {}
    let cleared = 0
    try {
      const daemonDir = join(homedir(), 'Library', 'Caches', 'ms-playwright', 'daemon')
      for (const hash of readdirSync(daemonDir)) {
        for (const entry of readdirSync(join(daemonDir, hash))) {
          if (!entry.startsWith('ud-')) continue
          const prefsPath = join(daemonDir, hash, entry, 'Default', 'Preferences')
          if (!existsSync(prefsPath)) continue
          try {
            const prefs = JSON.parse(readFileSync(prefsPath, 'utf8'))
            if (prefs?.profile && (prefs.profile.exit_type === 'Crashed' || prefs.profile.exited_cleanly === false)) {
              prefs.profile.exit_type = 'Normal'
              prefs.profile.exited_cleanly = true
              writeFileSync(prefsPath, JSON.stringify(prefs))
              cleared++
            }
          } catch (e) {
            // Best-effort sweep across profiles owned by other sessions: one
            // corrupt Preferences must not fail the kill that just succeeded.
            console.error(`[voice] WARN skipping unreadable prefs ${prefsPath}: ${e.message}`)
          }
        }
      }
    } catch (e) {
      // Best-effort sweep after a successful kill: a missing daemon dir must
      // not turn a completed kill into a 500.
      console.error(`[voice] WARN crash-flag sweep skipped: ${e.message}`)
    }
    console.log(`[voice] killed playwright Chromium processes (cleared crash flag in ${cleared} profile(s))`)
    res.json({ ok: true })
  } catch (err) {
    console.error('[voice] kill-playwright failed:', err.message)
    res.status(500).json({ ok: false, error: err.message })
  }
})

// Full Chrome restart — kills Chrome, waits, reopens with saved tabs.
// Called by voice.mjs triple-shift when the speech service is wedged.
// Only works when the server runs on the same machine as the browser.
app.post('/api/voice/restart-chrome', async (req, res) => {
  const { tabs } = req.body || {}
  res.json({ ok: true }) // respond immediately — Chrome is about to die
  try {
    const { execSync, exec } = await import('child_process')
    // Kill playwright first
    try { execSync('pkill -9 -f playwright_chromiumdev_profile 2>/dev/null', { timeout: 5000 }) } catch {}
    // Force-kill Chrome (graceful quit doesn't always work)
    try { execSync('pkill -9 -f "Google Chrome" 2>/dev/null', { timeout: 5000 }) } catch {}
    // Wait for Chrome to fully die
    for (let i = 0; i < 20; i++) {
      try { execSync('pgrep -f "Google Chrome.app/Contents/MacOS/Google Chrome" > /dev/null 2>&1', { timeout: 2000 }); } catch { break }
      execSync('sleep 0.5')
    }
    execSync('sleep 1')
    // Reopen Chrome with debug flags
    const tabUrls = (tabs && tabs.length > 0) ? tabs : [`http://localhost:${DEFAULT_PORT}/`]
    const urlArgs = tabUrls.map(u => `"${u}"`).join(' ')
    exec(`open -a "Google Chrome" --args --remote-debugging-port=9222 --user-data-dir=$HOME/.chrome-debug --remote-allow-origins='*' ${urlArgs}`)
    console.log('[voice] Chrome restarted with', tabUrls.length, 'tabs')
  } catch (err) {
    console.error('[voice] restart-chrome failed:', err.message)
  }
})

// Lazy-start the whisper bridge. Browser hits this when voice=whisper is selected.
// Chrome Web Speech is the default; whisper only spins up when explicitly requested.
app.post('/api/voice/whisper/start', async (req, res) => {
  try {
    const WS = (await import('ws')).default
    // Already up?
    const alreadyUp = await new Promise(resolve => {
      let done = false
      try {
        const ws = new WS('ws://127.0.0.1:8179')
        ws.on('open', () => { done = true; ws.close(); resolve(true) })
        ws.on('error', () => { if (!done) { done = true; resolve(false) } })
        setTimeout(() => { if (!done) { done = true; try { ws.close() } catch {}; resolve(false) } }, 800)
      } catch { resolve(false) }
    })
    if (alreadyUp) return res.json({ ok: true, started: false })

    const { spawn } = await import('child_process')
    const { openSync } = await import('fs')
    const { dirname, join } = await import('path')
    const { fileURLToPath } = await import('url')
    const here = dirname(fileURLToPath(import.meta.url))
    const tldaRoot = dirname(here)
    const bridgeScript = join(tldaRoot, 'bin', 'whisper-bridge.mjs')
    const logPath = join(process.env.HOME || '', '.config', 'tlda', 'whisper-bridge.log')
    const fd = openSync(logPath, 'a')
    const child = spawn('node', [bridgeScript], {
      detached: true,
      stdio: ['ignore', fd, fd],
      cwd: tldaRoot,
    })
    child.unref()
    console.log('[voice] whisper bridge spawned (lazy-start, pid', child.pid, ')')
    res.json({ ok: true, started: true, pid: child.pid })
  } catch (err) {
    console.error('[voice] whisper/start failed:', err.message)
    res.status(500).json({ ok: false, error: err.message })
  }
})

app.post('/api/voice/whisper/stop', async (req, res) => {
  try {
    const { execSync } = await import('child_process')
    try { execSync('pkill -f "whisper-bridge.mjs" 2>/dev/null', { timeout: 3000 }) } catch {}
    try { execSync('pkill -f "whisper-stream " 2>/dev/null', { timeout: 3000 }) } catch {}
    console.log('[voice] whisper bridge + stream stopped')
    res.json({ ok: true })
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message })
  }
})

// The deepgram bridge. Browser hits this when voice=deepgram is selected.
// Deepgram is SDK-only (one implementation, Skip 6/19) — bin/deepgram-runtime/deepgram-sdk-bridge.mjs.
//
// ONE bridge, always, at the address `deepgramBridgeUrl` names: on testing, the
// role's own `voice` listener on loopback. It is never this process's to
// manage. We never spawn it and never kill it, because it belongs to a machine this
// process does not own. We reach it or we say we could not. That is the same rule
// the app already lives by for a daemon on another machine (AGENTS.md,
// "Multi-Machine Architecture").
//
// There used to be a second, LOCAL bridge that this process spawned on demand at
// 127.0.0.1:8180, chosen whenever the remote address was unset. That choice existed
// only to hot-swap between an on- and off-machine bridge while the off-machine one
// was being proven, and it is not wanted (Skip: "strip. simplify"). It also made an
// unset address indistinguishable from a missing feature: with no bridge URL,
// /api/voice/backends fell through to "does THIS server hold a Deepgram key", which
// silently dropped Deepgram out of Skip's picker with no error anywhere.
//
// Two addresses remain, because two different processes reach the ONE bridge by two
// different routes. Both are server.yaml keys, not environment variables: an
// address that decides where Skip's audio goes belongs in the file you look at
// when you want to know where Skip's audio goes.
//   deepgramBridgeUrl — how THIS SERVER reaches it (testing:
//                       ws://127.0.0.1:8180), used by the proxy.
//                       Absent means Deepgram is not configured here.
//   deepgramDirectUrl — how THE BROWSER reaches it (a tailnet name such as
//                       wss://voice.<tailnet>.ts.net), handed to the client
//                       so its audio socket does not terminate on this machine
//                       and therefore does not die when this machine is
//                       deployed. Absent means the browser uses the same-origin
//                       proxy, which is the route that ships today.
const emailRuntimeConfig = (() => {
  const configured = serverRuntimeConfig.email
  if (!configured) return null
  const replySecret = process.env[configured.replySecretEnv]
  const password = process.env[configured.transport.passwordEnv]
  const inboundPassword = process.env[configured.inbound.passwordEnv]
  if (!replySecret || !password || !inboundPassword) {
    throw new Error(`server.yaml email is configured but one or more named secret environment variables are absent`)
  }
  return {
    ...configured,
    attachmentRoot: RESOLVED_UPLOAD_DIR,
    replySecret,
    transport: { ...configured.transport, password },
    inbound: { ...configured.inbound, password: inboundPassword, pollIntervalMs: parseDurationMs(configured.inbound.pollInterval) },
  }
})()
const emailNotifications = emailRuntimeConfig ? createEmailNotificationTransport(emailRuntimeConfig, {
  transport: createSmtpTransport(emailRuntimeConfig.transport),
  getEvent: (id) => fleetStore.getEventById(id),
  getAgent: (id) => fleetStore.getAgent(id),
  patchDeliveryState: async (eventId, recipientId, state) => patchEventMetadata(eventId, metadata => ({
    ...metadata,
    email_delivery: {
      ...(metadata.email_delivery || {}),
      [recipientId]: state,
    },
  })),
  insertInboundChat: async ({ from, to, text, attachments, metadata }) => {
    const storedAttachments = (attachments || []).map((attachment, index) => {
      const content = Buffer.from(String(attachment.contentBase64 || ''), 'base64')
      const safeName = basename(String(attachment.name || `attachment-${index + 1}`)).replace(/[^a-zA-Z0-9._-]/g, '_')
      mkdirSync(RESOLVED_UPLOAD_DIR, { recursive: true })
      const storedPath = join(RESOLVED_UPLOAD_DIR, `${Date.now()}-${randomUUID()}-${safeName}`)
      writeFileSync(storedPath, content)
      return {
        path: storedPath,
        name: safeName,
        mimeType: attachment.mimeType || 'application/octet-stream',
        size: content.length,
        sha256: createHash('sha256').update(content).digest('hex'),
      }
    })
    const result = await dispatchInternalChat({
      from, to, message: text, metadata,
      ...(storedAttachments?.length ? { attachments: storedAttachments } : {}),
      [INTERNAL_ATTACHMENTS_STORED]: true,
    })
    return { id: result.event_ids?.[0] }
  },
}) : null
if (emailNotifications) {
  startImapReceiver(emailRuntimeConfig.inbound, message => emailNotifications.receive({ ...message, authenticated: true }))
}
const DEEPGRAM_SDK_BRIDGE_URL = serverRuntimeConfig.deepgramBridgeUrl
const BROWSER_VOICE_BRIDGE_URL = serverRuntimeConfig.deepgramDirectUrl || ''
// Raw PCM is 16,000 samples/sec * 2 bytes = 32,000 B/s. 64 MiB holds about
// 35 minutes. Age is not a discard rule: while offline, time passing is not
// evidence that the only copy of the user's speech stopped mattering.
const DEEPGRAM_PROXY_PCM_BACKLOG_MAX_BYTES = serverRuntimeConfig.deepgramProxyPcmBacklogMaxBytes || 64 * 1024 * 1024
const WHISPER_BRIDGE_URL = 'ws://127.0.0.1:8179'

async function isBridgeUp(bridgeUrl) {
  const WS = (await import('ws')).default
  return new Promise(resolve => {
    let done = false
    let ws
    const finish = (v) => { if (!done) { done = true; try { ws?.close() } catch {}; resolve(v) } }
    try {
      ws = new WS(bridgeUrl, { rejectUnauthorized: false })
      ws.on('open', () => finish(true))
      ws.on('error', () => finish(false))
      // 800ms was too tight for a cross-app 6PN connect and reported the box as
      // unreachable while it was up: three probes in ten seconds from stable gave
      // false, true, true. That reads as "the voice box is down", which is the
      // most alarming thing this endpoint can say and sent one investigation
      // after a fault that did not exist. A refusal still resolves immediately
      // via the error handler, so this bound is only what a slow-but-fine
      // connect is allowed to take.
      setTimeout(() => finish(false), 3000)
    } catch { resolve(false) }
  })
}

app.get('/api/voice/backends', async (req, res) => {
  try {
    const backends = [
      { value: '', label: 'Off', available: true },
      { value: 'chrome', label: 'Browser', available: true },
    ]
    // Deepgram presence follows configuration only. No bridge URL means this
    // server has no Deepgram backend to offer; a configured URL means the option
    // exists even if the bridge is unreachable right now. Asking the bridge
    // whether it is up answers a different question — liveness — and a miss on
    // that question presented itself as "Deepgram does not exist". Observed on
    // stable at 2026-07-31T07:44:10Z: one 800ms probe missed, the option
    // vanished, and a minute later the same handshake measured 4ms. Liveness
    // belongs at connect time, where /api/voice/deepgram-sdk/start already
    // answers 503 with a message.
    // Whisper below is a different question and keeps its probe: it is a local
    // process that genuinely may not be running.
    if (DEEPGRAM_SDK_BRIDGE_URL) backends.push({ value: 'deepgram-sdk', label: 'Deepgram', available: true })
    if (await isBridgeUp(WHISPER_BRIDGE_URL)) backends.push({ value: 'whisper', label: 'Whisper', available: true })
    res.json({ backends })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

app.post('/api/voice/deepgram-sdk/start', async (req, res) => {
  try {
    if (!DEEPGRAM_SDK_BRIDGE_URL) {
      res.status(503).json({ ok: false, started: false, remote: '', directUrl: '', error: 'deepgram bridge unconfigured' })
      return
    }
    // The bridge is always-on and not ours to start. Answer with whether it is
    // actually reachable rather than reporting a start we did not perform.
    const up = await isBridgeUp(DEEPGRAM_SDK_BRIDGE_URL)
    if (!up) console.error(`[voice] deepgram bridge unreachable at ${DEEPGRAM_SDK_BRIDGE_URL}`)
    res.status(up ? 200 : 503).json({
      ok: up,
      started: false,
      remote: DEEPGRAM_SDK_BRIDGE_URL,
      directUrl: BROWSER_VOICE_BRIDGE_URL,
      ...(up ? {} : { error: 'deepgram bridge unreachable' }),
    })
  } catch (err) {
    console.error('[voice] deepgram-sdk/start failed:', err.message)
    res.status(500).json({ ok: false, error: err.message })
  }
})

app.post('/api/voice/deepgram-sdk/stop', async (req, res) => {
  // Never kill the bridge. It is a shared always-on service on another machine;
  // one tab turning voice off must not take it away from everyone. The client
  // already ends its own upstream session by closing this socket, which is what
  // the bridge's `stop` handling acts on.
  res.json({ ok: true, stopped: false, remote: DEEPGRAM_SDK_BRIDGE_URL || '' })
})

// Services health — checks tlda server (self), fleet server, Yjs sync
app.get('/health/services', async (req, res) => {
  const services = {
    tlda: { ok: true, uptime: process.uptime() },
    fleet: { ok: true, agents: (await fleetStore.getAgentSummary())?.live ?? 0 },
    sync: { ok: true },
  }

  res.json(services)
})

// Cookie login — set token as cookie, redirect to viewer
app.get('/auth/login', loginRoute)

// Admission — tells the client its token is recognised. Tokens carry identity
// and nothing else: every admitted caller is admitted everywhere, so presenter
// and publisher are always true for a valid token.
app.get('/api/auth/me', async (req, res) => {
  const identity = resolveIdentity(extractToken(req))
  if (!identity) return res.status(401).json({ error: 'Unauthorized' })
  res.json({ presenter: true, publisher: true, dev: !isTokenGatingEnabled() })
})

// ---------- Browser-side log sink ----------
// Clients POST log entries here (one or many). Each entry is appended as a
// JSON line to ~/.config/tlda/client.log so we can tail/grep. Use this from
// the browser via src/logger.ts — every log.{debug,info,warn,error} call
// gets forwarded here automatically. See project guidance on client logging.
const CLIENT_LOG_FILE = join(homedir(), '.config', 'tlda', 'client.log')
const CLIENT_PROFILE_FILE = join(homedir(), '.config', 'tlda', 'client-profile.jsonl')
const clientEvidence = createClientEvidenceStore({ baseDir: CONFIG_DIR })
clientEvidence.start()
// Once a day, off-peak, the day's browser profiles are summarized into a digest
// for the app lane; a summarized day's raw windows are then what the evidence
// store prunes first (Skip, 2026-12-02: the profiles were generated and never used).
const profileDigest = startProfileDigestSchedule({
  baseDir: CONFIG_DIR,
  repo: join(__dirname, '..'),
  script: join(__dirname, '..', 'bin', 'client-profile-digest.mjs'),
  send: (text, metadata) => tellAppLane(text, metadata),
  onDigest: () => clientEvidence.trimNow('human'),
})
const dataDiskHealth = createDataDiskHealth({
  dbPath: fleetStore.resolvedDbPath,
  config: serverRuntimeConfig.diskHealth,
  clientEvidenceMinFreeBytes: DEFAULT_MIN_FREE_BYTES,
  sendChat: payload => dispatchInternalChat(payload),
})
let sourceMapArchive = { pending: true }

// Older CPU windows carry a tab but no viewer. Join only an observed sample of
// that tab; never infer a person from the token shared by automated browsers.
async function resolvePerfAudience({ entry, metadata, body }) {
  const data = entry?.data || metadata || body || {}
  if (data.automated === true) return 'agent'
  const tab = data.tabId || body?.tab
  const observed = !data.viewer?.id && tab
    ? livePerfSamples.findLast(sample => sample.data?.tabId === tab)?.data : null
  if (observed?.automated === true) return 'agent'
  const id = data.viewer?.id || observed?.viewer?.id
  if (typeof id !== 'string' || !/^fleet:[A-Za-z0-9_-]{1,128}$/.test(id)) return null
  const viewer = await fleetStore.getAgent(id)
  return viewer ? (viewer.human ? 'human' : 'agent') : null
}
// Append-only and unbounded until now, on the same volume the deploy builds on.
// Rotation, not truncation, for the same reason `client.log` gets it: the
// generations are the evidence somebody will need.
const appendClientProfileLine = createRotatingAppender(CLIENT_PROFILE_FILE, {
  onRotate: (file, size) => console.log(`[client-profile] rotated at ${size} bytes: ${file} -> ${file}.1`),
})
function recordLivePerfEntry(entry) {
  const data = entry?.data && typeof entry.data === 'object' ? entry.data : {}
  const docName = data.document?.name || data.doc || null
  const sample = {
    ts: entry.ts || new Date().toISOString(),
    sessionId: data.sessionId || null,
    doc: docName,
    reason: data.reason || null,
    data,
  }
  livePerfSamples.push(sample)
  if (livePerfSamples.length > LIVE_PERF_MAX_SAMPLES) {
    livePerfSamples.splice(0, livePerfSamples.length - LIVE_PERF_MAX_SAMPLES)
  }
  if (docName) {
    const docSamples = livePerfByDoc.get(docName) || []
    docSamples.push(sample)
    if (docSamples.length > LIVE_PERF_MAX_SAMPLES) {
      docSamples.splice(0, docSamples.length - LIVE_PERF_MAX_SAMPLES)
    }
    livePerfByDoc.set(docName, docSamples)
  }
}

function appendClientLogEntry(entry) {
  const obj = {
    ts: entry.ts || new Date().toISOString(),
    level: entry.level || 'info',
    ns: entry.ns || 'unknown',
    msg: entry.msg ?? '',
    ...(entry.data !== undefined ? { data: entry.data } : {}),
    ...(entry.session ? { session: entry.session } : {}),
  }
  fs.appendFile(CLIENT_LOG_FILE, JSON.stringify(obj) + '\n', (err) => {
    if (err) console.log(`[client-log] append failed: ${err.message}`)
  })
}

// KaTeX runtime errors, fanned in before emission. One card per page plus
// error: the first report emits, repeats within the window are dropped. He is
// addressed exactly as a build card is (subscribers, editedBy when set,
// owner unconditionally) — his words: "same as builds."
const KATEX_DEDUPE_WINDOW_MS = 24 * 60 * 60 * 1000
const katexSeen = new Map()

function katexDedupeKey(docName, error) {
  return docName + "\u0000" + error
}

function recordKatexError(entry) {
  try {
    const data = entry?.data && typeof entry.data === 'object' ? entry.data : {}
    const error = typeof data.error === 'string' ? data.error : null
    if (!error) return
    const docName = katexDocName(data)
    if (!docName) return
    const key = katexDedupeKey(docName, error)
    const now = Date.now()
    const last = katexSeen.get(key)
    if (last && now - last < KATEX_DEDUPE_WINDOW_MS) return
    katexSeen.set(key, now)
    if (katexSeen.size > 5000) {
      for (const [k, ts] of katexSeen) {
        if (now - ts >= KATEX_DEDUPE_WINDOW_MS) katexSeen.delete(k)
        if (katexSeen.size <= 4000) break
      }
    }
    const page = typeof data.url === 'string' ? data.url.split('?')[0].split('/').slice(-2).join('/') : null
    emitKatexErrorCard(docName, error, page).catch(e => {
      console.error(`[katex-error] card emission failed for ${docName}:`, e?.message || e)
    })
  } catch (e) {
    // Best-effort by contract: the report is already in client.log, so a
    // fan-in failure must not fail the reader's POST.
    console.error(`[katex-error] fan-in failed:`, e?.message || e)
  }
}

const recordRuntimeError = createRuntimeErrorCardFanin({
  docNameFromData: katexDocName,
  emit: (docName, error, page, kind) => emitRuntimeErrorCard(docName, error, page, kind),
  onError: e => console.error('[runtime-error] card emission failed:', e?.message || e),
})

// The project name out of a reader's page URL. location.href arrives as
// `/docs/<name>/…` (possibly absolute); anything else is not a served
// document page and resolves null.
function katexDocName(data) {
  try {
    const raw = typeof data.url === 'string' ? data.url : null
    if (!raw) return null
    const path = raw.startsWith('http') ? new URL(raw).pathname : raw.split('?')[0]
    const m = path.match(/\/docs\/([^/]+)\//)
    return m ? docsProjectName(m[1]) : null
  } catch {
    return null
  }
}

async function emitKatexErrorCard(docName, error, page) {
  if (!fleetStore) return
  const text = `⚠️ Math failed to render — ${docName}${page ? ` (${page})` : ''}: ${error}`
  const metadata = {
    type: 'build_result',
    name: docName,
    hash: null,
    summary: null,
    lintFindings: [],
    mirrorFailed: null,
    buildFailed: null,
    katexError: error,
    errors: [],
    warnings: [],
    lastMirrorSuccess: null,
    lastBuildSuccess: null,
    buildFiles: null,
    timings: null,
  }
  // The agents working on the document, never an owner address: see
  // build-card-recipients.mjs.
  const subs = new Set(await tldaFeedback.deliverySubscribers(docName))
  for (const agentId of subs) {
    await fleetStore.chat('fleet:tlda', agentId, text, metadata)
  }
  const lookup = await workingAgentLookup(fleetStore, docName, sendDaemonEphemeral, { daemonless })
  for (const agentId of lookup.agentIds) {
    if (!subs.has(agentId)) await fleetStore.chat('fleet:tlda', agentId, text, metadata)
  }
  if (lookup.incomplete.length && noteUnattributedBuildCard(docName)) {
    await reportWorkingAgentLookup(tellAppLane, docName, lookup)
  }
}

async function emitRuntimeErrorCard(docName, error, page, kind) {
  if (!fleetStore) return
  const label = kind === 'capability' ? 'Document capability failed' : 'Runtime error'
  const text = `⚠️ ${label} — ${docName}${page ? ` (${page})` : ''}: ${error}`
  const metadata = {
    type: 'build_result', name: docName, hash: null, summary: null,
    lintFindings: [], mirrorFailed: null, buildFailed: null, katexError: null,
    runtimeError: error, runtimeErrorKind: kind, errors: [], warnings: [],
    lastMirrorSuccess: null, lastBuildSuccess: null, buildFiles: null, timings: null,
  }
  const subs = new Set(await tldaFeedback.deliverySubscribers(docName))
  for (const agentId of subs) await fleetStore.chat('fleet:tlda', agentId, text, metadata)
  const lookup = await workingAgentLookup(fleetStore, docName, sendDaemonEphemeral, { daemonless })
  for (const agentId of lookup.agentIds) {
    if (!subs.has(agentId)) await fleetStore.chat('fleet:tlda', agentId, text, metadata)
  }
  if (lookup.incomplete.length && noteUnattributedBuildCard(docName)) {
    await reportWorkingAgentLookup(tellAppLane, docName, lookup)
  }
}

// A katex-error report is a post-build observation on a build that succeeded,
// not a build failure. It emits its own card directly — never through
// reportBuildFailure, which writes the sentinel, broadcasts doc status, and
// marks the build failed. Three wrong actions against a build that succeeded.

app.post('/api/log', createClientLogHandler({
  clientLogFile: CLIENT_LOG_FILE,
  evidenceStore: clientEvidence,
  resolveAudience: resolvePerfAudience,
  recordLivePerfEntry,
  recordKatexError,
  recordRuntimeError,
}))

// Is the filter path running at all? Answers the question a silent comparator
// cannot: subscriptions 0 means no client is asking; eventsSeen 0 means no
// event reached the push; deliveries 0 with subscriptions > 0 means nothing
// matched. Silence in the comparator is only evidence of agreement when these
// are non-zero.
app.get('/api/diagnostics/filter-subscriptions', requireRead, async (req, res) => {
  res.json({
    ...filterSubscriptions.stats(),
    ...filterPushCounters,
    // Read these before reading any zero above.
    startedAt: filterPushStartedAt,
    uptimeMs: Date.now() - Date.parse(filterPushStartedAt),
    rosterSize: (await fleetStore?.getAgentSummary?.() || {}).total || 0,
  })
})

app.get('/api/diagnostics/live-perf', requireRead, async (req, res) => {
  const doc = typeof req.query.doc === 'string' && req.query.doc ? req.query.doc : null
  const limitRaw = Number(req.query.limit || 50)
  const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(250, Math.trunc(limitRaw))) : 50
  const sinceMs = typeof req.query.since === 'string' && req.query.since
    ? Date.parse(req.query.since)
    : NaN
  const source = doc ? (livePerfByDoc.get(doc) || []) : livePerfSamples
  const filteredSamples = Number.isFinite(sinceMs)
    ? source.filter(sample => Date.parse(sample.ts) >= sinceMs)
    : source
  const samples = filteredSamples.slice(-limit)
  const serverEvents = (Number.isFinite(sinceMs)
    ? serverPerfEvents.filter(event => Date.parse(event.ts) >= sinceMs)
    : serverPerfEvents
  ).slice(-limit)
  const docs = {}
  for (const sample of livePerfSamples) {
    const key = sample.doc || 'unknown'
    docs[key] = (docs[key] || 0) + 1
  }
  res.json({
    ok: true,
    count: samples.length,
    retained: livePerfSamples.length,
    docs,
    samples,
    server: {
      count: serverEvents.length,
      retained: serverPerfEvents.length,
      eventLoopLag: lastEventLoopLag,
      ws: wsSummary(),
      events: serverEvents,
      profiler: continuousProfiler.snapshot(),
      lagProfiler: lagProfiler.snapshot(),
      history: serverPerfHistory.snapshot(),
      // The store runs on one worker thread that handles one call at a time, so
      // a store call's latency is mostly the queue in front of it. Everything
      // else in this block measures the MAIN thread, which stays healthy while
      // callers wait — read `fleetStoreQueue.oldestWaitMs` before concluding
      // from `eventLoopLag` that the server is fine.
      fleetStoreQueue: fleetStore?.queueStats?.() || null,
    },
    activityDelivery: activityDeliverySnapshot(),
    clientEvidence: clientEvidence.snapshot(),
    profileDigest: profileDigest.status(),
    sourceMaps: sourceMapArchive,
  })
})

app.get('/api/diagnostics/agent-liveness-trace', requireRead, async (req, res) => {
  const agent = typeof req.query.agent === 'string' && req.query.agent ? req.query.agent : null
  if (!agent) return res.status(400).json({ error: 'agent query parameter is required' })
  const limitRaw = Number(req.query.limit || 200)
  const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(1000, Math.trunc(limitRaw))) : 200
  res.json(agentLivenessTraceResponse(agentLivenessTrace, { agent, limit }))
})

function telemetryStatusSnapshotFromLiveBuffers() {
  return buildTelemetryStatusSnapshot({
    livePerfSamples,
    livePerfRetained: livePerfSamples.length,
    serverPerfEvents,
    serverPerfRetained: serverPerfEvents.length,
    eventLoopLag: lastEventLoopLag,
    ws: wsSummary(),
  })
}

app.get('/api/diagnostics/telemetry-status', requireRead, async (req, res) => {
  res.json(telemetryStatusSnapshotFromLiveBuffers())
})

app.get('/api/diagnostics/telemetry-status.md', requireRead, async (req, res) => {
  res.type('text/markdown').send(renderTelemetryStatusMarkdown(telemetryStatusSnapshotFromLiveBuffers()))
})

app.get('/api/diagnostics/voice-pipeline', requireRead, async (req, res) => {
  res.json(buildVoicePipelineSnapshot({ livePerfSamples }))
})

app.get('/api/diagnostics/control-plane-traces', requireRead, async (req, res) => {
  const traceId = typeof req.query.trace_id === 'string' && req.query.trace_id ? req.query.trace_id : null
  const limitRaw = Number(req.query.limit || 50)
  const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(250, Math.trunc(limitRaw))) : 50
  res.json(controlPlaneTraces.snapshot({ traceId, limit }))
})

app.get('/api/diagnostics/control-plane-traces.md', requireRead, async (req, res) => {
  const traceId = typeof req.query.trace_id === 'string' && req.query.trace_id ? req.query.trace_id : null
  const limitRaw = Number(req.query.limit || 50)
  const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(250, Math.trunc(limitRaw))) : 50
  res.type('text/markdown').send(renderControlPlaneTraceMarkdown(controlPlaneTraces.snapshot({ traceId, limit })))
})

app.post('/api/client-profile', async (req, res) => {
  const body = req.body
  const entries = Array.isArray(body) ? body : [body]
  const lines = []
  for (const e of entries) {
    if (!e || typeof e !== 'object') continue
    const record = {
      ts: e.ts || new Date().toISOString(),
      kind: e.kind || 'client-profile',
      ...profileIdentity(e),
      ...(typeof e.tabId === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(e.tabId) ? { tabId: e.tabId } : {}),
      loadedSha: typeof e.loadedSha === 'string' && /^[a-f\d]{40}$/.test(e.loadedSha) ? e.loadedSha : null,
      ...(e.doc ? { doc: e.doc } : {}),
      ...(e.href ? { href: e.href } : {}),
      ...(e.summary !== undefined ? { summary: e.summary } : {}),
      ...(e.readableStacks !== undefined ? { readableStacks: e.readableStacks } : {}),
      ...(e.trace !== undefined ? { trace: e.trace } : {}),
    }
    const line = JSON.stringify(record)
    try {
      const audience = await resolvePerfAudience({ body: record })
      await clientEvidence.appendTriggeredProfile({ audience: audience || 'human', at: new Date(),
        loadedSha: record.loadedSha, text: line + '\n' })
    } catch (error) {
      return res.status(String(error?.code).startsWith('CLIENT_EVIDENCE_DISK') ? 507 : 500)
        .json({ ok: false, error: `triggered profile retention failed: ${error.message}` })
    }
    lines.push(line)
  }
  if (lines.length) {
    try {
      await appendClientProfileLine(lines.join('\n') + '\n')
    } catch (err) {
      // Answered as a failure rather than logged and reported ok, the way
      // `/api/log` already does it: a client told its profile was stored when
      // it was not has no way to find out otherwise.
      console.log(`[client-profile] append failed: ${err.message}`)
      return res.status(500).json({ ok: false, error: `client profile append failed: ${err.message}` })
    }
  }
  res.json({ ok: true, n: lines.length })
})

// Each rolled window of the client's always-on sampling profiler, written
// through as its own `.cpuprofile`. Without this the windows never left the
// page: `src/selfProfiler.ts` retained them in memory and nothing read them.
app.post('/api/client-profile-window', createClientProfileWindowHandler({
  // CONFIG_DIR, not homedir(), so a sandboxed environment keeps its windows to
  // itself — the same directory the server's own `profiles/` are written to.
  baseDir: CONFIG_DIR,
  evidenceStore: clientEvidence,
  resolveAudience: resolvePerfAudience,
}))

// ---------- Fleet user prefs ----------
// Per-user key-value store backed by fleet_prefs table. User is identified by fleet ID.

// --- Reaper API ---

app.get('/api/reaper/status', requireRead, async (req, res) => {
  res.json(_lastReaperStatus || { error: 'no data yet' })
})

app.get('/api/reaper/report.md', requireRead, async (req, res) => {
  const report = _lastReaperStatus?.markdownReport || '## Dev Reaper\n\nNo reaper status is available yet.'
  res.type('text/markdown').send(report)
})

// Sanitized provider/account usage status for the usage-meter shape. Same data
// as the `usage_status` MCP tool — manual/static config only, no scraping, no
// tokens. The shape polls this; missing config returns an empty accounts list.
app.get('/api/playback/stream', requireRead, async (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  })
  res.write('data: {"type":"connected"}\n\n')
  const keepalive = setInterval(() => res.write(':\n\n'), 15000)
  req.on('close', () => clearInterval(keepalive))
})

app.get('/api/fleet/viewing', requireRead, async (req, res) => {
  const userId = req.query.user
  if (userId) {
    let ctx = viewingPresence.latestFor(userId)
    if (!ctx && fleetStore) {
      const agent = await fleetStore.findAgent(userId)
      if (agent) ctx = viewingPresence.latestFor(agent.id)
    }
    return res.json(ctx || { error: 'no viewing context' })
  }
  const result = {}
  for (const [id, ctx] of viewingPresence.latestByAgent()) result[id] = ctx
  res.json(result)
})

// Spawn model list for the spawn UI's autocomplete + validation. Single source
// of truth is agent-launch/models.mjs, so the UI never drifts from what spawn
// actually accepts. Shape: { default, models:[{alias,id,verified,kind}], verified:[id…] }.
function queryString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

async function resolveSpawnModelContext({ project, cwd } = {}) {
  const directCwd = queryString(cwd)
  if (directCwd) return { project: queryString(project), cwd: directCwd, error: null }
  const projectName = queryString(project)
  if (!projectName) return { project: null, cwd: null, error: null }
  const projectRecord = await readProject(projectName)
  if (!projectRecord) return { project: projectName, cwd: null, error: `no project '${projectName}'` }
  return { project: projectName, cwd: projectRecord.sourceDir || null, error: null }
}

app.get('/api/fleet/models', requireRead, async (req, res) => {
  const context = await resolveSpawnModelContext({ project: req.query.project, cwd: req.query.cwd })
  if (context.error) {
    res.status(404).json({ error: context.error })
    return
  }
  const daemonConfig = context.cwd ? readDaemonConfigForCwd(context.cwd) : readDaemonConfig()
  res.json(listSpawnModels(withDaemonModelAliases({}, daemonConfig)))
})

// The seat reading a daemon holds, answered from its memory
// (agent-launch/availability.mjs cachedSeatUsage): never a probe, and bounded
// here so a daemon that is busy or reconnecting answers "no reading", not a
// wait. With ?user= it is that caller's mint daemon, and ?model= / ?kind= ask
// what a mint there would do (the verdict the daemon's mint enforces).
// Without ?user= it is every connected daemon (`tlda agent models`).
const SEAT_USAGE_ROUTE_TIMEOUT_MS = 1500
app.get('/api/fleet/seat-usage', requireRead, async (req, res) => {
  const context = await resolveSpawnModelContext({ project: req.query.project, cwd: req.query.cwd })
  if (context.error) return res.status(404).json({ ok: false, error: context.error, seats: null })
  const bounded = (machineId, op, params) => sendDaemonEphemeral(machineId, op, params, { timeoutMs: SEAT_USAGE_ROUTE_TIMEOUT_MS })
  if (!req.query.user) {
    const machines = {}
    await Promise.all([...daemonConnections.keys()].sort().map(async machineId => {
      try {
        machines[machineId] = await bounded(machineId, 'seat-usage', context.cwd ? { cwd: context.cwd } : {})
      } catch (e) {
        machines[machineId] = { ok: false, error: e.message || String(e), seats: null }
      }
    }))
    return res.json({ ok: true, machines })
  }
  const mint = req.query.model || req.query.kind
    ? { ...(req.query.model ? { model: String(req.query.model) } : {}), ...(req.query.kind ? { kind: String(req.query.kind) } : {}), ...(req.query.force === '1' ? { force: true } : {}), ...(req.query.permission ? { permissionRequest: String(req.query.permission) } : {}) }
    : null
  let result
  try {
    result = await resolveFreshSpawnAvailabilityModels({
      userId: req.query.user,
      project: context.project,
      cwd: context.cwd,
      operation: 'seat-usage',
      mint,
      machine: req.query.machine ? String(req.query.machine) : null,
      fleetStore,
      daemonConnections,
      sendDaemonEphemeral: bounded,
      resolveSpawnMachine,
      onDaemonMissing: (machineId, context, detail) => logSpawnDaemonMiss(machineId, context, detail),
    })
  } catch (e) {
    result = { ok: false, error: e.message || String(e), seats: null }
  }
  res.json(result)
})

app.get('/api/fleet/spawn-availability', requireRead, async (req, res) => {
  const context = await resolveSpawnModelContext({ project: req.query.project, cwd: req.query.cwd })
  if (context.error) {
    res.status(404).json({ schema: 1, ok: false, error: context.error, aliases: [], defaultAlias: '' })
    return
  }
  if (req.query.target === 'fresh-spawn-current') {
    const result = await resolveFreshSpawnAvailabilityModels({
      userId: req.query.user,
      project: context.project,
      cwd: context.cwd,
      // Each seat's remaining allowance, for the surfaces where a seat is chosen.
      usage: req.query.usage === '1',
      machine: req.query.machine ? String(req.query.machine) : null,
      fleetStore,
      daemonConnections,
      // Resilient: a mint models query shouldn't fail because the daemon WS is mid-reconnect.
      sendDaemonEphemeral: (machineId, op, params) => sendDaemonDurable(machineId, op, params),
      resolveSpawnMachine,
      onDaemonMissing: (machineId, context, detail) => logSpawnDaemonMiss(machineId, context, detail),
    })
    res.json({ schema: 1, target: 'fresh-spawn-current', ...result })
    return
  }
  const machine = req.query.machine ? String(req.query.machine) : null
  const machines = machine ? [machine] : [...daemonConnections.keys()].sort()
  const results = {}
  await Promise.all(machines.map(async (machineId) => {
    try {
      results[machineId] = await sendDaemonEphemeral(machineId, 'spawn-availability', {
        ...(context.cwd ? { cwd: context.cwd } : {}),
        ...(req.query.usage === '1' ? { usage: true } : {}),
      })
    } catch (e) {
      results[machineId] = { ok: false, error: e.message || String(e) }
    }
  }))
  res.json({ schema: 1, machines: results })
})

app.get('/api/fleet/prefs', requireRead, async (req, res) => {
  const userId = req.query.user
  if (!userId || typeof userId !== 'string') return res.status(400).json({ error: 'Missing ?user= param' })
  if (!fleetStore) return res.status(503).json({ error: 'fleet store unavailable' })
  res.json(await fleetStore.getAllFleetPrefs(userId))
})

// Todd owns hibernation policy; the server owns only this read-only liveness
// fact. Keeping the boundary explicit prevents a bot from deriving idleness
// from roster labels or becoming a second status publisher. The freshness
// block beside it is additive input provenance — the age of the touch each
// idle rests on, and how long since any daemon-pipe touch was processed — so
// a consumer can decline a stale map. The server never withholds the map.
app.get('/api/fleet/trusted-idle', requireRead, async (_req, res) => {
  const nowMs = Date.now()
  const { idleSecondsByAgent, excludedByAgent } = await getTrustedIdleSeconds()
  const touchAtMsByAgent = {}
  for (const agentId of Object.keys(idleSecondsByAgent)) {
    touchAtMsByAgent[agentId] = _lastDaemonActivityAt.get(agentId) ?? null
  }
  res.json({
    ...annotateIdleFreshness({
      idleSecondsByAgent,
      touchAtMsByAgent,
      daemonPipeTouchAtMs: _lastDaemonPipeTouchAtMs,
      nowMs,
    }),
    excludedByAgent,
  })
})

app.get('/api/fleet/prefs/:key', requireRead, async (req, res) => {
  const userId = req.query.user
  if (!userId || typeof userId !== 'string') return res.status(400).json({ error: 'Missing ?user= param' })
  if (!fleetStore) return res.status(503).json({ error: 'fleet store unavailable' })
  const value = await fleetStore.getFleetPref(userId, req.params.key)
  res.json({ key: req.params.key, value: value ?? null })
})

app.post('/api/fleet/prefs/:key', requireRead, async (req, res) => {
  const { user: userId, value } = req.body
  if (!userId || typeof userId !== 'string') return res.status(400).json({ error: 'Missing user in body' })
  if (value === undefined) return res.status(400).json({ error: 'Missing value in body' })
  if (!fleetStore) return res.status(503).json({ error: 'fleet store unavailable' })
  await fleetStore.setFleetPref(userId, req.params.key, value)
  res.json({ ok: true })
})

// Interaction mode. The UI sets it here; this route and the fleet store are the
// only writers, and the enforcing hook never calls either — it reads a local
// file the daemon mirrors, so no tool call depends on reaching the server.
//
// Deliberately not an MCP tool: an agent may request a transition, but does not
// get a route for promoting itself. An agent CAN still edit its own mirrored
// file, which is accepted by design — in an emergency that is the escape hatch.
async function mirrorAgentInteractionModeToDaemon(agentId, state) {
  try {
    if (!agentId || !state || !fleetStore) return false
    const route = await fleetStore.getAgentDaemonRoute?.(agentId)
    const agent = route ? null : await fleetStore.getAgent?.(agentId)
    const daemonKey = route?.daemon_key || agent?.metadata?.spawn_daemon_key || null
    if (!daemonKey || daemonless(daemonKey)) return false
    if (daemonConnections.get(daemonKey)?.readyState !== 1) return false
    await sendDaemonEphemeral(daemonKey, 'set-agent-interaction-mode', {
      agent_id: agentId,
      mode: state.mode,
      revision: state.revision ?? null,
      set_by: state.setBy || null,
    }, { timeoutMs: 5000 })
    return true
  } catch (e) {
    console.warn(`[fleet] interaction mode mirror for ${agentId} failed: ${e?.message || e}`)
    return false
  }
}

app.post('/api/fleet/agents/:id/interaction-mode', requireRead, async (req, res) => {
  if (!fleetStore) return res.status(503).json({ error: 'fleet store unavailable' })
  const { mode, setBy } = req.body || {}
  if (!mode) return res.status(400).json({ error: 'Missing mode in body' })
  try {
    const next = await fleetStore.setAgentInteractionMode(req.params.id, mode, { setBy: setBy || null })
    broadcastState([req.params.id])
    const mirrored = await mirrorAgentInteractionModeToDaemon(req.params.id, next)
    res.json({ ok: true, interactionMode: next, mirrored })
  } catch (e) {
    // The store refuses an unknown mode and refuses to invent an agent row.
    // Both are the caller's error, and the message already says which.
    const missingAgent = /no agent row/.test(e.message)
    res.status(missingAgent ? 404 : 400).json({ error: e.message })
  }
})

app.get('/api/fleet/agents/:id/interaction-mode', requireRead, async (req, res) => {
  if (!fleetStore) return res.status(503).json({ error: 'fleet store unavailable' })
  // null is a real answer: no mode has been set, which is NOT the same as
  // `write`. The mint-time default is written by the daemon at launch; the
  // server having no opinion must not read as a mode.
  res.json({ ok: true, interactionMode: await fleetStore.getAgentInteractionMode(req.params.id) })
})

app.get('/api/runtime-status', requireRead, async (_req, res) => {
  res.json(buildRuntimeStatus({
    env: process.env,
    serverScriptPath: fileURLToPath(import.meta.url),
    fleetDbPath: process.env.TLDA_FLEET_DB || null,
    fleetStore,
    daemonConnections,
    fleetSummary: await fleetStore.getAgentSummary?.(),
    localHostname: hostname(),
    syncRooms: roomResidency(),
  }))
})

// ---------- Education enforcement ----------
// PreToolUse hooks call /check with tool+file info; server runs qualification
// check preventively and returns a pending skill (if any) in one round-trip.
const pendingEducation = new Map()

// Preventive check: hook sends tool+file, server runs qualifications inline
app.get('/api/education/check/:agentId', async (req, res) => {
  const agentId = req.params.agentId
  const tool = req.query.tool || ''
  const file = req.query.file || ''

  // Run qualification check with the hook's tool+file info (preventive).
  // Pass the skill param too, so a Skill/Read of a skill is recorded
  // synchronously here — not only via the async daemon activity stream. This
  // closes the race where a sticky block would persist for a beat after the
  // agent actually read the skill.
  const skill = req.query.skill || ''
  const content = req.query.content || ''
  const source = req.query.source || ''
  const name = req.query.name || ''
  const command = req.query.command || ''
  let skillReads
  if (req.query.skill_reads !== undefined) {
    try { skillReads = JSON.parse(req.query.skill_reads) } catch {
      return res.status(400).json({ error: 'skill_reads must be a JSON array of observed file ranges.' })
    }
    if (!Array.isArray(skillReads)) return res.status(400).json({ error: 'skill_reads must be a JSON array of observed file ranges.' })
  }
  if (tool && _qualRules.length > 0) {
    const input = {}
    const surface = typeof req.query.surface === 'string' && req.query.surface ? req.query.surface : null
    if (file) input.file_path = file
    if (skill) input.skill = skill
    if (content) input.content = content
    if (source) input.source = source
    if (name) input.name = name
    if (command) input.command = command
    // Recompute this call's block rather than returning debt from earlier activity.
    pendingEducation.delete(agentId)
    await checkQualifications(agentId, tool, file, input, skillReads, surface)
  }

  // Return any owed skill(s). The block is STICKY: checkQualifications above
  // recomputes the owed set every call, so a retry of the same action re-blocks
  // until the agent reads the skill or dismisses it. (Clearing the per-call
  // signal here is fine — the next check re-derives it.)
  const entry = pendingEducation.get(agentId)
  if (!entry) return res.json({})
  pendingEducation.delete(agentId)
  res.json(entry)
})

// Manual dismiss — the one deliberate way past a sticky skill block. The agent
// must give a reason; the dismissal is recorded (so the block lifts) and a card
// is posted so Skip sees the skip and its justification.
app.post('/api/education/dismiss/:agentId', async (req, res) => {
  const agentId = req.params.agentId
  const reason = (req.body?.reason || '').trim()
  if (!reason) return res.status(400).json({ error: 'A reason is required to dismiss a skill.' })
  const requested = Array.isArray(req.body?.skills) ? req.body.skills.filter(Boolean) : null

  const owedDetail = _qualAgentOwed.get(agentId)
  const toDismiss = (requested && requested.length)
    ? requested
    : (owedDetail ? [...owedDetail.keys()] : [])
  if (toDismiss.length === 0) return res.json({ ok: true, dismissed: [], note: 'nothing currently owed' })

  let dset = _qualAgentDismissed.get(agentId)
  if (!dset) { dset = new Map(); _qualAgentDismissed.set(agentId, dset) }
  const done = []
  for (const skillName of toDismiss) {
    const detail = owedDetail?.get(skillName) || { scope: 'session', trigger: '', triggerShort: '' }
    dset.set(qualDismissKey(skillName, detail.scope, detail.trigger), {
      skill: skillName, reason, scope: detail.scope, trigger: detail.triggerShort || null, ts: Date.now(),
    })
    owedDetail?.delete(skillName)
    done.push({ skill: skillName, scope: detail.scope, trigger: detail.triggerShort || null })
  }
  pendingEducation.delete(agentId)
  emitSkillDismissCard(agentId, done, reason)
  console.log(`[qualification] ${agentId} DISMISSED ${done.map(d => d.skill).join(', ')} — "${reason}"`)
  res.json({ ok: true, dismissed: done })
})

// Per-agent skill state — read vs owed vs dismissed (with reason). Powers the
// name-hover popover in fleet chat.
app.get('/api/education/skills/:agentId', async (req, res) => {
  const agentId = req.params.agentId
  const readsSet = (await fleetStore?.getSkillReads?.(agentId)) || _qualAgentReads.get(agentId) || new Set()
  const read = [...readsSet]
    .filter(k => typeof k === 'string' && k.startsWith('skill:'))
    .map(k => k.slice('skill:'.length))
    .sort()
  const owed = [...(_qualAgentOwed.get(agentId) || new Map()).entries()]
    .map(([skill, d]) => ({ skill, scope: d.scope, trigger: d.triggerShort || null }))
  const dismissed = [...(_qualAgentDismissed.get(agentId) || new Map()).values()]
    .map(d => ({ skill: d.skill, reason: d.reason, scope: d.scope, trigger: d.trigger || null }))
  const cards = (await fleetStore?.getDrillCards?.(agentId)) || []
  const partial = partialSkillReadSummaries(_qualAgentPartialSkillReads, agentId)
    .filter(p => !readsSet.has(p.skillKey))
  res.json({ id: agentId, read, partial, owed, dismissed, cards })
})

// Store a drill report card for an agent (the "how they performed" half of the
// education record), and post it to the agent's chat so they see their own card.
app.post('/api/education/card/:agentId', async (req, res) => {
  const agentId = req.params.agentId
  const { drill, gradient = null, pass = null, card = {}, chat = null } = req.body || {}
  if (!drill) return res.status(400).json({ error: 'Missing drill in body' })
  if (!fleetStore) return res.status(503).json({ error: 'fleet store unavailable' })
  const teacher = chat ? await fleetStore.findAgent?.('teacher') : null
  if (chat && (!teacher || teacher.dead || teacher.friendly_name !== 'teacher')) {
    return res.status(404).json({ error: 'Teacher agent not found' })
  }
  await fleetStore.addDrillCard(agentId, drill, { gradient, pass, card })
  // Post the card to the agent's chat (markdown), the same channel as any message.
  if (chat) {
    try {
      await fleetStore.share({
        type: 'chat', from: teacher.id, to: agentId, text: chat,
        metadata: { kind: 'drill-card', drill, gradient, pass },
      })
    } catch (e) { console.error('[education] card chat failed:', e.message) }
  }
  console.log(`[education] card: ${agentId} ${drill} → ${gradient}${pass != null ? (pass ? ' PASS' : ' FAIL') : ''}`)
  res.json({ ok: true })
})

// Post a single merged activity card for one or more dismissed skills.
async function emitSkillDismissCard(agentId, dismissed, reason) {
  if (!fleetStore) return
  const agent = await fleetStore.getAgent?.(agentId)
  const label = agent?.friendly_name || agentId.slice(0, 12)
  const names = dismissed.map(d => d.skill).join(', ')
  const ctx = dismissed.find(d => d.trigger)?.trigger
  const text = `⊘ dismissed ${names}${ctx ? ` on ${ctx}` : ''} — "${reason}"`
  try {
    await fleetStore.share({
      type: 'activity',
      from: agentId,
      to: agentId,
      text,
      metadata: {
        kind: 'skill-dismiss',
        agentLabel: label,
        skills: dismissed.map(d => d.skill),
        scopes: dismissed.map(d => d.scope),
        trigger: ctx || null,
        reason,
      },
      unread: false,
    })
  } catch (e) {
    console.error(`[qualification] dismiss card failed: ${e.message}`)
  }
}

// ---------- Hook status triggers ----------
// Sessions launched before /api/fleet/agent-hook (below) run a node hook
// script from their release directory that POSTs here; this route serves them
// until they restart, then goes.
// Hook bodies are evidence addressed to the daemon, not to this server. The
// body crosses untouched — activity, tool and event name are never read
// here — and the owning daemon admits it to its machines, which emit the
// verdicts this server reports. agent_id is the address on the envelope,
// the one field routing reads; everything else is opaque content.
// Forwarding failure is an error (502), never a silent drop: the hook
// script exits 0 on any response, so the error surfaces here, not in the
// agent's turn.
//
// The response also carries `presence`: the line describing the human this
// agent works with (server/lib/presence-context.mjs), which the hook hands the
// agent as context. Only an authenticated caller gets it. Turn start and
// session start carry no activity edge, are not forwarded, and always get the
// line; a tool call gets it only when it changed.

// Every harness hook posts here with curl, straight from the hook command
// (agent-launch/harness/agent-hook-command.mjs): the raw hook payload in, the
// harness's stdout out (server/lib/agent-hook.mjs). The hook prints whatever
// this returns, so every failure answers with an empty body and is logged
// here instead of reaching the agent's terminal. /api/fleet/hook-status above
// serves sessions launched before this endpoint, until they restart.
const handleAgentHook = createAgentHookHandler({
  forwardEvidence: async evidence => {
    const { seat } = await agentRouteOrError(await fleetStore.getAgent?.(evidence.agent_id))
    if (!seat) throw new Error('agent has no daemon route')
    return sendDaemonEphemeral(seat.daemon_key, 'hook-evidence', evidence)
  },
  presenceLineFor: (agentId, options) => presenceContext.lineFor(agentId, options),
  nativeNotificationsFor: async agentId => pendingNativeSubagentNotifications({
    fleetStore,
    sendDaemonEphemeral,
    seatFor: async () => (await agentRouteOrError(await fleetStore.getAgent?.(agentId))).seat || null,
  }, agentId),
})

app.post('/api/fleet/agent-hook', async (req, res) => {
  const agentId = typeof req.query.agent === 'string' ? req.query.agent : null
  try {
    if (!agentId || !fleetStore || !req.body || typeof req.body !== 'object') { res.status(204).end(); return }
    const agent = await fleetStore.getAgent?.(agentId)
    if (!agent || agent.dead) { res.status(204).end(); return }
    const out = await handleAgentHook({
      agentId,
      event: req.body,
      presenceOnly: req.query.mode === 'presence-only',
      authenticated: !!resolveIdentity(extractToken(req)),
    })
    if (out) res.type('application/json').send(out)
    else res.status(204).end()
  } catch (error) {
    console.error(`agent-hook failed: agent=${agentId} error=${error?.message || error}`)
    res.status(204).end()
  }
})

app.post('/api/fleet/hook-status', async (req, res) => {
  const agentId = typeof req.body?.agent_id === 'string' ? req.body.agent_id : null
  if (!agentId) { res.status(400).json({ ok: false, error: 'agent_id is required' }); return }
  if (!fleetStore) { res.status(503).json({ ok: false, error: 'Fleet store not available' }); return }
  const agent = await fleetStore.getAgent?.(agentId)
  const { seat, error: seatError } = await agentRouteOrError(agent)
  if (!seat) { res.status(404).json({ ok: false, error: seatError }); return }
  const presence = PRESENCE_HOOK_EVENTS.has(req.body.hook_event_name) && resolveIdentity(extractToken(req))
    ? presenceContext.lineFor(agentId, { force: PRESENCE_FORCED_HOOK_EVENTS.has(req.body.hook_event_name) })
      .catch(error => { console.error(`hook-status presence failed: agent=${agentId} error=${error?.message || error}`); return null })
    : Promise.resolve(null)
  if (!req.body.activity) { res.json({ ok: true, presence: await presence }); return }
  try {
    const receipt = await sendDaemonEphemeral(seat.daemon_key, 'hook-evidence', { ...req.body, agent_id: agentId })
    res.json({ ok: true, admitted: receipt?.admitted ?? null, presence: await presence })
  } catch (error) {
    console.error(`hook-status forward failed: agent=${agentId} daemon=${seat.daemon_key} error=${error?.message || error}`)
    res.status(502).json({ ok: false, error: 'owning daemon unreachable', presence: await presence })
  }
})

// Forward a server-observed act to the owning daemon as activity evidence.
// Chat and delegate sends are the acts: the daemon cannot see them, but an
// agent coordinating all day in chat is working, and the idle clock must
// know. Humans and the unrouted are skipped quietly — no daemon, no
// evidence. Callers fire and forget with a logged error: chat must not wait
// on it, and a failure must be visible, not silent.
async function forwardServerActivity(agentId) {
  if (!agentId || !fleetStore) return
  const agent = await fleetStore.getAgent?.(agentId)
  if (!agent || agent.human) return
  const { seat } = await agentRouteOrError(agent)
  if (!seat) return
  await sendDaemonEphemeral(seat.daemon_key, 'server-activity', { agent_id: agentId, atMs: Date.now() })
}

// ---------- Agent suggestion chips ----------
// Any agent can push its CURRENT set of clickable suggestion chips — actionable
// "you might want to do X" affordances rendered at the bottom of the chat. This
// is a generic fleet permission, not tied to any one agent: a Claude session
// uses the `suggest` MCP tool; a bot (e.g. the Todd example) hits this route
// directly. Replace-semantics PER agent — posting overwrites that agent's set,
// an empty array clears it — so agents never clobber each other. The broadcast
// carries the flattened set across all agents.
const _suggestions = new Map() // agentId → Suggestion[]
const _items = new Map() // humanId → Item[]

function defaultPresentForKind(kind) {
  if (kind === 'bounce' || kind === 'mic-death') return { chat: true, hud: true }
  if (kind === 'modal' || kind === 'suggest' || kind === 'task') return { chat: true, list: true }
  return { chat: true }
}

function normalizeItem(raw = {}, fallback = {}) {
  const kind = String(raw.kind || fallback.kind || 'info')
  const present = { ...defaultPresentForKind(kind), ...(fallback.present || {}), ...(raw.present || {}), chat: true }
  return {
    id: String(raw.id || fallback.id || `${kind}:${Date.now()}`),
    kind,
    from: raw.from || fallback.from || undefined,
    title: String(raw.title || raw.label || fallback.title || ''),
    body: raw.body != null ? String(raw.body) : (raw.text != null ? String(raw.text) : fallback.body),
    actions: Array.isArray(raw.actions) ? raw.actions : (Array.isArray(fallback.actions) ? fallback.actions : []),
    payload: raw.payload ?? fallback.payload,
    present,
    dropTarget: raw.dropTarget || fallback.dropTarget,
    ttl: Number.isFinite(raw.ttl) ? raw.ttl : fallback.ttl,
    priority: raw.priority || fallback.priority || 'normal',
    ts: Number.isFinite(raw.ts) ? raw.ts : Date.now(),
    targetId: raw.targetId || fallback.targetId,
    label: raw.label || fallback.label,
    text: raw.text || fallback.text,
    command: raw.command ?? fallback.command,
    group: raw.group || fallback.group,
    messageId: raw.messageId ?? fallback.messageId ?? null,
  }
}

function unexpiredItemsFor(userId) {
  const now = Date.now()
  const list = _items.get(userId) || []
  const kept = list.filter(item => !item.ttl || item.ts + item.ttl > now)
  if (kept.length !== list.length) _items.set(userId, kept)
  return kept
}

function broadcastItems(userId) {
  broadcastEvent('items', { userId, items: unexpiredItemsFor(userId) })
}

function raiseItem(userId, item) {
  const target = userId || SERVER_OWNER_ID
  const normalized = normalizeItem(item)
  if (!normalized.title && !normalized.label) throw new Error('Item title is required')
  const existing = unexpiredItemsFor(target)
  const next = existing.filter(i => i.id !== normalized.id)
  next.push(normalized)
  next.sort((a, b) => (a.ts || 0) - (b.ts || 0))
  _items.set(target, next)
  broadcastItems(target)
  return normalized
}

function dismissItem(userId, itemId) {
  const target = userId || SERVER_OWNER_ID
  const next = unexpiredItemsFor(target).filter(i => i.id !== itemId)
  _items.set(target, next)
  broadcastItems(target)
}

function suggestionToItem(agentId, s) {
  return normalizeItem({
    ...s,
    id: `suggest:${agentId}:${s.messageId || ''}:${s.group || s.id}`,
    kind: 'suggest',
    from: agentId,
    targetId: s.targetId || agentId,
    title: s.label,
    body: s.text || '',
    present: { chat: true, list: true },
    actions: [{
      label: s.label,
      command: s.command || undefined,
      target: s.targetId || agentId,
    }],
  })
}

function refreshSuggestionItems(agentId, suggestions) {
  const userId = SERVER_OWNER_ID
  const prefix = `suggest:${agentId}:`
  const retained = unexpiredItemsFor(userId).filter(i => !String(i.id).startsWith(prefix))
  for (const s of suggestions) retained.push(suggestionToItem(agentId, s))
  _items.set(userId, retained)
  broadcastItems(userId)
}

function flattenSuggestions() {
  const out = []
  for (const list of _suggestions.values()) out.push(...list)
  return out
}

app.post('/api/suggestions', async (req, res) => {
  const { agentId, suggestions } = req.body || {}
  if (!agentId) return res.status(400).json({ error: 'Missing agentId' })
  if (!Array.isArray(suggestions)) return res.status(400).json({ error: 'Missing suggestions array' })
  if (suggestions.length === 0) _suggestions.delete(agentId)
  else _suggestions.set(agentId, suggestions.map(s => ({ ...s, from: agentId })))
  refreshSuggestionItems(agentId, _suggestions.get(agentId) || [])
  broadcastEvent('suggestions', { suggestions: flattenSuggestions() })
  res.json({ ok: true })
})

app.get('/api/suggestions', async (_req, res) => {
  res.json({ suggestions: flattenSuggestions() })
})

app.get('/api/items', async (req, res) => {
  const userId = req.query.userId || SERVER_OWNER_ID
  res.json({ userId, items: unexpiredItemsFor(userId) })
})

app.post('/api/items', async (req, res) => {
  const { userId = SERVER_OWNER_ID, action = 'raise', item, id, ...rest } = req.body || {}
  try {
    if (action === 'dismiss') {
      const itemId = id || item?.id
      if (!itemId) return res.status(400).json({ error: 'Missing item id' })
      dismissItem(userId, String(itemId))
      return res.json({ ok: true })
    }
    const raised = raiseItem(userId, item || rest)
    res.json({ ok: true, item: raised })
  } catch (e) {
    res.status(400).json({ error: e.message })
  }
})

// ---------- Local image serving ----------
// Serves local filesystem images for math notes (paths starting with / or ~).
// What counts as servable is decided in shared/local-image.mjs, which the dev
// server's twin of this route shares — see that file for the residual it leaves.
app.get('/api/local-image', requireRead, async (req, res) => {
  const resolved = resolveLocalImage(req.query.path)
  if (!resolved.ok) return res.status(resolved.status).json({ error: resolved.error })
  res.set('Content-Type', resolved.mimeType)
  res.set('Cache-Control', 'public, max-age=3600')
  res.sendFile(resolved.path, { dotfiles: 'allow' })
})

// ---------- Fleet action HTTP routes ----------
// These mirror WS message handlers so UI buttons (fetch POST) can reach them.

async function agentRouteOrHttpError(res, agent) {
  const { seat, error } = await agentRouteOrError(agent)
  if (!seat) {
    res.status(409).json({ error })
    return null
  }
  return seat
}

app.post('/api/send-text', requireRead, async (req, res) => {
  const { agent: agentQuery, text, enter } = req.body || {}
  if (!agentQuery) return res.status(400).json({ error: 'Missing agent' })
  if (!fleetStore) return res.status(503).json({ error: 'Fleet not initialized' })
  const agent = await fleetStore.findAgent(agentQuery)
  if (!agent) return res.status(404).json({ error: 'agent not found' })
  const route = resolveRpc('send-text', agent)
  if (route.via === 'none') return res.status(route.code).json({ error: route.error })
  try {
    const result = await sendDaemonDurable(route.machine_id, 'send-text', { agent_id: agent.id, text, enter: enter !== false })
    res.json(result || { ok: true })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

app.post('/api/send-key', requireRead, async (req, res) => {
  const { agent: agentQuery, key } = req.body || {}
  if (!agentQuery || !key) return res.status(400).json({ error: 'Missing agent or key' })
  if (!fleetStore) return res.status(503).json({ error: 'Fleet not initialized' })
  const agent = await fleetStore.findAgent(agentQuery)
  if (!agent) return res.status(404).json({ error: 'agent not found' })
  const route = resolveRpc('send-key', agent)
  if (route.via === 'none') return res.status(route.code).json({ error: route.error })
  try {
    const result = await sendDaemonDurable(route.machine_id, 'send-key', { agent_id: agent.id, key })
    res.json(result || { ok: true })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

app.post('/api/interrupt', requireRead, async (req, res) => {
  const { agent: agentQuery } = req.body || {}
  if (!agentQuery) return res.status(400).json({ error: 'Missing agent' })
  if (!fleetStore) return res.status(503).json({ error: 'Fleet not initialized' })
  const agent = await fleetStore.findAgent(agentQuery)
  if (!agent) return res.status(404).json({ error: 'agent not found' })
  const route = resolveRpc('interrupt', agent)
  if (route.via === 'none') return res.status(route.code).json({ error: route.error })
  try {
    const result = await sendDaemonDurable(route.machine_id, 'interrupt', { agent_id: agent.id })
    // Only emit the interrupt card when the agent actually halted. A soft promote
    // also produces a "[Request interrupted by user]" marker but the agent resumes;
    // `stopped` is what tells a real hard interrupt (card) from a soft one (no card).
    if (result?.stopped) {
      const interruptEvent = { type: 'interrupt', from: SERVER_OWNER_ID, to: agent.id, text: `Interrupted ${agent.friendly_name || agent.id}` }
      await fleetStore.share(interruptEvent)
    }
    broadcastState(agent)
    res.json({ ok: true, agent: agent.friendly_name || agent.id, ...result })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// Soft interrupt: promote a queued message above the spinner without stopping
// the agent. The daemon only acts if there's queued content; otherwise it's a
// no-op (we must NOT send an escape that would hard-interrupt). The result
// ({ promoted, reason }) is returned so the client can render a CONFIRMED card —
// no optimistic event is emitted here.
app.post('/api/soft-interrupt', requireRead, async (req, res) => {
  const { agent: agentQuery } = req.body || {}
  if (!agentQuery) return res.status(400).json({ error: 'Missing agent' })
  if (!fleetStore) return res.status(503).json({ error: 'Fleet not initialized' })
  const agent = await fleetStore.findAgent(agentQuery)
  if (!agent) return res.status(404).json({ error: 'agent not found' })
  const route = resolveRpc('soft-interrupt', agent)
  if (route.via === 'none') return res.status(route.code).json({ error: route.error })
  try {
    const result = await sendDaemonDurable(route.machine_id, 'soft-interrupt', { agent_id: agent.id })
    res.json({ ok: true, agent: agent.friendly_name || agent.id, ...result })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// With no daemon behind an agent there is no process the server can signal,
// and retiring the identity is the whole kill: delivery stops and the next
// login is refused. Whatever runs elsewhere -- a cloud session -- is not
// ended by this, and the result says so rather than claiming it was.
function cancelKilledAgentStartup(agentId, requestedBy = null) {
  return cancelStartupWaiters({
    mailboxLibrarian,
    spawnLibrarian,
    record: (entry, status, detail) => deliverSpawnMailboxCompletion(entry, status, detail),
  }, agentId, { requestedBy })
}

async function killSession(agent) {
  const { seat, error, noDaemon } = await agentRouteOrError(agent)
  if (seat) return { seat, result: await sendDaemonDurable(seat.daemon_key, 'kill-session', terminalRpcPayload(agent, seat)) }
  if (!noDaemon) throw new Error(error)
  return { seat: null, result: { no_process_signalled: error } }
}

app.post('/api/kill-session', requireRead, async (req, res) => {
  const { agent: agentQuery } = req.body || {}
  if (!agentQuery) return res.status(400).json({ error: 'Missing agent' })
  if (!fleetStore) return res.status(503).json({ error: 'Fleet not initialized' })
  const agent = await fleetStore.findAgent(agentQuery)
  if (!agent) return res.status(404).json({ error: 'agent not found' })
  try {
    const { seat, result } = await killSession(agent)
    if (result?.terminal_unresolved) {
      throw new Error(`${seat.daemon_key} has no terminal binding for ${agent.friendly_name || agent.id}; nothing was killed or retired: ${result.reason}`)
    }
    cancelKilledAgentStartup(agent.id)
    await markAgentDeadAndRetire(agent.id, 'kill-session')
    const killEvent = { type: 'kill-session', from: SERVER_OWNER_ID, to: agent.id, text: `Killed ${agent.friendly_name || agent.id}` }
    await fleetStore.share(killEvent)
    broadcastState(agent.id)
    res.json({ ok: true, agent: agent.friendly_name || agent.id, ...result })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

app.post('/api/plan-mode-respond', requireRead, async (req, res) => {
  const { agent: agentQuery, response } = req.body || {}
  if (!agentQuery) return res.status(400).json({ error: 'Missing agent' })
  if (!fleetStore) return res.status(503).json({ error: 'Fleet not initialized' })
  const agent = await fleetStore.findAgent(agentQuery)
  if (!agent) return res.status(404).json({ error: 'agent not found' })
  if (!isPlanModeResponse(response)) return res.status(400).json({ error: 'response must be approve, supervised, or reject' })
  const seat = await agentRouteOrHttpError(res, agent)
  if (!seat) return
  try {
    const result = await sendDaemonDurable(seat.daemon_key, 'send-text', terminalRpcPayload(agent, seat, { text: planModeResponseKey(response), enter: false }))
    await fleetStore.updateAgentMeta?.(agent.id, { permission_mode: null, inPlanMode: false, planModeType: null })
    const pending = pendingPlanApprovals.get(agent.id)
    if (pending?.eventId) {
      const now = new Date().toISOString()
      const patch = response === 'reject' ? { rejectedAt: now } : { approvedAt: now, mode: response }
      try {
        await fleetStore.updateEventMetadata(pending.eventId, patch)
        broadcastEvent('event-update', { id: pending.eventId, metadata_patch: patch })
      } catch (e) { console.warn(`[server] failed to update plan approval event: ${e.message}`) }
      pendingPlanApprovals.delete(agent.id)
    }
    broadcastState(agent.id)
    res.json(result || { ok: true })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

installReviewedActionRoutes(app, {
  getStore: () => fleetStore, ownerId: SERVER_OWNER_ID,
  projectUpdate: async event => {
    const [resolved] = await fleetStore.resolveChatRows([event], { serverOwnerId: SERVER_OWNER_ID, serverOwnerName: SERVER_OWNER_NAME })
    if (resolved) await pushFilteredEvent(resolved, { updateOnly: true })
  },
})

installLegacyPromptResponseRoute(app, () => fleetStore, broadcastEvent)

// ---------- Doc asset serving ----------
// Serves from server/projects/{name}/output/ at /docs/{name}/*

// A project rename (project-rename-operation.mjs). Registered before the
// former-name routes below, so the same request run again, after the server
// has moved and the old name is a former name, reaches it and finishes.
const renameProjectOperation = createProjectRenameOperation({
  projectsDir: PROJECTS_DIR,
  storeRoot: configuredArtifactStoreRoot() || PROJECTS_DIR,
  bindingsFor: name => sourceBindingsForProject(name),
  daemonVersion: daemonKey => daemonConnections.has(daemonKey) ? (daemonConnections.get(daemonKey)._version || 'unknown') : null,
  sendDaemon: (daemonKey, operation, params) => sendDaemonEphemeral(daemonKey, operation, params, { timeoutMs: 120000 }),
  readRegistry: readSourceBindingRegistry,
  writeRegistry: registry => { writeSourceBindingRegistry(registry); broadcastEvent('projects-updated', {}) },
  primaryBook: () => configuredPrimaryBook(),
  activeBuilds: name => buildQueueDatabase().prepare("SELECT revision, state FROM build_submissions WHERE project = ? AND state IN ('pending', 'running') ORDER BY id").all(name),
  withLocks: (from, to, fn) => {
    const [first, second] = [from, to].sort()
    return serializeProjectStoreOperation(first, () => serializeProjectStoreOperation(second, () =>
      serializedPublication(from, () => serializedPublication(to, () => withBuildAdmissionsHeld(async () => {
        await sourceRoomDaemon.closeProject(from)
        const result = await withRoomDisposed(`doc-${from}`, fn)
        allowCreatedProjectRoom(`doc-${to}`)
        return result
      })))))
  },
  databases: () => ({ queue: buildQueueDatabase(), classroom: classroomStore.db }),
  renameFleet: (from, to) => fleetStore.renameProjectReferences(from, to),
  renameProjectFiles,
  renameSourceRoom: async (dir, from, to) => {
    const manager = createGitSyncManager({
      bindingsFile: join(dir, '.source-room', 'git-bindings.json'),
      daemonId: sourceRoomDaemonKey(to),
      server: localServerBaseUrl(),
      remoteUrlFor: name => new URL(`/git/${encodeURIComponent(name)}`, localServerBaseUrl()),
      log: console,
    })
    try { return await manager.renameProjectName(from, to) } finally { await manager.closeAll() }
  },
  listProjects,
  emit: (event, payload) => { emitGlobalEvent(event, payload); broadcastEvent(event, payload) },
})
app.post('/api/projects/:name/rename', requireOperatorWrite, express.json(), async (req, res) => {
  const from = docsProjectName(req.params.name)
  const to = req.body?.newName
  if (typeof to !== 'string' || !to) return res.status(400).json({ error: 'newName is required' })
  try {
    res.json({ ok: true, ...await renameProjectOperation({ from, to }) })
  } catch (error) {
    res.status(409).json({ ok: false, error: error.message, resumable: error.resumable === true, ...(error.phase ? { phase: error.phase, report: error.report } : {}) })
  }
})

// An operator posts the item they are viewing to the class site (routes/course-site-post.mjs).
installCourseSitePostRoutes(app, {
  requireOperatorWrite,
  projectName: name => docsProjectName(name),
  bindingsFor: name => sourceBindingsForProject(name),
  isConnected: daemonKey => daemonConnections.has(daemonKey),
  sendDaemon: (daemonKey, operation, params) => sendDaemonEphemeral(daemonKey, operation, params, { timeoutMs: 30000 }),
})

// Every /docs HTML page assembled per request goes out gzipped (gzip-html-responses.mjs).
app.use('/docs', gzipHtmlResponses)

// A renamed project's former name: reads redirect to the current name,
// writes are refused naming it (former-name-routes.mjs).
for (const mount of ['/docs', '/static', '/api/projects', '/api/ref-commit']) {
  app.use(mount, createFormerNameRoutes({
    mount,
    projectExists: name => fs.promises.access(join(PROJECTS_DIR, name, 'project.json')).then(() => true, () => false),
    resolveProjectName,
    authorize: requireRead,
  }))
}
app.use('/docs', canonicalizeDocsRequest)
app.use('/docs', serveReceivedClassroomSubmission)
restrictCourseContent(app, { serveCourseContent, store: classroomStore, projectsDir: PROJECTS_DIR })
app.use('/docs', createClassroomOutputAssetGate({
  store: classroomStore, projectsDir: PROJECTS_DIR, resolvePrincipal: classroomPrincipal,
}))

async function docPathExists(path) {
  try {
    await fs.promises.access(path)
    return true
  } catch {
    return false
  }
}

/**
 * The Markdown column the `/docs/<name>/<page>.html` route renders on request
 * for this page, or null. Markdown-format projects: main file + parts. Any
 * other format: its Markdown PARTS still render through the same renderer --
 * the parent project's own format only owns its own main document.
 *
 * Falling through to the project source is what keeps a linked document
 * reachable now that it is no longer one of this document's pages. "Is this a
 * page of the open document" and "can this project render this markdown file"
 * are different questions; only the first one is a page list, and answering
 * both from it is what made linked files chapters.
 */
async function lazyMarkdownColumnForPage(name, project, filePath, markImported = () => {}) {
  const { listLazyMarkdownColumns, markdownDocumentColumnForOutputFile } = await import('./lib/document-columns.mjs')
  const srcDir = join(PROJECTS_DIR, name, 'source')
  markImported()
  const columns = await listLazyMarkdownColumns(name, { project, srcDir, outputFile: filePath })
  return columns.find(c => c.file === filePath)
    || (owningFormat(project) === 'markdown'
      ? await markdownDocumentColumnForOutputFile(name, filePath, { srcDir })
      : null)
}

/**
 * Whether a chat link into `/docs/<project>/...` reaches something for its
 * reader, decided the way the `/docs` route below serves it: a page is built
 * when the route renders it as a lazy Markdown column or finds it in the
 * project's output. An unbuilt page is still a place when the link names a
 * source line (`#L…`) of a source file the project holds -- a LaTeX page has
 * no `.html`, and its line link opens through the source. A past build's page
 * reaches its reader when that version holds the document.
 *
 * True when the link reaches no page and no place; false when it reaches
 * its reader or is not a page link this check judges.
 */
async function unreachableDocsLink(link) {
  const { project: name, filePath, fragment } = link
  if (filePath.startsWith('history/')) {
    const quarto = filePath.match(/^history\/shadow-([a-f0-9]{7,40})\/quarto\/(.+\.html)$/)
    if (!quarto) return false
    try {
      if (await docPathExists(join(PROJECTS_DIR, name, filePath))) return false
      const { historicalDocumentForPage } = await import('./lib/historical-page.mjs')
      return !await historicalDocumentForPage(name, quarto[1], quarto[2])
    } catch (e) {
      // A question that could not be answered is not a reason to refuse a send.
      console.warn(`[chat docs-link] history lookup failed for ${name}/${filePath}, accepting: ${e?.message || e}`)
      return false
    }
  }
  // The app route presents the same page inside the workspace.
  const page = filePath === 'app' ? '' : filePath.startsWith('app/') ? filePath.slice('app/'.length) : filePath
  const servedPage = page === '' || page.endsWith('/') ? `${page}index.html` : page
  if (!servedPage.endsWith('.html') || servedPage === '_combined.html') return false
  const project = await readProject(name).catch(() => null)
  if (project && await lazyMarkdownColumnForPage(name, project, servedPage).catch(() => null)) return false
  if (await resolvePublishedAssetPath(join(PROJECTS_DIR, name, 'output'), servedPage).catch(() => null)) return false
  const place = project && fragment ? parseDocPlaceFragment(fragment) : null
  if (place?.kind !== 'line') return true
  const sourceRoot = join(PROJECTS_DIR, name, 'source')
  if (place.file) {
    const contained = resolveContainedPath(sourceRoot, place.file)
    return !(contained && await docPathExists(contained))
  }
  const stem = servedPage.replace(/\.html$/i, '')
  const entries = await fs.promises.readdir(join(sourceRoot, dirname(stem)), { withFileTypes: true }).catch(() => [])
  return !entries.some(entry => entry.isFile() && entry.name.replace(/\.[^.]+$/, '') === basename(stem))
}

/**
 * Where this reader's own handed-in work lives, for the homework page they are
 * reading — or '' when that is not a thing they may have.
 *
 * Empty for everyone except the student themselves, and only once the work has
 * been returned to them: before that there is nothing of theirs to put beside a
 * solution. An instructor reading the book gets nothing here either; marking is
 * a different surface.
 */
async function ownWorkUrlFor(req, filePath) {
  const principal = classroomPrincipal(req, classroomStore)
  if (principal?.role !== 'student') return ''
  const bookPageFile = filePath.startsWith('_book/') ? filePath.slice('_book/'.length) : filePath
  const assignment = classroomStore.assignmentForBookPage(bookPageFile, principal.courseId)
  if (!assignment) return ''
  const submission = classroomStore.getSubmission(assignment.id, principal.studentId)
  if (submission?.gradingStatus !== 'returned' || !submission.contentRef) return ''
  // Their submission is its own rendered document; take its first page the same
  // way their own work surface does, rather than assuming it is named like the
  // chapter they are reading.
  let page
  try {
    const pageInfoPath = join(PROJECTS_DIR, submission.contentRef, 'output', 'page-info.json')
    page = JSON.parse(await fs.promises.readFile(pageInfoPath, 'utf8'))[0]?.file
  } catch { return '' }
  if (!page) return ''
  // A browser fetch inside the iframe carries no header, so the enrolment token
  // rides the URL exactly as it does on the page this script was injected into.
  const token = req.query?.classroomToken
  const query = typeof token === 'string' && token ? `?classroomToken=${encodeURIComponent(token)}` : ''
  return `/docs/${encodeURIComponent(submission.contentRef)}/${page}${query}`
}

/**
 * The file to read for a homework page, when the reader is entitled to see the
 * solutions rendering of it instead — or null to serve what was asked for.
 *
 * The decision is `solutionsVariantFileFor`; this is the file reading it
 * drives. The requested page keeps its own title, its own place in the TOC and
 * its own prev/next, because it is the same chapter either way: only the body
 * changes.
 */
async function solutionsVariantPathFor(req, servedFilePath, outputRoot) {
  if (!classroomStore) return null
  // Asked before the page-info read so the static site does not pay for a
  // decision it can never receive. `solutionsVariantFileFor` refuses it too;
  // that copy is the rule, this one is the cost.
  if (isPublishedStaticPage(servedFilePath)) return null
  let pageInfo
  try {
    pageInfo = JSON.parse(await fs.promises.readFile(join(outputRoot, 'page-info.json'), 'utf8'))
  } catch { return null }

  const solutionsFile = solutionsVariantFileFor({
    store: classroomStore,
    principal: classroomPrincipal(req, classroomStore),
    pageInfo,
    servedFilePath,
    isStaticPage: isPublishedStaticPage(servedFilePath),
  })
  if (!solutionsFile) return null

  let solutionsPath
  try {
    solutionsPath = resolveContainedPath(outputRoot, solutionsFile)
  } catch { return null }
  return await docPathExists(solutionsPath) ? solutionsPath : null
}

/**
 * A source Part's window: another project's document, served inside this
 * project at `sources/<partId>.html`. Every request asks the SOURCE project's
 * own /docs gates (the classroom reader, document access and solution gates,
 * for the page the source serves that path as), then reads the source's
 * accepted head. A refusal answers as those gates answer; a missing project or
 * path answers with its reason. Neither carries any content, and nothing is
 * cached here or in the browser.
 */
async function serveSourcePart(req, res, name, column) {
  const { project: source, path } = column.storage
  res.set('Cache-Control', 'no-store')
  const refuse = (status, reason) => res.status(status).type('html').send(sourcePartNotice(column, reason))
  const sourceRecord = await readProject(source)
  if (!sourceRecord) return refuse(404, `The source project “${source}” no longer exists.`)
  // The page the source itself serves this path as: a Markdown project's
  // main document is its index.html.
  const { markdownColumnFileForSource } = await import('./lib/document-columns.mjs')
  const page = markdownColumnFileForSource(path, { defaultColumn: sourceRecord.format === 'markdown' && sourceRecord.mainFile === path })
  const solutionPages = await classroomSolutionOutputPages(req, source, page)
  const reader = await new Promise(resolve => {
    requireClassroomDocumentReader(req, res, error => resolve(error || null), source, { solutionPages })
    if (res.headersSent) resolve('sent')
  })
  if (reader) return reader === 'sent' ? undefined : refuse(403, `Reading ${source} is not permitted: ${reader.message || reader}`)
  const gated = await runDocsAccessCheck(req, res, source)
  if (gated) return gated === 'sent' ? undefined : refuse(403, `Reading ${source} is not permitted: ${gated.message || gated}`)
  if (await runSolutionPageAccessCheck(req, res, source, page)) return undefined
  const git = await (await sourceLifecycleStore(source)).gitRepository()
  const head = await git.head(source)
  const bytes = head ? (await git.readRevisionFiles(head, [path])).get(path) : null
  if (!bytes) return refuse(404, `${path} is no longer in ${source}${head ? ` at ${head.slice(0, 9)}` : ''}.`)
  const text = bytes.toString('utf8')
  let html
  if (column.format === 'lean') {
    const { renderLeanDocumentHtml } = await import('./lib/lean-source-page.mjs')
    html = renderLeanDocumentHtml({ source: text, title: column.title })
  } else {
    const { renderMarkdownColumnHtml } = await import('./lib/build-markdown.mjs')
    html = renderMarkdownColumnHtml({ sourceBytes: bytes, title: column.title, projectName: source, sourceFile: path, mainFile: null,
      partId: column.id, sourceProject: source, sourceRevision: head })
  }
  const workspace = Boolean(resolveIdentity(extractToken(req)))
  html = html.replace(/<body\b[^>]*>/, tag => tag + sourcePartHeader(column, head, page, { workspace }))
  return res.type('html').send(injectBridge(html, `/docs/${name}/`))
}

function sourcePartNotice(column, reason) {
  const { project: source, path } = column.storage
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${escapeSourcePartText(column.title)}</title></head>`
    + `<body style="font:14px/1.5 -apple-system,sans-serif;color:#555;padding:48px 40px"><div class="tlda-source-window-unavailable" data-tlda-source-project="${escapeSourcePartText(source)}" data-tlda-source-path="${escapeSourcePartText(path)}">`
    + `<p><b>${escapeSourcePartText(path)}</b> from ${escapeSourcePartText(source)} is unavailable.</p><p>${escapeSourcePartText(reason)}</p></div></body></html>`
}

async function runDocsAccessCheck(req, res, name) {
  req.params = { ...(req.params || {}), name }
  return await new Promise(resolve => {
    requireClassroomDocumentAccess(req, res, error => resolve(error || null))
    if (res.headersSent) resolve('sent')
  })
}

/**
 * Refuse a solution page to a reader not entitled to it.
 *
 * A page is a solution page by its declared variant or source, by its name,
 * or -- for a homework or exam handout -- by a solution block in its HTML, so
 * a page missing from `page-info.json` or an old render under `history/`
 * still answers. Where no assignment claims the project, a classroom server
 * (one with any course) and any student token fail closed: only an
 * instructor reads it. An authoring server with no course and no student
 * reader serves its author as before. `diskPath` is the file actually served
 * when it is not `output/<filePath>` (a historical render).
 */
async function runSolutionPageAccessCheck(req, res, name, filePath, options = {}) {
  const { refused, principal } = await solutionPageAccessDecision(req, name, filePath, options)
  if (!refused) return null
  logClassroomRefusal(req, principal, `${name}/${filePath}`)
  res.status(403).json({ error: 'Classroom solution access requires instructor access or a submitted assignment' })
  return 'sent'
}

/** The gate's decision without the response: `{ refused, principal }`. */
async function solutionPageAccessDecision(req, name, filePath, { diskPath = null } = {}) {
  const principal = classroomPrincipal(req, classroomStore)
  const allowed = { refused: false, principal }
  if (!/\.html?$/i.test(filePath)) return allowed
  const assignments = classroomStore.assignmentsForSolutionBearingDoc(name)
  if (assignments.length === 0 && !solutionGateFailsClosed({ store: classroomStore, principal })) return allowed

  let pageInfo = null
  try {
    pageInfo = JSON.parse(await fs.promises.readFile(join(PROJECTS_DIR, name, 'output', 'page-info.json'), 'utf8'))
  } catch { /* no page list: the name and the HTML still answer */ }
  const page = Array.isArray(pageInfo) ? pageInfo.find(entry => entry?.file === filePath) || null : null
  let html = null
  if (!isSolutionPage({ file: filePath, page }) && isHomeworkHandoutPage(filePath)) {
    try {
      html = await fs.promises.readFile(diskPath || resolveContainedPath(join(PROJECTS_DIR, name, 'output'), filePath), 'utf8')
    } catch { /* not on disk yet: nothing to read a leak from */ }
  }
  if (!isSolutionPage({ file: filePath, page, html })) return allowed

  if (assignments.length === 0) {
    if (mayReadUnregisteredSolutions({ store: classroomStore, principal })) return allowed
  } else {
    const sourceFile = String(page?.source?.file || '')
    const bookPageFile = sourceFile
      ? sourceFile.replace(/\.solutions\.qmd$/i, '.html').replace(/\.qmd$/i, '.html')
      : filePath.replace(/(?:-|\.)solutions(\.html?)$/i, '$1')
    const assignment = assignments.find(candidate => candidate.bookPageFile === bookPageFile)
      || (assignments.length === 1 ? assignments[0] : null)
    if (assignment && classroomStore.maySeeSolutionsFor(assignment, principal)) return allowed
  }
  return { refused: true, principal }
}

if (serveCourseContent) app.get('/docs/manifest.json', requireRead, async (req, res) => {
  const manifest = await generateManifest()
  // The manifest is built by walking the projects directory, so it names every
  // submission on the box. Measured with the shared class read token while the
  // same token was already being refused the documents themselves: three
  // submissions, each keyed by the student's login. A name is student
  // information here on its own.
  const store = app.locals.classroomStore
  if (!store) return res.json(manifest)
  const principal = (app.locals.resolveClassroomPrincipal || classroomPrincipal)(req, store)
  const documents = {}
  for (const [name, document] of Object.entries(manifest.documents || {})) {
    const access = store.documentAccess(name, principal)
    if (!access.submission || access.allowed) documents[name] = document
  }
  res.json({ ...manifest, documents })
})

/**
 * The project name out of a `/docs/<name>/…` path.
 *
 * `req.path` is NOT url-decoded, so a name the client percent-encoded arrives
 * here still encoded and never matches the directory on disk. A classroom
 * submission is the case that made this visible: a student id is
 * `<course>:<login>`, so the project is `submission-<assignment>-<course>:<login>`,
 * `ProblemMarking` asks for it through `encodeURIComponent`, and the `%3A`
 * 404s — while the same request with a bare `:` is served. Marking therefore
 * showed "has not finished rendering" for every student who actually
 * registered, against a document that had rendered fine. The demo fixtures are
 * `d-ada`/`d-bo`, which carry no colon and so never showed it.
 *
 * Malformed input falls back to the raw segment: `decodeURIComponent` throws on
 * a lone `%`, and a 404 for a name nobody has is better than a 500.
 *
 * **Decoding is what makes path containment this function's problem.** Before
 * it, `parts[0]` came from a `split('/')` and could not hold a separator. After
 * it, `%2F` is a `/` and `%2E%2E` is `..`, and the result is handed to
 * `join(PROJECTS_DIR, name, …)` — so a decoded name carrying either would walk
 * out of the projects directory. A segment that decodes into a path is not a
 * project name; the raw segment goes back, matches nothing, and 404s.
 */
function docsProjectName(segment) {
  let decoded
  try {
    decoded = decodeURIComponent(segment)
  } catch {
    return segment
  }
  // A separator cannot appear in a name, and `.`/`..` are not names — the
  // separator test alone would let `..` through, since it holds neither.
  if (/[/\\]/.test(decoded) || decoded === '.' || decoded === '..') return segment
  return decoded
}

/**
 * The static analog of whatever you are looking at: `/static/<project>/<source path>`.
 *
 * The canvas and this page are not two renders kept in step. `/docs` serves the
 * build's own output directory, so they are the SAME BYTES from the SAME RUN and
 * cannot drift. What was missing was only a predictable way in, keyed on the path
 * an author thinks in — `lectures/chapter-sampling-with-replacement.qmd` — rather
 * than on the rendered path the build happens to choose.
 *
 * THIS IS A FALLBACK FOR THE APP BEING BROKEN, which is the only reason it exists:
 * "I designed for the app to fucking break. Cause all the evidence is that it does
 * fucking break." So it must not reach into anything the canvas needs. It reads one
 * JSON file off disk and redirects into plain file serving: no bundle, no viewer, no
 * room, no sync. A flip implemented inside the thing that breaks is not a fallback.
 *
 * It redirects rather than serving the bytes itself for a mechanical reason as well
 * as a reuse one: a rendered page references its assets relative to its own
 * directory (`<page>_files/libs/...`), so serving those bytes under a `/static/`
 * prefix would leave every stylesheet and script resolving against the wrong
 * directory. The redirect lands the reader on the real path, where they already work.
 */
if (serveCourseContent) app.get('/static/:project{/*sourcePath}', requireRead, async (req, res) => {
  const name = docsProjectName(req.params.project)
  // Both params are read BEFORE the access check, which reassigns `req.params`
  // to carry the name the `/docs` gate expects. It spreads the old value, so
  // this survives either way — but a route that depends on that is one refactor
  // away from silently losing its path.
  const target = (req.params.sourcePath || []).join('/')
  const gated = await runDocsAccessCheck(req, res, name)
  // Same gate as `/docs`, applied BEFORE the redirect rather than after it: the
  // redirect target names a rendered file, and for a gated project that filename
  // is itself something the reader may not have.
  if (gated) return gated === 'sent' ? undefined : res.status(404).json({ error: 'Not found' })

  const pageInfoPath = join(PROJECTS_DIR, name, 'output', 'page-info.json')
  if (!await docPathExists(pageInfoPath)) {
    return res.status(404).json({ error: 'No rendered output for this project yet' })
  }
  let pageInfo
  try {
    pageInfo = JSON.parse(await fs.promises.readFile(pageInfoPath, 'utf8'))
  } catch (e) {
    return res.status(500).json({ error: 'Could not read rendered page list', detail: e.message })
  }
  if (!Array.isArray(pageInfo) || pageInfo.length === 0) {
    return res.status(404).json({ error: 'No rendered pages for this project' })
  }

  const wanted = target.replace(/\\/g, '/').replace(/^\.?\/+/, '').replace(/\.qmd$/i, '')
  // No source path means the book's front door, which is the first page the build
  // recorded — the same order the manifest publishes the book in.
  const entry = wanted === ''
    ? pageInfo[0]
    : pageInfo.find((page) => {
      const source = String(page?.source?.file || '').replace(/\\/g, '/').replace(/^\.?\/+/, '')
      // Match the source the author names, with or without its extension, and
      // accept the rendered path too so a link copied out of the app still works.
      return source === wanted
        || source.replace(/\.[^./]+$/, '') === wanted
        || String(page?.file || '') === target
    })

  if (!entry?.file) {
    return res.status(404).json({
      error: `No rendered page for "${target}" in project "${name}"`,
      // The list is small and it is the thing that makes a typo self-correcting
      // for someone whose app has just died.
      available: pageInfo.map(page => page?.source?.file).filter(Boolean),
    })
  }
  // A published course records every page as `app/book/…`, and `/docs/<project>/app/…`
  // serves the TLDA reader shell by design. The same render from the same run is
  // mirrored at `static/book/…`, so the door rewrites there — otherwise the
  // fallback for the app being broken lands on the app.
  // A solution page is refused here rather than after the redirect: the
  // redirect target names the solutions file.
  if (await runSolutionPageAccessCheck(req, res, name, String(entry.file))) return undefined
  const servedFile = String(entry.file).replace(/^app\//, 'static/')
  // The door changes which path serves the page, not which course it belongs
  // to: carry `?course=` so a classroom reader who enters here keeps the
  // classroom chrome when the page's App switch reads it back.
  const doorCourse = typeof req.query?.course === 'string' ? req.query.course : ''
  res.redirect(302, `/docs/${encodeURIComponent(name)}/${servedFile.split('/').map(encodeURIComponent).join('/')}${doorCourse ? `?course=${encodeURIComponent(doorCourse)}` : ''}`)
})

// On preview/live Fly hosts, a published course's `/app/...` address is the
// real TLDA reader. The corresponding HTML remains in the artifact because the
// reader loads it into canvas iframes; `_tldaShape` distinguishes those iframe
// requests from a person entering the app URL directly.
/**
 * Active config with same-origin store/database bases for the request's own
 * entry route. The boot config carries one absolute base, which
 * mixed-content-blocks the app when it is served through a second origin
 * (the tailscale https proxy on 8791 in front of direct http on 5191).
 * Derivation is deliberately narrow: only when the request hostname matches
 * the configured base's hostname (same machine, different scheme/port — the
 * proxy case) do the bases follow the request; anything else keeps the boot
 * config, so split deployments that serve the app away from its store are
 * untouched. resolveConfig() builds a fresh object per call, so mutating the
 * result is request-local.
 */
function configForRequest(req) {
  const cfg = resolveConfig()
  if (!serveCourseContent) cfg.classroomCourseUrl = serverRuntimeConfig.classroomCourseUrl
  try {
    const first = v => String(v || '').split(',')[0].trim()
    const host = first(req.get('x-forwarded-host')) || first(req.get('host'))
    if (!host) return cfg
    const proto = (first(req.get('x-forwarded-proto')) || (req.secure ? 'https' : 'http')).toLowerCase()
    if (proto !== 'http' && proto !== 'https') return cfg
    const reqHost = host.split(':')[0].toLowerCase()
    let cfgHost = ''
    try {
      cfgHost = new URL(cfg.store.http).hostname.toLowerCase()
    } catch {
      return cfg
    }
    if (reqHost !== cfgHost) return cfg
    const base = `${proto}://${host}`.replace(/\/+$/, '')
    const wsBase = base.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:')
    cfg.store = { http: base, ws: wsBase }
    cfg.database = { http: base, ws: wsBase }
  } catch {
    // Any surprise here must not break page serving; boot config stands.
  }
  return cfg
}

// The solution reader loads current built pages and their output assets.
// It must not gain historical reads, source files or on-demand source renders.
async function classroomSolutionOutputPages(req, name, filePath) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return []
  if (req.query?._tldaPublishRaw === '1' || filePath.startsWith('history/')
    || filePath.startsWith('static/') || filePath === '_combined.html'
    || /^([^/]+)-page-(\d+)\.svg$/.test(filePath)) return []
  const principal = classroomPrincipal(req, classroomStore)
  if (!principal) return []
  const courseAssignments = classroomStore.listAssignments(principal.courseId)
  const isHandout = courseAssignments.some(assignment => assignment.handoutDocKey === name)
  const assignments = courseAssignments
    .filter(assignment => assignment.solutionsDocKey === name && classroomStore.maySeeSolutionsFor(assignment, principal))
  if (!assignments.length && !isHandout) return []
  let handoutPages = []
  if (isHandout) {
    try {
      const pages = JSON.parse(await fs.promises.readFile(join(PROJECTS_DIR, name, 'output', 'page-info.json'), 'utf8'))
      if (!Array.isArray(pages) || !pages.length || !pages.every(page =>
        typeof page?.file === 'string' && page.file.endsWith('.html'))) return []
      handoutPages = pages.map(page => page.file)
    } catch { return [] }
  }
  const isAllowedPage = file => handoutPages.includes(file) || assignments.some(assignment =>
    assignment.bookPageFile?.replace(/^_book\//, '') === file.replace(/^(?:app|_book)\//, ''))
  const page = filePath.replace(/^app\//, '')
  const isPage = isAllowedPage(page)
  const isMetadata = filePath === 'document-manifest.json' || filePath === 'page-info.json'
  const isAsset = /\.(?:css|js|woff2?|ttf|otf|eot|png|jpe?g|gif|webp|svg|ico)$/i.test(filePath)
  if (!isPage && !isMetadata && !isAsset) return []
  try {
    const outputRoot = join(PROJECTS_DIR, name, 'output')
    const assetPath = await resolvePublishedAssetPath(outputRoot, filePath)
    if (!assetPath) return []
    if (isMetadata) {
      const bytes = await fs.promises.readFile(assetPath)
      const metadata = JSON.parse(bytes.toString('utf8'))
      const pages = Array.isArray(metadata) ? metadata : metadata.pages
      if (!Array.isArray(pages) || !pages.length) return []
      const files = pages.map(page => page?.file)
      if (!files.every(file => typeof file === 'string' && file.endsWith('.html'))) return []
      const instructorIndex = assignments.length && classroomStore.isInstructorOf(principal, principal.courseId)
      if (!instructorIndex && !files.every(isAllowedPage)) return []
      req.classroomSolutionMetadata = { filePath, bytes }
      return files
    }
    if (isPage) {
      const project = await readProject(name)
      const { listLazyMarkdownColumns, markdownDocumentColumnForOutputFile } = await import('./lib/document-columns.mjs')
      const srcDir = join(PROJECTS_DIR, name, 'source')
      const columns = await listLazyMarkdownColumns(name, { project, srcDir, outputFile: filePath })
      if (columns.some(column => column.file === filePath)) return []
      if (owningFormat(project) === 'markdown'
        && await markdownDocumentColumnForOutputFile(name, filePath, { srcDir })) return []
      return [filePath]
    }
    const pageInfo = JSON.parse(await fs.promises.readFile(join(outputRoot, 'page-info.json'), 'utf8'))
    const mainPages = [...handoutPages, ...assignments.map(assignment => assignment.bookPageFile?.replace(/^_book\//, ''))]
    for (const mainPage of mainPages) {
      if (!mainPage) continue
      for (const mainFile of [mainPage, `app/${mainPage}`, `_book/${mainPage}`]) {
        const solutionsFile = solutionsVariantFileFor({ store: classroomStore, principal, pageInfo, servedFilePath: mainFile })
        const { paths } = collectHtmlArtifactPaths(outputRoot, {
          mainFiles: solutionsFile ? [mainFile, solutionsFile] : [mainFile], followHtmlLinks: false,
        })
        if (paths.includes(path.relative(outputRoot, assetPath).split(path.sep).join('/'))) return [mainFile]
      }
    }
    return []
  } catch {
    return []
  }
}

app.get('/docs/:project/app{/*coursePath}', async (req, res, next) => {
  if (req.classroomPrivateEmbeddedHtml) return next('route')
  // Person admission is only for the assignment's actual solution door.
  // A rendered iframe continues through the same person gate as its assets;
  // raw publishing and unrelated project routes retain operator admission.
  const course = typeof req.query?.course === 'string' ? req.query.course : ''
  const name = docsProjectName(req.params.project)
  const page = (req.params.coursePath || []).join('/')
  const isShell = req.query?._tldaShape == null && req.query?._tldaPublishRaw !== '1'
    && (!req.params.coursePath?.length || req.path.endsWith('/') || req.path.endsWith('.html'))
  if (!isShell) {
    const solutionPages = req.classroomPrivateOutputPages || await classroomSolutionOutputPages(req, name, `app/${page}`)
    if (solutionPages.length) {
      return requireClassroomDocumentReader(req, res, next, name, { solutionPages })
    }
    return requireRead(req, res, next)
  }
  if (!course) return requireRead(req, res, next)
  const assignment = classroomStore.listAssignments(course).find(row =>
    row.solutionsDocKey === name && row.bookPageFile?.replace(/^_book\//, '') === page)
  if (!assignment) return requireRead(req, res, next)
  if (typeof req.query?.handoff === 'string' && req.query.handoff) {
    // This admits only dist/index.html. The existing frontend redeems the
    // course-bound, one-use code before mounting any document reader.
    req.classroomHandoffShell = true
    return next()
  }
  const principal = classroomPrincipal(req, classroomStore)
  if (classroomStore.maySeeSolutionsFor(assignment, principal)) return next()
  return requireRead(req, res, next)
}, async (req, res, next) => {
  if (req.query?._tldaShape != null) return next()
  if (req.params.coursePath?.length && !req.path.endsWith('/') && !req.path.endsWith('.html')) return next()
  const name = docsProjectName(req.params.project)
  if (!req.classroomHandoffShell) {
    const gated = await runDocsAccessCheck(req, res, name)
    if (gated) return gated === 'sent' ? undefined : next(gated)

    // Publish carries the canvas bytes themselves, so it asks for them raw;
    // the shell below would stage the application in place of the page. Raw
    // is not a way around the solution gate.
    if (req.query?._tldaPublishRaw === '1' && (req.path.endsWith('.html') || req.path.endsWith('/'))) {
      const served = ['app', ...(req.params.coursePath || []).filter(Boolean)].join('/')
      if (await runSolutionPageAccessCheck(req, res, name, req.path.endsWith('/') ? `${served}/index.html` : served)) return
    }
    if (await servePublishRawApp(req, res, { outputRoot: join(PROJECTS_DIR, name, 'output') })) return
  }

  const indexPath = join(__dirname, '..', 'dist', 'index.html')
  if (!existsSync(indexPath)) return res.status(404).send('Viewer not built. Run: npm run build')
  // A course-marked project entry reads the store's own document APIs.
  // Bare entries retain the deployment's document mode and presentation.
  const cfg = configForRequest(req)
  if (typeof req.query?.course === 'string' && req.query.course) cfg.pages = 'store'
  const cfgScript = `<script>window.__TLDA_CONFIG__=${JSON.stringify(cfg)}</script>`
  const rawHtml = readFileSync(indexPath, 'utf8').replace(/\s*<script>window\.__TLDA_CONFIG__=.*?<\/script>\s*/gs, '\n')
  const html = rawHtml.includes('<script type="module"')
    ? rawHtml.replace('<script type="module"', `${cfgScript}\n    <script type="module"`)
    : rawHtml.replace('</head>', `${cfgScript}\n</head>`)
  res.set('Cache-Control', 'no-cache')
  res.set('Document-Policy', 'js-profiling')
  res.type('html').send(markAppReaderShell(html, cfg.pages, cfg.pages === 'files' ? cfg.basePath || '/' : cfg.store.http, [cfg]))
})

// The `static/` tree is the published site — the bytes GitHub Pages will serve,
// previewed for when there is no canvas. `app/` exists to be loaded into the
// canvas, and every serve-time injector below assumes that canvas parent: the
// html bridge strips Quarto nav, hides the first h1, kills every link's default
// navigation and posts to a parent that is not there; the slides bridge disables
// Reveal's own keyboard/controls/touch/wheel; the serve-time title card and its
// prev/next footer post `tlda-navigate` nowhere. gh.io has none of that, so the
// preview must have none of it either. The one addition is the App/Static
// switch requested for these route families; it is a plain link and carries
// none of the canvas bridge behavior. A splice into the
// served bundle is what killed the Bootstrap deck (first-`</body>` splice inside
// the RevealNotes template string; `df9d4f9db` moved it to the last, removing
// the instance but not the class). So `static/` pages go out as the build wrote
// them: no bridge and no title.
const isPublishedStaticPage = (servedFilePath) => servedFilePath.startsWith('static/')

async function sendPublishedStaticPage(req, res, projectPath, project, servedFilePath) {
  if (req.query?._tldaPublishRaw === '1') return sendArtifactFile(res, projectPath)
  const location = servedFilePath.slice('static/'.length)
  // A serve-time switch knows the request it answers: carry `?course=` so a
  // classroom reader who flips to the app keeps the classroom chrome. Course
  // only — never a classroom token, which is a capability and must not ride
  // a link. (Baked preview/published links cannot know it; their files-mode
  // target mounts the classroom chrome unconditionally.)
  const switchCourse = typeof req.query?.course === 'string' ? req.query.course : ''
  const href = `/docs/${encodeURIComponent(project)}/app/${location.split('/').map(encodeURIComponent).join('/')}${switchCourse ? `?course=${encodeURIComponent(switchCourse)}` : ''}`
  const html = await fs.promises.readFile(projectPath, 'utf8')
  return res.type('html').send(injectPresentationSwitch(html, href, 'App', { appReaderMode: 'store' }))
}

// Serve sub-resources of html-format projects without auth (CSS, JS, fonts from site_libs)
// These are Quarto framework files loaded by iframes that can't pass auth headers
app.use('/docs', async (req, res, next) => {
  const parts = req.path.slice(1).split('/')
  if (parts.length < 3) return next() // need at least /name/site_libs/...
  const name = docsProjectName(parts[0])
  const filePath = req.docsAsset?.filePath || parts.slice(1).join('/')
  if (filePath.endsWith('/')) return next()
  // Skip auth for non-HTML sub-resources in html-format projects
  // (CSS, JS, fonts, figures — loaded by iframes that can't pass auth headers)
  if (!filePath.endsWith('.html')) {
    try {
      const project = await readProject(name)
      if (owningFormat(project) === 'html') {
        const access = classroomStore.documentAccess(name, null)
        if (access.restricted) {
          return requireClassroomDocumentReader(req, res, async error => {
            if (error) return next(error)
            const gated = await runDocsAccessCheck(req, res, name)
            if (gated) return gated === 'sent' ? undefined : next(gated)
            let assetPath
            try {
              assetPath = await resolvePublishedAssetPath(join(PROJECTS_DIR, name, 'output'), filePath)
            } catch {
              return res.status(404).json({ error: 'Not found' })
            }
            if (assetPath) {
              res.set('Cache-Control', 'public, max-age=3600')
              return await sendArtifactFile(res, assetPath, { dotfiles: 'allow' })
            }
            next()
          }, name, { solutionPages: await classroomSolutionOutputPages(req, name, filePath) })
        }
        let assetPath
        try {
          assetPath = await resolvePublishedAssetPath(join(PROJECTS_DIR, name, 'output'), filePath)
        } catch {
          return res.status(404).json({ error: 'Not found' })
        }
        if (assetPath) {
          res.set('Cache-Control', 'public, max-age=3600')
          return await sendArtifactFile(res, assetPath, { dotfiles: 'allow' })
        }
      }
    } catch (e) { /* fall through to auth'd route */ }
  }
  next()
})

// Serve doc assets from projects output
app.use('/docs', async (req, res, next) => {
  // Exempt site_libs (Quarto static assets) from auth — loaded by iframes which can't inject Authorization headers
  if (req.docsAsset && isPublicFrameworkAsset(req.docsAsset.filePath)) return next()
  const parts = req.path.slice(1).split('/')
  const name = docsProjectName(parts[0])
  requireClassroomDocumentReader(req, res, next, name, {
    solutionPages: req.classroomPrivateOutputPages || await classroomSolutionOutputPages(req, name, req.docsAsset?.filePath || parts.slice(1).join('/')),
    metadata: Boolean(req.classroomSolutionMetadata),
  })
}, async (req, res, next) => {
  // Skip manifest (handled above)
  if (req.path === '/manifest.json') return next()

  // Extract name from /docs/{name}/rest-of-path
  const parts = req.path.slice(1).split('/')
  if (parts.length < 2) return next()
  const name = docsProjectName(parts[0])
  const filePath = req.docsAsset?.filePath || parts.slice(1).join('/')
  const gated = await runDocsAccessCheck(req, res, name)
  if (gated) return gated === 'sent' ? undefined : next(gated)
  const solutionGated = await runSolutionPageAccessCheck(req, res, name, filePath)
  if (solutionGated) return undefined
  if (req.classroomSolutionMetadata?.filePath === filePath) {
    res.set('Cache-Control', 'no-cache')
    return res.type('json').send(req.classroomSolutionMetadata.bytes)
  }
  if (filePath === '__tlda-deck-r-context') {
    const project = await readProject(name)
    const servedFile = typeof req.query?.file === 'string' ? req.query.file : ''
    const ctx = await resolveProjectDeckRContext({
      projectDir: join(PROJECTS_DIR, name),
      servedFile,
      mainFile: firstDeclaredRoot(project, 'qmd') || '',
    })
    res.set('Cache-Control', 'no-cache')
    return res.json(ctx)
  }

  // Serve derived shadow render cache:
  // /docs/{name}/history/shadow-{hash7}/<texBase>-page-N.svg
  if (filePath.startsWith('history/')) {
    if (!filePath.startsWith('history/shadow-')) {
      return res.status(404).json({ error: 'Not found' })
    }

    // An old Quarto render: history/shadow-{hash7}/quarto/<page>. The page is
    // the same document as its current self, so the classroom's solution gate
    // applies to it under its current path, and a missing render is made on
    // demand the way an old TeX page is.
    const quartoMatch = filePath.match(/^history\/shadow-([a-f0-9]{7,40})\/quarto\/(.+)$/)
    if (quartoMatch) {
      const innerGated = await runSolutionPageAccessCheck(req, res, name, quartoMatch[2], { diskPath: join(PROJECTS_DIR, name, filePath) })
      if (innerGated) return undefined
    }

    const histPath = join(PROJECTS_DIR, name, filePath)
    // An old page is served the way its current self is: with the bridge, so
    // it sizes its frame and carries the same instrumentation.
    const sendHistoricalPage = async (pagePath) => {
      const html = await fs.promises.readFile(pagePath, 'utf8')
      res.set('Cache-Control', 'public, max-age=86400')
      // Choose from this historical render, never the latest deck's metadata.
      const isDeck = /<div\b[^>]*\bclass=["'][^"']*\breveal\b[^"']*["']/i.test(html)
      const includeLibrary = req.query?._tldaLibrary === '1'
      return res.type('html').send(isDeck ? injectSlidesBridge(html, { includeLibrary }) : injectBridge(html, `/docs/${name}/`))
    }
    // A CACHED MARKDOWN PAGE IS NOT SERVED STRAIGHT FROM DISK, because the
    // file on disk may be the other renderer's: a page Quarto wrote before
    // history dispatched by renderer would otherwise be served forever, and
    // the parity repair would do nothing for exactly the versions somebody
    // had already looked at. Sending it through the dispatcher instead lets
    // the renderer-tagged marker force one re-render.
    //
    // ONLY MARKDOWN PAGES. Every other cached file skips the dispatcher and is
    // read from disk -- a Quarto page, and the non-root `.html` resources
    // Quarto stages beside it, which have no root to resolve and would 404 if
    // they were sent through the dispatcher. A cached `.html` under `quarto/`,
    // root or not, is read from disk with the bridge; any other file goes out
    // unchanged. The question asked is the live
    // one (is this a lazy Markdown column), so a Markdown part of a LaTeX
    // project is covered and a `.md` included in a Quarto build is not.
    //
    // A FAILED LOOKUP DEGRADES TO THE SHORTCUT, never to an error. The column
    // listing reads a parts manifest, and a manifest that will not parse
    // throws rather than answering; unguarded, that would turn cached history
    // pages which used to be served off disk into 500s. The live `.html`
    // route wraps the same lookup and falls through, so this does too: the
    // page is still there, and a question we could not answer about it is not
    // a reason to withhold it.
    // ONE RESOLUTION, USED TWICE. The dispatch decision below and the root
    // the renderer is handed must name the same document; resolving them
    // separately is what served one document's history under another's alias.
    let historicalDocument = null
    let cachedPageNeedsDispatch = false
    if (quartoMatch && /\.html$/i.test(quartoMatch[2])) {
      try {
        const { historicalDocumentForPage } = await import('./lib/historical-page.mjs')
        historicalDocument = await historicalDocumentForPage(name, quartoMatch[1], quartoMatch[2])
        cachedPageNeedsDispatch = historicalDocument?.renderer === 'markdown'
      } catch (e) {
        // Deliberate degrade, same as the live `.html` route: this lookup only
        // decides whether to re-render, and a page that is already on disk is
        // not withheld because the question could not be answered.
        console.warn(`[docs] history renderer lookup failed for ${name}/${quartoMatch[2]}, serving the cached page: ${e.message}`)
      }
    }
    if (!cachedPageNeedsDispatch && await docPathExists(histPath)) {
      // A cached `.html` under `quarto/` gets the bridge exactly as a freshly
      // rendered one does, non-root resources included; every other file goes
      // out unchanged.
      if (quartoMatch && /\.html$/i.test(quartoMatch[2])) return sendHistoricalPage(histPath)
      res.set('Cache-Control', 'public, max-age=86400') // snapshots are immutable
      return sendArtifactFile(res, histPath, { dotfiles: 'allow' })
    }

    // On-demand shadow page generation: history/shadow-{hash7}/<texBase>-page-N.svg.
    // texBase is required so we know which target's page to render.
    const shadowPageMatch = filePath.match(/^history\/(shadow-([a-f0-9]{7}))\/(.+)-page-(\d+)\.svg$/)
    if (shadowPageMatch) {
      const hash7 = shadowPageMatch[2]
      const texBase = shadowPageMatch[3]
      const pageNum = parseInt(shadowPageMatch[4], 10)
      try {
        const { buildShadowPage } = await import('./lib/shadow-repo.mjs')
        const svgPath = await buildShadowPage(name, hash7, pageNum, texBase)
        res.set('Cache-Control', 'public, max-age=86400')
        return await sendArtifactFile(res, svgPath, { dotfiles: 'allow' })
      } catch (e) {
        console.error(`[shadow] on-demand page failed: ${name}@${hash7} p${pageNum}: ${e.message}`)
        return res.status(404).json({ error: 'Shadow page unavailable', detail: e.message })
      }
    }

    if (quartoMatch && /\.html$/i.test(quartoMatch[2])) {
      const [, hash7, page] = quartoMatch
      let root = page
      try {
        const { ensureHistoricalPage, historicalDocumentForPage } = await import('./lib/historical-page.mjs')
        const resolved = historicalDocument || await historicalDocumentForPage(name, hash7, page)
        if (!resolved) return res.status(404).json({ error: 'Old version unavailable', detail: `no document for ${page} in version ${hash7}` })
        root = resolved.root
        const rendered = await ensureHistoricalPage(name, hash7, root, console.log, {
          resolveAgentNames: () => fleetStore.getAgentDisplayNames(),
          resolved,
        })
        // The early check ran before this render existed, so a handout's
        // markup could not be read then; read it now, before sending.
        if (await runSolutionPageAccessCheck(req, res, name, page, { diskPath: join(rendered.dir, rendered.page) })) return undefined
        return sendHistoricalPage(join(rendered.dir, rendered.page))
      } catch (e) {
        console.error(`[shadow] on-demand historical page failed: ${name}@${hash7} ${root}: ${e.message}`)
        return res.status(404).json({ error: 'Old version unavailable', detail: e.message })
      }
    }

    return res.status(404).json({ error: 'Not found' })
  }

  // Combined HTML: concatenate all chapter bodies into one page
  if (filePath === '_combined.html') {
    try {
      const outputDir = join(PROJECTS_DIR, name, 'output')
      const pageInfoPath = join(outputDir, 'page-info.json')
      const project = await readProject(name)
      if (project && await docPathExists(pageInfoPath)) {
        if (owningFormat(project) === 'html') {
          const pageInfo = JSON.parse(await fs.promises.readFile(pageInfoPath, 'utf8'))
          // Find chapter list: either from first entry's chapters field, or all entries
          const listed = pageInfo[0]?.chapters || pageInfo.map(e => ({ file: e.file, title: e.title }))
          // A combined page carries only the chapters this reader may read: a
          // solution page the gate would refuse on its own is left out here.
          const chapters = []
          for (const ch of listed) {
            if (!(await solutionPageAccessDecision(req, name, ch.file)).refused) chapters.push(ch)
          }
          if (chapters.length === 0) {
            return res.status(403).json({ error: 'Classroom solution access requires instructor access or a submitted assignment' })
          }
          // Use head from first chapter
          const firstHtml = await fs.promises.readFile(join(outputDir, chapters[0].file), 'utf8')
          const headMatch = firstHtml.match(/<head[^>]*>([\s\S]*?)<\/head>/i)
          const headContent = headMatch ? headMatch[1] : ''
          // Extract body from each chapter
          const bodies = []
          for (const ch of chapters) {
            const chapterPath = join(outputDir, ch.file)
            if (!await docPathExists(chapterPath)) continue
            const chapterHtml = await fs.promises.readFile(chapterPath, 'utf8')
            const bodyMatch = chapterHtml.match(/<body[^>]*>([\s\S]*?)<\/body>/i)
            if (bodyMatch) {
              bodies.push(`<div class="tlda-chapter" id="chapter-${bodies.length + 1}">\n${bodyMatch[1]}\n</div>`)
            }
          }
          const combined = `<!DOCTYPE html>
<html><head>${headContent}
<style>
.tlda-chapter { border-bottom: 2px solid #e5e7eb; margin-bottom: 24px; padding-bottom: 24px; }
.tlda-chapter:last-child { border-bottom: none; margin-bottom: 0; padding-bottom: 0; }
</style>
</head><body>${bodies.join('\n')}</body></html>`
          const injected = injectBridge(combined, `/docs/${name}/`)
          res.set('Cache-Control', 'no-cache')
          res.type('html').send(injected)
          return
        }
      }
    } catch (e) {
      console.error(`[docs] Error generating combined HTML for ${name}:`, e.message)
    }
    return res.status(404).json({ error: 'Not found' })
  }

  // On-demand current-column SVG: <texBase>-page-N.svg.
  // The ensure system (via buildCurrentPage) is the SINGLE staleness authority:
  // its isStale check decides whether to (re)compile the DVI and (re)render the
  // page, and returns the existing artifact untouched when it's fresh. We don't
  // recompute staleness here — a second copy of the rule could disagree with
  // isStale and serve a stale page.
  const livePageMatch = filePath.match(/^([^/]+)-page-(\d+)\.svg$/)
  if (livePageMatch) {
    const texBase = livePageMatch[1]
    const pageNum = parseInt(livePageMatch[2], 10)
    const project = await readProject(name)
    // No fallback target. A project's documents are its `targets`; inventing one
    // from a single "main file" is wrong the moment a project has more than one
    // document root, and `link` takes several.
    //
    // The old fallback named that invented target after the main file's base, so
    // a project whose targets were missing served 404 for every real page while
    // claiming the page was out of range. That is two lies in one response: the
    // page exists, and the reason is not its number.
    // A page that is already rendered is served, not rebuilt.
    //
    // Everything below this point is the LaTeX on-demand renderer: it asks
    // shadow-repo to compile a DVI and rasterise the page, because for a LaTeX
    // document the page does not exist until someone asks for it. A document
    // whose renderer is `identity` has the opposite property — its pages were
    // written once at build time and there is no source to re-render from, so
    // routing it here produced a 404 for a file sitting in `output/`.
    //
    // Measured: `paper-page-1.svg` 404 while `paper-page-1-text.json` and
    // `paper.pdf` from the SAME directory both served 200. The document built,
    // reported four pages, published a correct manifest, and could not show a
    // single one.
    //
    // `hasSourceMapping` is the same question the annotation anchor and the
    // source-map loader ask — is this a LaTeX render — so the three agree by
    // construction instead of each testing for a set of formats.
    if (!hasSourceMapping(project)) {
      const rendered = join(PROJECTS_DIR, name, 'output', `${texBase}-page-${pageNum}.svg`)
      const contained = resolveContainedPath(join(PROJECTS_DIR, name, 'output'), `${texBase}-page-${pageNum}.svg`)
      if (contained && existsSync(rendered)) {
        res.set('Cache-Control', 'no-cache')
        return sendArtifactFile(res, rendered, { dotfiles: 'allow' })
      }
    }

    // The LaTeX build's targets, and the TeX documents built beside another
    // owning format (other-documents.mjs).
    const targets = [
      ...(Array.isArray(project?.targets) ? project.targets : []),
      ...(Array.isArray(project?.otherTexTargets) ? project.otherTexTargets : []),
    ]
    if (targets.length === 0) {
      return res.status(409).json({
        error: `${name} has no build targets, so no page can be addressed. It has not built yet, or its build did not record them.`,
      })
    }
    const target = targets.find(t => t?.texBase === texBase)
    if (!target) {
      // Say which document was asked for and which exist. Getting this wrong is
      // silent otherwise: the client asks for a name the server does not have and
      // is told its page number is out of range.
      return res.status(404).json({
        error: `${name} has no document "${texBase}". Its documents are: ${targets.map(t => t?.texBase).filter(Boolean).join(', ')}.`,
      })
    }
    const pageLimit = Number(target?.pages || 0)
    if (pageNum < 1 || (pageLimit > 0 && pageNum > pageLimit)) {
      return res.status(404).json({ error: `${name}/${texBase} has ${pageLimit} pages; page ${pageNum} is out of range` })
    }
    try {
      const { buildCurrentPage } = await import('./lib/shadow-repo.mjs')
      const built = await buildCurrentPage(name, pageNum, texBase, { coldPageRender: req.query._tldaCold === '1' })
      res.set('Cache-Control', 'no-cache')
      return await sendArtifactFile(res, built, { dotfiles: 'allow' })
    } catch (e) {
      console.error(`[live] on-demand page failed: ${name}/${texBase} p${pageNum}: ${e.message}`)
      return res.status(404).json({ error: 'Page unavailable', detail: e.message })
    }
  }

  // On-demand document PDF: <texBase>.pdf, for the Download PDF control.
  //
  // Same shape as the page renderer above — match, ensure, send — because it is
  // the same situation: for a LaTeX document the PDF does not exist until
  // someone asks for it. The tlda build produces a DVI, and a draft-mode one at
  // that, so the export is its own compile (see the .pdf recipe in ensure.mjs).
  //
  // `hasSourceMapping` is the same "is this a LaTeX render" question asked at
  // the page renderer above, and the client gates the button on it too. A
  // `pdf`-format project — an uploaded PDF — answers no and falls through to
  // the plain output/ read below, which serves the file it already has.
  const livePdfMatch = filePath.match(/^([^/]+)\.pdf$/)
  if (livePdfMatch) {
    const texBase = livePdfMatch[1]
    const project = await readProject(name)
    if (hasSourceMapping(project)) {
      const targets = Array.isArray(project?.targets) ? project.targets : []
      if (targets.length > 0 && !targets.some(t => t?.texBase === texBase)) {
        return res.status(404).json({
          error: `${name} has no document "${texBase}". Its documents are: ${targets.map(t => t?.texBase).filter(Boolean).join(', ')}.`,
        })
      }
      try {
        const { ensure, currentCtx } = await import('./lib/ensure.mjs')
        const built = await ensure(currentCtx(name, texBase), `${texBase}.pdf`)
        res.set('Cache-Control', 'no-cache')
        return await sendArtifactFile(res, built, { dotfiles: 'allow' })
      } catch (e) {
        console.error(`[live] PDF export failed: ${name}/${texBase}: ${e.message}`)
        return res.status(502).json({ error: 'PDF unavailable', detail: e.message })
      }
    }
  }

  // Project-level metadata aliases — bare names (lookup.json, etc.) resolve to
  // the primary target's prefixed file. Shared with the MCP disk reader via
  // shared/doc-assets.mjs so the two resolution paths can't drift.
  if (BARE_METADATA.has(filePath)) {
    const aliased = await resolveAssetAsync(PROJECTS_DIR, name, filePath)
    if (aliased) {
      res.set('Cache-Control', 'no-cache')
      return sendArtifactFile(res, aliased, { dotfiles: 'allow' })
    }
    return res.status(204).end()
  }

  if (filePath.endsWith('.html')) {
    const markdownTiming = markdownResponseTiming(res)
    try {
      const project = await readProject(name)
      if (project) {
        const { renderMarkdownColumnHtml } = await import('./lib/build-markdown.mjs')
        // project lookup and renderer imports are marked inside the lookup
        const column = await lazyMarkdownColumnForPage(name, project, filePath, markdownTiming.mark)
        markdownTiming.mark() // column lookup, including linked-file fallback
        if (column?.storage?.type === 'source') {
          markdownTiming.finish()
          return serveSourcePart(req, res, name, column)
        }
        if (column) {
          // Read against the root the column was listed from. A part lives under
          // the parts root and a project document under `source/`; hardcoding
          // `source/` here read the wrong directory for a part.
          const sourceBytes = await fs.promises.readFile(join(column.sourceRoot, column.sourceFile))
          if (column.format === 'pdf') {
            // A PDF root beside the project's own document: its pages,
            // extracted on first view and kept by content hash.
            const { pdfRootPages, renderPdfRootHtml } = await import('./lib/pdf-root-page.mjs')
            const { pages, prefix } = await pdfRootPages({ outputDir: join(PROJECTS_DIR, name, 'output'), pdfPath: join(column.sourceRoot, column.sourceFile), bytes: sourceBytes })
            const html = injectBridge(renderPdfRootHtml({ title: column.title, sourceFile: column.sourceFile, pages, prefix }), `/docs/${name}/`)
            res.set('Cache-Control', 'no-cache')
            markdownTiming.finish()
            return res.type('html').send(injectChapterTitle(html, column.title, null, null))
          }
          const source = sourceBytes.toString('utf8')
          markdownTiming.mark()
          if (column.format === 'tex-source') {
            // A TeX root beside another owning format: its built
            // pages when the last build compiled it, else its live source, unbuilt.
            const { renderBuiltTexHtml, renderUnbuiltSourceHtml } = await import('./lib/unbuilt-source-page.mjs')
            // The document's own synctex lookup lays its source bands over the pages.
            const lookup = column.built
              ? await fs.promises.readFile(join(PROJECTS_DIR, name, 'output', `${column.built.texBase}-lookup.json`), 'utf8').then(JSON.parse, () => null)
              : null
            const page = column.built
              ? renderBuiltTexHtml({ title: column.title, sourceFile: column.sourceFile, texBase: column.built.texBase, pages: column.built.pages, lookup })
              : renderUnbuiltSourceHtml({ source, title: column.title, sourceFile: column.sourceFile, builder: column.builder })
            const html = injectBridge(page, `/docs/${name}/`)
            res.set('Cache-Control', 'no-cache')
            markdownTiming.finish()
            return res.type('html').send(injectChapterTitle(html, column.title, null, null))
          }
          if (column.format === 'lean') {
            // A filed Lean document: the same live page, coloured Lean rather
            // than Markdown. The bridge and title are the Markdown page's.
            const { renderLeanDocumentHtml } = await import('./lib/lean-source-page.mjs')
            const html = injectBridge(renderLeanDocumentHtml({ source, title: column.title }), `/docs/${name}/`)
            res.set('Cache-Control', 'no-cache')
            markdownTiming.finish()
            return res.type('html').send(injectChapterTitle(html, column.title, null, null))
          }
          let macros = {}
          const texBase = defaultTexTarget(project)?.texBase ?? null
          if (texBase) {
            const macrosPath = join(PROJECTS_DIR, name, 'output', `${texBase}-macros.json`)
            if (existsSync(macrosPath)) {
              const data = JSON.parse(await fs.promises.readFile(macrosPath, 'utf8'))
              macros = data.macros || {}
            }
          } else if (firstDeclaredRoot(project, 'markdown') && firstDeclaredRoot(project, 'markdown') !== column.sourceFile) {
            // THE MIDDLE SCOPE. Only a `.tex` project had one: its preamble is
            // extracted at build time into macros.json above, so every part of a
            // LaTeX paper inherits the paper's macros. A markdown project had no
            // equivalent, and renderMarkdownColumnHtml reads only the CURRENT
            // file's own $$ preamble — so a macro defined once, in the main
            // document, rendered as red undefined-macro text in every part.
            //
            // Same chain either way: document → project main → fleet. The
            // renderer already puts these below the document's own macros and
            // above baseMacros, so the precedence needs nothing new; the middle
            // scope was simply absent for one of the two project formats.
            const mainPath = join(PROJECTS_DIR, name, 'source', firstDeclaredRoot(project, 'markdown'))
            if (existsSync(mainPath)) {
              const { extractMacros } = await import('./lib/build-markdown.mjs')
              // The main file's own includes resolve against its directory, so a
              // definitions file it imports contributes its macros here.
              macros = extractMacros(await fs.promises.readFile(mainPath, 'utf8'), { baseDir: dirname(mainPath) })
            }
          }
          const isTaskDoc = /(^|\n)tlda-kind:\s*task-doc\s*(\n|$)/.test(source)
          markdownTiming.mark() // inherited macros
          const agentNames = isTaskDoc ? await fleetStore.getAgentDisplayNames() : []
          markdownTiming.mark()
          const html = renderMarkdownColumnHtml({
            source, sourceBytes,
            partId: column.metadata?.partId,
            title: column.title,
            isTaskDoc,
            agentNames,
            projectName: name,
            sourceFile: column.sourceFile,
            sourceRoot: column.sourceRoot,
            mainFile: firstDeclaredRoot(project, 'markdown') || 'index.md',
            macros,
          })
          const bridged = injectBridge(html, `/docs/${name}/`)
          markdownTiming.mark()

          async function memberTitle(memberName) {
            const tp = join(PROJECTS_DIR, memberName, 'output', 'toc.json')
            if (!await docPathExists(tp)) return memberName
            try {
              const toc = JSON.parse(await fs.promises.readFile(tp, 'utf8'))
              return (toc.length > 0 && toc[0].level === 'section') ? toc[0].title : memberName
            } catch { return memberName }
          }

          const chapterTitle = column.title || await memberTitle(name)
          // Neighbours from the served manifest collections: a book is a
          // manifest of item projects, and the collection is where that
          // membership lives. A collections failure degrades to no neighbours,
          // never to a different serve path.
          // A project that can be no collection's linked member has none, so
          // its page does not wait on a scan of every project's manifest.
          let prev = null, next = null
          if (mayBeLinkedBookMember(name, project)) try {
            const { collections } = await deriveBookCollections()
            const neighbours = bookNeighboursForMember(name, collections)
            if (neighbours?.prev) prev = { name: neighbours.prev, title: await memberTitle(neighbours.prev) }
            if (neighbours?.next) next = { name: neighbours.next, title: await memberTitle(neighbours.next) }
          } catch (e) {
            // Deliberate degrade: neighbours are enhancement, not content — a
            // collections failure leaves prev/next null rather than failing the serve.
            console.warn(`[docs] book collections unavailable for ${name} neighbours: ${e.message}`)
          }

          res.set('Cache-Control', 'no-cache')
          markdownTiming.mark() // collection scan and neighbour titles
          const responseHtml = injectChapterTitle(bridged, chapterTitle, prev, next)
          markdownTiming.mark()
          markdownTiming.finish()
          res.type('html').send(responseHtml)
          return
        }
      }
    } catch (e) {
      console.error(`[docs] lazy column render failed for ${name}/${filePath}: ${e.message}`)
    }
  }

  // Try project output first
  const outputRoot = join(PROJECTS_DIR, name, 'output')
  const servedFilePath = filePath.endsWith('/') ? `${filePath}index.html` : filePath
  let projectPath = null
  try {
    projectPath = await resolvePublishedAssetPath(outputRoot, servedFilePath)
  } catch {
    return res.status(404).json({ error: 'Not found' })
  }
  if (projectPath) {
    res.set('Cache-Control', req.classroomPrivateOutputPages ? 'private, no-store' : 'no-cache')
    if (req.query?._tldaPublishRaw === '1') {
      return sendArtifactFile(res, projectPath, { dotfiles: 'allow' })
    }
    // For HTML files in html-format projects, inject the tlda bridge script
    if (servedFilePath.endsWith('.html')) {
      try {
        const project = await readProject(name)
        if (project) {
          // A .qmd is served as whatever quarto rendered it to, which is the
          // difference between the reveal bridge and the html one.
          // The reader is an asset of a native deck, not a second primary
          // page. Only its exact retained path receives the HTML bridge.
          let shownAs = await companionViewFormat(outputRoot, servedFilePath, viewFormat(project))
          // A course is one HTML document to the viewer, but individual files
          // inside it can still be Reveal decks. `page-info.json` is the build's
          // per-file format statement; using only the project-wide `html` value
          // here gives those deck iframes the ordinary HTML bridge, leaving
          // Reveal's controls live and omitting tlda's slide protocol.
          if (shownAs === 'html') {
            try {
              const pageInfo = JSON.parse(await fs.promises.readFile(join(outputRoot, 'page-info.json'), 'utf8'))
              if (pageInfo.find(page => page.file === servedFilePath)?.variant === 'slides') shownAs = 'slides'
            } catch {
              // Preserve the existing project-format fallback when the manifest
              // is absent or unreadable; the later HTML path reports as before.
            }
          }
          if (shownAs === 'slides') {
            // Slides format: inject the reveal.js bridge script — unless this is
            // the published static tree, which goes out as the build wrote it.
            if (isPublishedStaticPage(servedFilePath)) {
              return sendPublishedStaticPage(req, res, projectPath, name, servedFilePath)
            }
            const html = await fs.promises.readFile(projectPath, 'utf8')
            const injected = injectSlidesBridge(html, { includeLibrary: req.query?._tldaLibrary === '1' })
            res.type('html').send(injected)
            return
          }
          if (shownAs === 'markdown') {
            // Markdown: bridge already injected at build time; inject chapter title + prev/next at serve time.
            const html = await fs.promises.readFile(projectPath, 'utf8')

            // Resolve chapter title: promote h1 to chapter title if present
            async function memberTitle(memberName) {
              const tp = join(PROJECTS_DIR, memberName, 'output', 'toc.json')
              if (!await docPathExists(tp)) return memberName
              try {
                const toc = JSON.parse(await fs.promises.readFile(tp, 'utf8'))
                return (toc.length > 0 && toc[0].level === 'section') ? toc[0].title : memberName
              } catch { return memberName }
            }

            const chapterTitle = await memberTitle(name)

            // Neighbours from the served manifest collections: a book is a
            // manifest of item projects, and the collection is where that
            // membership lives. A collections failure degrades to no
            // neighbours, never to a different serve path.
            let prev = null, next = null
            try {
              const { collections } = await deriveBookCollections()
              const neighbours = bookNeighboursForMember(name, collections)
              if (neighbours?.prev) prev = { name: neighbours.prev, title: await memberTitle(neighbours.prev) }
              if (neighbours?.next) next = { name: neighbours.next, title: await memberTitle(neighbours.next) }
            } catch (e) {
              // Deliberate degrade: neighbours are enhancement, not content — a
              // collections failure leaves prev/next null rather than failing the serve.
              console.warn(`[docs] book collections unavailable for ${name} neighbours: ${e.message}`)
            }

            if (isPublishedStaticPage(servedFilePath)) {
              return sendPublishedStaticPage(req, res, projectPath, name, servedFilePath)
            }
            const injected = injectChapterTitle(html, chapterTitle, prev, next)
            res.type('html').send(injected)
            return
          }
          // A .qmd that rendered to a scrolling page wants exactly the html
          // format's serve-time treatment: the same bridge, the same chapter
          // title, the same prev/next. The difference between them is which
          // machine ran quarto, and that is settled by build time.
          if (shownAs === 'html') {
            // A homework page reads as its solutions for the people entitled to
            // them. Everything below still describes the page that was asked
            // for — same title, same neighbours, same URL — because this is one
            // chapter with two renderings rather than two chapters.
            const solutionsPath = await solutionsVariantPathFor(req, servedFilePath, outputRoot)
            const rawPage = await fs.promises.readFile(solutionsPath || projectPath)
            const html = rawPage.toString('utf8')
            if (isPublishedStaticPage(servedFilePath)) {
              return sendPublishedStaticPage(req, res, solutionsPath || projectPath, name, servedFilePath)
            }
            // The bridge is instrumentation only: the page keeps Quarto's own
            // title and navigation, identical to its static twin (app/static
            // parity, docs/spec/spec.md §3).
            let capturePolicy = null
            const parentOrigins = [...new Set([new URL(requestOrigin(req)).origin, ...approvedReaderOrigins(req)])]
            const capturePrincipal = parentOrigins.length ? classroomPrincipal(req, classroomStore) : null
            if ((capturePrincipal?.role === 'student' || capturePrincipal?.role === 'instructor') && Buffer.from(html).equals(rawPage)) {
              let pages = null
              try { pages = JSON.parse(await fs.promises.readFile(join(outputRoot, 'page-info.json'), 'utf8')) }
              catch (error) { if (error.code !== 'ENOENT') throw error }
              capturePolicy = privatePageCapturePolicy({ store: classroomStore, principal: capturePrincipal,
                parentOrigins, documentKey: name, file: servedFilePath,
                resolvedFile: relative(await fs.promises.realpath(outputRoot), solutionsPath || projectPath).split(sep).join('/'), bytes: rawPage, pages })
            }
            res.set(privatePageIdentityHeaders(capturePolicy))
            // A course index lists its decks that no schedule row links yet.
            let page = html
            if (servedFilePath === 'index.html' && (project.documentRoots || []).some(root => (typeof root === 'string' ? root : root?.path) === 'index.qmd')) {
              const parents = app.locals.projectPickerParents()
              if (Object.hasOwn(parents, name)) {
                const projects = (await listProjects()).map(record => ({ ...record, pickerParent: parents[record.name] }))
                page = withUnpostedDecks(html, unpostedDecks(html, projects, parents[name] || name),
                  deck => servedMemberTitle(deck.name) || deck.title || deck.name)
              }
            }
            const injected = injectBridge(page, `/docs/${name}/`, await ownWorkUrlFor(req, filePath), { privatePageCapture: capturePolicy })
            res.type('html').send(injected)
            return
          }
        }
      } catch (e) {
        // Fall through to sendFile on error
      }
    }
    return sendArtifactFile(res, projectPath, { dotfiles: 'allow' })
  }

  const { undeclaredMarkdownPage } = await import('./lib/document-columns.mjs')
  const undeclared = await undeclaredMarkdownPage(name, filePath)
  res.status(404).json(undeclared || { error: 'Not found' })
})

// ---------- API routes ----------

app.locals.fleetStore = fleetStore
app.locals.humanPresence = humanPresence
app.locals.sendFleetPush = sendFleetPush
app.locals.sendDaemonEphemeral = sendDaemonEphemeral
app.locals.daemonConnections = daemonConnections
app.locals.sourceRoomDaemon = sourceRoomDaemon
app.locals.sendProjectSourceDaemon = sendProjectSourceDaemon
// Whether a project's checkouts hold saves that have not reached it, computed
// when asked (lib/source-sync-state.mjs); nothing stores the answer.
async function proposalReached(name, revision) {
  const lifecycle = await sourceLifecycleStore(name)
  if (lifecycle.listRevisionLifecycles(name).some(row => row.sourceRevision === revision)) return true
  const git = await lifecycle.gitRepository()
  return git.isAncestor(revision, await git.head(name))
}
app.locals.projectSyncHealth = name => computeProjectSyncHealth(name, {
  bindings: sourceBindingsForProject(name),
  connected: daemonKey => daemonConnections.has(daemonKey),
  askDaemon: (daemonKey, project) => sendDaemonEphemeral(daemonKey, 'project-git-remote', { project, operation: 'sync-state' }, { timeoutMs: 10000 }),
  reached: revision => proposalReached(name, revision),
  keptPublications: () => keptPublicationTransactions(name),
})
app.locals.projectsSyncHealth = names => computeProjectsSyncHealth(names, {
  bindingsFor: sourceBindingsForProject,
  connected: daemonKey => daemonConnections.has(daemonKey),
  askDaemonAll: daemonKey => sendDaemonEphemeral(daemonKey, 'source-sync-states', {}, { timeoutMs: 30000 }),
  reached: proposalReached,
  keptPublications: keptPublicationTransactions,
})
// `machine`: a connected daemon the reader chose in the Mint panel; omitted, their usual route.
app.locals.mintableProjectNames = async (userId, machine = null) => {
  const caller = userId && await fleetStore.getAgent(userId)
  if (!caller) throw new Error('Mint project choices require a registered reader')
  const route = await resolveSpawnMachine({ caller, fresh: true, machine, fleetStore, daemonConnections })
  return new Set(mintableProjects(await listProjects(), Object.values(readSourceBindingRegistry().bindings || {}), route)
    .map(project => project.name))
}
app.locals.projectPickerParents = () => {
  const parents = {}
  const byProject = new Map()
  for (const binding of Object.values(readSourceBindingRegistry().bindings || {})) {
    if (!Object.hasOwn(binding, 'pickerParent')) continue
    const candidates = byProject.get(binding.project) || new Set()
    candidates.add(binding.pickerParent)
    byProject.set(binding.project, candidates)
  }
  for (const [project, candidates] of byProject) {
    if (candidates.size === 1) parents[project] = [...candidates][0]
  }
  return parents
}
app.locals.adoptClickedSourceDocument = (project, path) => adoptClickedSourceDocument({
  project, path, bindings: sourceBindingsForProject(project),
  isConnected: key => daemonConnections.has(key),
  send: (key, params, { timeoutMs }) => sendDaemonEphemeral(key, 'project-git-remote', params, { timeoutMs }),
})
// The same lookup without adopting: where `path` sits in the project's checkout.
app.locals.clickedSourceOwner = (project, path) => clickedSourceOwner({
  project, path, bindings: sourceBindingsForProject(project),
  isConnected: key => daemonConnections.has(key),
  send: (key, params, { timeoutMs }) => sendDaemonEphemeral(key, 'project-git-remote', params, { timeoutMs }),
})
app.locals.classroomStore = classroomStore


app.use('/api/projects', projectRoutes)
// Constructed here, not at import: a module-level router opened its database
// as a side effect of being imported, which made any tool or test that touched
// the module open one too — including several at once, which SQLite refuses.
app.use('/api/classroom', createClassroomRouter({
  store: classroomStore,
  submissionFiles: classroomSubmissionFiles,
  readerUrls: app.locals.classroomReaderUrls,
  roomAccess: (req, roomId) => ({ access: roomAccessFor({ roomId, principal: req.classroomPrincipal, classroomStore }) }),
  readRoomRecords: async roomId => {
    const name = roomId.startsWith('doc-') ? roomId.slice(4) : roomId
    const snapshotFile = resolveContainedPath(PROJECTS_DIR, `${name}/sync-snapshot.json`)
    if (!listActiveRooms().includes(roomId)) {
      // The normal room loader can recover an unreadable snapshot as an empty
      // room. An export must report that loss instead of calling it complete.
      JSON.parse(await fs.promises.readFile(snapshotFile, 'utf8'))
    }
    return getRoomRecords(roomId, null)
  },
  listFeedbackRooms: async studentId => {
    const suffix = `::student::${studentId}`
    const held = new Set(listActiveRooms().filter(room => room.endsWith(suffix)))
    for (const entry of await fs.promises.readdir(PROJECTS_DIR, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.endsWith(suffix)) continue
      try { await fs.promises.access(resolveContainedPath(PROJECTS_DIR, `${entry.name}/sync-snapshot.json`)) }
      catch (error) { if (error.code === 'ENOENT') continue; throw error }
      // sync-rooms strips doc- for its on-disk directory (projectFilePath).
      held.add(`doc-${entry.name}`)
    }
    return [...held]
  },
  // Puts shapes into a room as its other writers would, through the live room,
  // so whoever has it open sees them arrive. A shape whose page the room does
  // not have yet (a layer nobody has opened) gets that page with it. Answers
  // with the ids it read back afterwards, not the ids it was asked to write.
  putRoomRecords: async (roomId, records) => {
    for (const record of records) assertTypedRoomRecord(record, roomId)
    const room = await getOrCreateRoom(roomId)
    await room.updateStore(store => {
      for (const record of records) {
        const pageId = record.parentId
        if (typeof pageId === 'string' && pageId.startsWith('page:') && !store.get(pageId)) {
          store.put({ id: pageId, typeName: 'page', name: 'Page 1', index: 'a1', meta: {} })
        }
        store.put(record)
      }
    })
    return records.map(record => record.id).filter(id => room.getRecord(id))
  },
}))

// Handwriting recognition (MyScript proxy)
import recognizeRoutes from './routes/recognize.mjs'
app.use('/api/recognize', recognizeRoutes)

// Live voice/video room (LiveKit). Inert without LIVEKIT_URL/API_KEY/API_SECRET:
// /api/livekit/config reports configured:false and /api/livekit/token returns 503.
import livekitRoutes from './routes/livekit.mjs'
app.use('/api/livekit', livekitRoutes)

// ---------- Fleet API (embedded) ----------
function clearEphemeralState(agentId) {
  _contextState.delete(agentId)
}
const fleetRouter = createFleetRouter({
  diskHealth: dataDiskHealth.snapshot,
  channelHealth: async agent => {
    if (!fleetBroker || agent.human || agent.status === 'dead'
      || hostedEvents?.configured(agent.id) || await cloudMachineWake?.route(agent.id)) return null
    try { return await fleetBroker.rosterReaderHealth(agent.id) }
    catch (error) {
      return { symptom: 'unknown', observed_at: new Date().toISOString(), reason: error?.message || String(error) }
    }
  },
  appLane: async () => ({ label: APP_LANE_LABEL, holders: await fleetStore.resolveChatRecipients(parseFilter(APP_LANE_ADDRESS), { filter: APP_LANE_ADDRESS }) }),
  // `up` once the broker accepted this server and the daemon link started, and
  // no connected daemon says its records are refused; the client reconnects on
  // its own after that.
  brokerHealth: () => brokerHealthState({
    configured: !!serverRuntimeConfig.broker,
    connected: !!fleetBroker?.connected(),
    linked: !!daemonBrokerLink,
    connections: daemonBrokerLink?.connections,
  }),
  fleetStore, broadcastEvent, broadcastState, clearEphemeralState, markAgentDeadAndRetire,
  suppressEchoFor: () => {},
  sendDaemonEphemeral, sendDaemonDurable, resolveRpc, daemonConnections, resolveSpawnTarget,
  hasOpenFleetSocketForAgent,
  reanimateAgent,
  requireOperationRead: requireOperatorWrite,
  projectAgentForClient: agentWithDaemonCapabilities,
  daemonless,
})
app.use(fleetRouter)

// A host takes copies of builds from the box that made them. NOT a route on
// this server: it listens on its own socket bound to the private network, so
// that what this box publishes to the world does not publish it too. Started
// only where a deployment says it receives copies; see
// server/routes/preview-copy.mjs for why the binding rather than the secret is
// the gate.
startPreviewCopyReceiver(previewCopyReceiverConfig()).catch(error => {
  console.error(`[preview-copy] the receiver is not listening, so no build will reach the preview: ${error.message}`)
})

// ---------- KaTeX static assets ----------
// Served at /katex/ for markdown pages that use KaTeX-rendered math
const katexDir = join(__dirname, '..', 'node_modules', 'katex', 'dist')
if (existsSync(katexDir)) {
  app.use('/katex', express.static(katexDir))
}

// ---------- Viewer SPA ----------
// Only the configured file-reading role wraps its existing publication here.
// The authoring store retains its project routes and classroom boundary.
if (serveCourseContent && resolveConfig().pages === 'files' && process.env.TLDA_STATIC_DIR) {
  app.locals.classroomPublicationBase = '/publication/'
  app.locals.classroomPublicationDir = process.env.TLDA_STATIC_DIR
  app.use('/publication', createStaticPublicationRouter({
    dir: process.env.TLDA_STATIC_DIR,
    shellConfigForRequest: req => ({ ...configForRequest(req), basePath: '/publication/' }),
  }))
}
// Serve built SPA from dist/ (Vite build output)
// Assets use content-hashed filenames (long cache). index.html must be no-cache.
const distDir = join(__dirname, '..', 'dist')

// A deployment may give its bare public URL one explicit landing place. Keep
// this as a relative URL so the browser stays on the deployment's own host.
const rootRedirect = String(process.env.TLDA_ROOT_REDIRECT || '').trim()
if (rootRedirect && !rootRedirect.startsWith('/?')) {
  throw new Error('TLDA_ROOT_REDIRECT must be a relative root URL beginning with /?')
}

// What this deployment calls itself in the tab. dist/ is one built artifact
// shared by every deployment, so the title cannot be baked per deployment; the
// SPA handler below rewrites it on the way out, in the same pass that injects
// the config. Read once here rather than per request — it is deployment config,
// and it does not change while the server runs.
const appTitle = (() => {
  const name = loadServerConfig().appName
  return typeof name === 'string' && name.trim() ? name.trim() : null
})()
const escapeHtmlText = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
if (existsSync(distDir)) {
  // Capture before exposing built assets, unless the bounded wait expires.
  // Keep all archived maps: stale tabs and legacy profiles can still refer to
  // builds no longer served here.
  // Register the request gate synchronously; do not suspend module evaluation
  // while broker callbacks and other startup work can already run.
  const sourceMapsReady = (async () => {
    try {
      sourceMapArchive = await archiveServedSourceMaps({ distDir,
        archiveDir: join(CONFIG_DIR, 'source-maps'), buildSha: profileBuild.buildInfo?.gitSha,
        dirty: profileBuild.buildInfo?.dirty })
    } catch (error) {
      sourceMapArchive = { error: error.message, observedAt: new Date().toISOString() }
    }
    recordServerPerfEvent('source-map-archive', sourceMapArchive)
  })()
  app.use(createSourceMapArchiveGate(sourceMapsReady, {
    onTimeout: detail => {
      console.warn(`[source-map-archive] serving built assets before the archive finished after ${detail.elapsedMs} ms (wait limit ${detail.maxWaitMs} ms)`)
      recordServerPerfEvent('source-map-archive-timeout', detail)
    },
  }))
  app.use((req, res, next) => {
    try {
      const wantsTouchDiag = req.query?.fleetGestures != null || req.query?.touchDiag != null
      const isIndex = req.method === 'GET' && (req.path === '/' || req.path === '/index.html')
      const isBundle = req.method === 'GET' && /^\/assets\/index-[^/]+\.js$/.test(req.path)
      if (wantsTouchDiag && (isIndex || isBundle)) {
        appendClientLogEntry({
          level: 'warn',
          ns: 'fleet-gesture-server',
          msg: isIndex ? 'viewer request' : 'bundle request',
          data: {
            path: req.path,
            query: req.query,
            ip: req.ip,
            remoteAddress: req.socket?.remoteAddress,
            userAgent: req.get('user-agent') || null,
            referer: req.get('referer') || null,
          },
        })
      }
    } catch (e) {
      console.log(`[fleet-gesture-server] access diagnostic failed: ${e.message}`)
    }
    next()
  })

  // Built assets go out gzipped from the copy the build wrote (lib/app-assets.mjs);
  // the API and every stream are untouched.
  app.use(precompressedAssets(distDir))

  app.use(express.static(distDir, {
    // Never auto-serve index.html (for "/" or directly): it MUST go through the
    // SPA catch-all below so the active config gets injected. Hashed assets are
    // still served here.
    index: false,
    setHeaders: (res, filePath) => {
      const cacheControl = appAssetCacheControl(filePath)
      if (cacheControl) res.set('Cache-Control', cacheControl)
    }
  }))
}

// SPA catch-all: serve index.html for client-side routing
app.get('/{*path}', async (req, res) => {
  if (rootRedirect && req.originalUrl === '/') {
    return res.redirect(302, rootRedirect)
  }
  // API routes, doc routes, built assets and JSON documents are refused
  // rather than answered with the shell. The reasons live with the rule in
  // shared/spa-fallback-refusal.mjs, which the tests exercise directly.
  if (spaFallbackRefusal(req.path)) {
    return res.status(404).json({ error: 'Not found' })
  }
  // These MCP discovery URLs have no metadata here. HTML is not discovery;
  // earlier implemented routes retain their response instead of this fallback.
  if (req.path === '/.well-known/oauth-protected-resource'
    || req.path === '/.well-known/oauth-protected-resource/mcp/hosted') {
    return res.status(404).json({ error: 'Not found' })
  }

  const indexPath = join(distDir, 'index.html')
  if (existsSync(indexPath)) {
    res.set('Cache-Control', 'no-cache')
    res.set('Document-Policy', 'js-profiling')
    // Inject the resolved active config so the SPA reads database/store/licenseKey
    // synchronously at startup — no build-time baking, no async race, no guessing.
    // resolveConfig() is validated at boot (server won't start on a bad config),
    // so this can't throw here; if server.yaml were edited to something invalid
    // while running, the page erroring loud is the correct, predictable behavior.
    const cfg = configForRequest(req)
    // StudentWork loads the submitted and solution documents from the store.
    // This chooses their metadata source, not permission to read either one.
    if (req.query?.workspace === 'classroom-work') cfg.pages = 'store'
    // A course entry names a stored handout project after the normal transfer
    // redemption. Its pages come from that store, not the published file index.
    // Bare publication entries retain the deployment's existing document mode.
    if (typeof req.query?.course === 'string' && req.query.course
      && typeof req.query?.project === 'string' && req.query.project
      && classroomStore.listAssignments(req.query.course).some(assignment =>
        assignment.handoutDocKey === req.query.project)) cfg.pages = 'store'
    const cfgScript = `<script>window.__TLDA_CONFIG__=${JSON.stringify(cfg)}</script>`
    const rawHtml = (appTitle
      ? readFileSync(indexPath, 'utf8').replace(/<title>[^<]*<\/title>/, `<title>${escapeHtmlText(appTitle)}</title>`)
      : readFileSync(indexPath, 'utf8'))
      .replace(/\s*<script>window\.__TLDA_CONFIG__=.*?<\/script>\s*/gs, '\n')
    const html = rawHtml.includes('<script type="module"')
      ? rawHtml.replace('<script type="module"', `${cfgScript}\n    <script type="module"`)
      : rawHtml.replace('</head>', `${cfgScript}\n</head>`)
    res.set('Content-Type', 'text/html; charset=utf-8')
    return res.send(html)
  }

  res.status(404).send('Viewer not built. Run: npm run build')
})

// ---------- HTTP(S) + WebSocket server ----------

const TLS_CERT = process.env.TLDA_TLS_CERT || join(homedir(), '.config/tlda/localhost+2.pem')
const TLS_KEY  = process.env.TLDA_TLS_KEY  || join(homedir(), '.config/tlda/localhost+2-key.pem')

// Readability, not existence, decides TLS. Under a secrets fence `existsSync`
// passes on paths `readFileSync` cannot open, so an existence probe boots into
// an EPERM throw instead of the plain-HTTP branch below. Read both files up
// front and reuse the bytes: a pair that exists but cannot be read selects
// HTTP with a loud announcement, never a silent fallback and never a crash.
// A pair that was never configured (absent files) keeps today's silent HTTP.
function readTlsPair(certPath, keyPath) {
  const failures = []
  let cert = null
  let key = null
  try {
    cert = readFileSync(certPath)
  } catch (err) {
    failures.push(`${certPath}: ${err.code || err.message}`)
  }
  try {
    key = readFileSync(keyPath)
  } catch (err) {
    failures.push(`${keyPath}: ${err.code || err.message}`)
  }
  if (failures.length > 0) return { material: null, failures }
  return { material: { cert, key }, failures }
}

const tlsConfigured = existsSync(TLS_CERT) && existsSync(TLS_KEY)
const { material: tlsMaterial, failures: tlsFailures } = tlsConfigured
  ? readTlsPair(TLS_CERT, TLS_KEY)
  : { material: null, failures: [] }
const useTls = tlsMaterial !== null
if (tlsConfigured && !useTls) {
  console.error(`[tls] TLS certificate present but unreadable (${tlsFailures.join('; ')}) — serving plain HTTP instead of HTTPS`)
}

// Optional second cert pair for off-laptop access. The mkcert cert above is only
// trusted on machines holding the mkcert root CA (this laptop), so iPad/phone get
// cert errors. A Tailscale-issued cert (publicly trusted, tailnet-hostname SANs)
// fixes that. When present, SNI serves it for any non-localhost hostname while
// localhost keeps the mkcert cert — so one server/port answers both links.
const TLS_CERT_TAILNET = process.env.TLDA_TLS_CERT_TAILNET || join(homedir(), '.config/tlda/tailnet.pem')
const TLS_KEY_TAILNET  = process.env.TLDA_TLS_KEY_TAILNET  || join(homedir(), '.config/tlda/tailnet-key.pem')
const tailnetConfigured = existsSync(TLS_CERT_TAILNET) && existsSync(TLS_KEY_TAILNET)
// The tailnet pair only matters under TLS — without it there is no SNI to
// feed — so probe it only then. A working primary pair with an unreadable
// tailnet pair keeps TLS and disables SNI with an announcement, rather than
// crashing on a secondary cert the way the primary probe used to.
const { material: tailnetMaterial, failures: tailnetFailures } = (useTls && tailnetConfigured)
  ? readTlsPair(TLS_CERT_TAILNET, TLS_KEY_TAILNET)
  : { material: null, failures: [] }
const hasTailnetCert = tailnetMaterial !== null
if (useTls && tailnetConfigured && !hasTailnetCert) {
  console.error(`[tls] tailnet certificate present but unreadable (${tailnetFailures.join('; ')}) — SNI disabled, serving the primary certificate for all hostnames`)
}

/**
 * How this server reaches itself.
 *
 * One reader for the scheme, so an internal caller cannot disagree with the
 * listener about what it is. `useTls` decides both, and it is the same constant
 * the listener below is built from.
 *
 * The HOST is not ours to guess under TLS. The SNI callback below answers
 * loopback with the mkcert cert deliberately, and git does not trust that root,
 * so a self-push at `127.0.0.1` fails on the issuer. A preview hands over the
 * cert-valid URL it already computed, in `TLDA_SELF_BASE_URL`.
 *
 * Lazily called, never evaluated at module load: the source-room git manager is
 * constructed on first push, long after this file has finished initialising.
 */
const localServerBaseUrl = () =>
  selfBaseUrl({ supplied: process.env.TLDA_SELF_BASE_URL, useTls, port: PORT })

let server
if (useTls) {
  const tlsOptions = { cert: tlsMaterial.cert, key: tlsMaterial.key }
  if (hasTailnetCert) {
    const localCtx = createSecureContext({ cert: tlsMaterial.cert, key: tlsMaterial.key })
    const tailnetCtx = createSecureContext({ cert: tailnetMaterial.cert, key: tailnetMaterial.key })
    tlsOptions.SNICallback = (servername, cb) => {
      const isLocal = servername === 'localhost' || servername === '127.0.0.1' || servername === '::1'
      cb(null, isLocal ? localCtx : tailnetCtx)
    }
    console.log(`[tls] SNI enabled — localhost→mkcert, others→tailnet cert (${TLS_CERT_TAILNET})`)
  }
  server = createHttpsServer(tlsOptions, app)
} else {
  server = createServer(app)
}

const syncWss = new WebSocketServer({ noServer: true })
const sourceRoomWss = new WebSocketServer({ noServer: true })
// Fleet traffic crosses the Wi-Fi/tailnet path as well as local links. Keep
// small RPC replies cheap and compress larger incremental events when the
// client negotiates permessage-deflate.
const fleetWss = new WebSocketServer({
  noServer: true,
  perMessageDeflate: { threshold: 1024 },
})
const terminalWss = new WebSocketServer({ noServer: true })
const voiceWss = new WebSocketServer({ noServer: true })

// Per-agent set of browser WebSockets watching that agent's terminal.
// When the first watcher attaches we send `start-terminal-watch` to the
// daemon; when the last one drops we send `stop-terminal-watch`. State
// is server-held so the daemon can resume cleanly after a reconnect.
const terminalWatchers = new Map() // agentId -> Set<ws>
// Last-known tmux window size per agent, reported by the daemon. The viewer
// renders its peek grid at this width so the live stream doesn't garble; cached
// so a late-joining watcher (the daemon won't re-send on a duplicate watch) can
// be told the size on connect.
const terminalSizes = new Map() // agentId -> { cols, rows }

function terminalAgentContext(agent) {
  return compactObject({
    agentId: agent?.id,
    label: agent?.friendly_name || agent?.id,
    daemonKey: agent?.route_daemon_key,
  })
}

function sendTerminalFrame(ws, frame, { agentId, operation }, callback = undefined) {
  if (ws?.readyState !== 1) return false
  try {
    ws.send(JSON.stringify(frame), callback)
    return true
  } catch (err) {
    terminalBridgeLog.warn({
      agentId,
      operation,
      error: err?.stack || err?.message || String(err),
    }, 'terminal browser frame send failed')
    return false
  }
}

async function reportTerminalBridgeIncident({ operation, agent, error, browserNotified = false, evidence = {} }) {
  const context = terminalAgentContext(agent)
  const errText = error?.stack || error?.message || String(error)
  terminalBridgeLog.warn({
    operation,
    ...context,
    browserNotified,
    error: errText,
    evidence,
  }, 'terminal bridge operation failed')
  try {
    await reportFleetIncident({
      severity: 'warning',
      component: 'terminal-bridge',
      operation,
      actors: context,
      impact: `Terminal ${operation} failed for ${context.label || context.agentId || 'unknown agent'}.`,
      evidence: {
        ...evidence,
        browserNotified,
      },
      error: errText,
    })
  } catch (reportErr) {
    terminalBridgeLog.error({
      operation,
      ...context,
      originalError: errText,
      reportingError: reportErr?.stack || reportErr?.message || String(reportErr),
    }, 'terminal bridge incident reporting failed')
  }
}

function fanOutTerminalSize(agentId, cols, rows) {
  terminalSizes.set(agentId, { cols, rows })
  const set = terminalWatchers.get(agentId)
  if (!set) return
  const payload = JSON.stringify({ type: 'size', cols, rows })
  for (const w of set) {
    if (w.readyState === 1) { try { w.send(payload) } catch {} }
  }
}

function fanOutTerminalData(agentId, base64Data) {
  const set = terminalWatchers.get(agentId)
  if (!set) return
  const payload = JSON.stringify({ type: 'output', data: base64Data, encoding: 'base64' })
  for (const w of set) {
    if (w.readyState === 1) { try { w.send(payload) } catch {} }
  }
}

function fanOutTerminalDead(agentId) {
  const set = terminalWatchers.get(agentId)
  if (!set) return
  const payload = JSON.stringify({ type: 'error', message: 'session ended' })
  for (const w of set) {
    if (w.readyState === 1) { try { w.send(payload) } catch {} }
  }
}

server.on('upgrade', async (req, socket, head) => {
  const url = new URL(req.url, `http://${req.headers.host}`)
  req.app = app
  if (url.pathname.startsWith('/sync/') && !url.searchParams.get('classroomToken') && !classroomSocketOriginAllowed(req)) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
    socket.destroy()
    return
  }

  // Auth check: token from ?token= query param, Authorization header, or cookie
  // Exempt /ws/fleet — fleet server handles its own access; this proxy
  // must always work so fleet chat (accessibility-critical) isn't blocked
  // by cookie issues.
  // /ws/fleet-daemon is also exempt for the same accessibility reason: a
  // misconfigured token should not be allowed to silently kill the local
  // daemon and take down activity cards / terminal cards. Token rotation
  // affects new connections only — established daemons stay up.
  //
  // /sync/ rooms are exempt because they carry their own gate:
  // `classroomRoomAccess` below already decides for a caller with no identity
  // at all — the book and its common layer stay open to the world, a student's
  // layer is refused — so a Bearer [REDACTED] check here would not add a refusal,
  // only keep the book's own readers out. Skip's ruling is anonymous
  // admission: the unauthenticated reach the room gate, which grants them at
  // most read on the book. The book-only scope lives in that verdict, not in
  // a name check here — scoping this exemption by room name would duplicate
  // the room parser (including its percent-encoding trap) to arrive at the
  // same answer, and would keep enrolment-token carriers 401-blocked from
  // their own layers. This is NOT the config flag: gate-off would
  // everybodyGrant rw everything.
  if (isTokenGatingEnabled() && !url.pathname.startsWith('/ws/fleet') && url.pathname !== '/ws/fleet-daemon' && !url.pathname.startsWith('/sync/')) {
    if (!resolveIdentity(extractToken(req))) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
      socket.destroy()
      return
    }
  }

  // The broker's WebSocket, for MCP inbox consumers. Behind the token check
  // above like every other non-exempt path; exists only when server.yaml names
  // the loopback listener it forwards to.
  if (url.pathname === '/nats') {
    // Daemons and agents' MCPs share one broker user behind this route, so it
    // takes the same fleet credential /ws/fleet does where the deployment
    // requires one: a reader who may not use the fleet socket may not read
    // notifications or publish daemon records either.
    if (requireFleetAuthentication && !mayUseFleetSocket(req)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
      socket.destroy()
      return
    }
    const upstreamUrl = serverRuntimeConfig.broker?.clientWebsocketUrl
    if (!upstreamUrl) {
      socket.end('HTTP/1.1 404 Not Found\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nthis server has no broker client route (server.yaml broker.clientWebsocketUrl is not set)\n')
      return
    }
    proxyBrokerUpgrade(req, socket, head, upstreamUrl)
    return
  }

  // @tldraw/sync protocol for shape CRDT sync + signal custom messages
  if (url.pathname.startsWith('/sync/')) {
    const docName = url.pathname.slice(6)
    if (!docName) { socket.destroy(); return }
    const sessionId = url.searchParams.get('sessionId') || `session-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`

    // Who may be in this room, and whether they may write it.
    //
    // Until now this path took the room name and connected: the shared read
    // token admitted every room, so a private layer was separated by its name
    // rather than by a decision. That is fine while every room is the same kind
    // of thing and stops being fine the moment one of them is a student's.
    //
    // The book and its common layer stay open to the read link — Skip: "we just
    // need to make sure acces to student jnfo is token gated" — so the only new
    // refusal is on a student's own layer. A browser WebSocket cannot set
    // headers, so the enrolment token arrives on the URL like the bearer one.
    const classroomStore = app?.locals?.classroomStore
    // Identity, never a bearer level: a browser WebSocket cannot set headers,
    // so the per-person token arrives on the URL as `classroomToken`. The
    // resolver reads it off `query`, alongside the header and cookie carriers.
    const principalReq = { headers: req.headers, app, query: { classroomToken: url.searchParams.get('classroomToken') } }
    const principal = classroomStore
      ? (app?.locals?.resolveClassroomPrincipal || classroomPrincipal)(principalReq, classroomStore)
      : null
    // Whose handed-in work this room is, if it is one. The room name is
    // `doc-<project>` for a document room and the bare project name elsewhere,
    // and neither says "submission" — that is a fact in the submissions record,
    // so ask it rather than parsing.
    //
    // Through `docsProjectName`, because `url.pathname` is NOT url-decoded and a
    // student id is `<course>:<login>` — so a client that percent-encodes the
    // room arrives here as `…qtm285%3Aada`, which matches no `content_ref`.
    // Measured on the live box with the gate deployed: the literal colon was
    // refused 403 and the encoded one was accepted, on the same room. This is
    // the same trap `docsProjectName` was written for, one path over.
    const decodedRoom = docsProjectName(docName)
    // THE DECODED NAME, which is also what the room's submission is looked
    // up by (server/lib/room-access.mjs). A private layer's room is `<book>::student::<course>:<login>`, and
    // `url.pathname` is not url-decoded -- so a client that percent-encodes
    // the room arrives here as `…%3A%3Astudent%3A%3A…`, the marker does not
    // match, the room reads as the book, and the answer is `read` on somebody
    // else's private layer instead of `deny`.
    //
    // Measured on two servers 2026-09-21: literal colons refused 403, the
    // same room percent-encoded admitted 101, nobody authenticated either
    // time. The comment above already describes this trap one variable over;
    // this is the same trap on the line that decides access.
    const access = roomAccessFor({ roomId: decodedRoom, principal, classroomStore })
    if (access === 'deny') {
      const who = principal?.role === 'student' ? `student:${principal.studentId}`
        : principal?.role === 'instructor' ? `instructor:${principal.instructorId}`
        : 'nobody'
      console.warn(`[sync] refused "${docName}" session=${sessionId} who=${who} carrier=${url.searchParams.get('classroomToken') ? 'query' : 'none'} course=${principal?.courseId ?? 'none'}`)
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
      socket.destroy()
      return
    }

    let room
    try {
      room = await getOrCreateRoom(docName)
    } catch (error) {
      console.error(`[sync] Could not open ${docName}: ${error.message}`)
      socket.end(`HTTP/1.1 ${error.status === 404 ? '404 Not Found' : '503 Service Unavailable'}\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\n${error.message}\n`)
      return
    }
    const remoteAddr = req.socket.remoteAddress
    const remotePort = req.socket.remotePort
    syncWss.handleUpgrade(req, socket, head, (ws) => {
      trackWs(ws, { kind: 'sync', docName, sessionId, remoteAddr, remotePort })
      // Server-enforced, not advisory: sync-core's own documentation for this
      // parameter is `isReadonly: !userHasEditPermission`. A read-only session
      // is refused writes by the room rather than by the client choosing not to
      // send them.
      room.handleSocketConnect({ sessionId, socket: ws, isReadonly: access === 'read' })
      ws.addEventListener('close', (ev) => {
        if (ev.code === 4099) {
          console.error(`[sync] Client rejected from "${docName}" session=${sessionId}: code=4099 reason="${ev.reason}"`)
          console.error(`[sync] Check server logs above for SCHEMA VALIDATION FAILED details.`)
        }
      })
      // Replay cached signals (build-status, build-progress, heartbeat, etc.) to reconnecting clients
      setTimeout(() => replayCachedSignals(docName, sessionId), 500)
    })
    return
  }

  if (url.pathname.startsWith('/source-sync/')) {
    const rest = url.pathname.slice('/source-sync/'.length)
    const slash = rest.indexOf('/')
    if (slash <= 0 || slash === rest.length - 1) { socket.destroy(); return }
    const project = decodeURIComponent(rest.slice(0, slash))
    const filePath = decodeURIComponent(rest.slice(slash + 1))
    // The same rule as `/sync/` above and as `/docs`, at the one call site that
    // reaches a project's SOURCE — for a submission that is the file the student
    // uploaded. Defence in depth rather than a measured exposure: this path
    // answers 502 from outside the box to every request, including the no-token
    // control, so nothing here has been proven on the wire and the refusal is
    // asserted by test only.
    const sourceSubmission = app?.locals?.classroomStore?.submissionDocumentOwner(project)
    const sourceOwner = sourceSubmission?.studentId ?? null
    if (sourceOwner) {
      const sourcePrincipalReq = { headers: req.headers, query: { classroomToken: url.searchParams.get('classroomToken') } }
      const sourcePrincipal = (app?.locals?.resolveClassroomPrincipal || classroomPrincipal)(sourcePrincipalReq, app.locals.classroomStore)
      const may = classroomRoomAccess({
        roomId: project,
        principal: sourcePrincipal,
        submissionOwnerId: sourceOwner,
        isInstructorMember: sourcePrincipal
          ? app.locals.classroomStore.isInstructorOf(sourcePrincipal, sourceSubmission.courseId)
          : false,
        // WHAT "NOBODY CAN BE TOLD APART HERE" MEANS, and it is the gate rather
      // than the class -- tried the other way on 2026-09-21 and reverted the
      // same hour.
      //
      // Skip's sentence is "on servers without classroom grant a group
      // containing literally everybody rw on everything", so `!hasAnyCourse()`
      // reads like the faithful predicate. It is not, because two boxes give
      // the same answer to both facts and want opposite grants: a dev box is
      // (gate off, courses present) and MUST grant -- gate-off there means
      // nobody can be identified and whoever reaches it owns it, and deriving
      // this from the class made every ordinary room read-only for its owner,
      // writes dropped in silence. A funnelled preview store is also (gate off,
      // courses present) and must NOT.
      //
      // Neither `&&` nor `||` separates them. The real answer is a deployment
      // saying what its gate-off means, which is config rather than a
      // derivation; `classroomStore.hasAnyCourse()` exists for that and has no
      // caller until it lands.
      everybodyGrant: !isTokenGatingEnabled(),
      })
      if (may === 'deny') {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
        socket.destroy()
        return
      }
    }
    const remoteAddr = req.socket.remoteAddress
    const remotePort = req.socket.remotePort
    sourceRoomWss.handleUpgrade(req, socket, head, (ws) => {
      trackWs(ws, { kind: 'source-sync', project, filePath, remoteAddr, remotePort })
      sourceRoomDaemon.handleSocket(project, filePath, ws, { editedBy: url.searchParams.get('editedBy') }).catch(error => {
        try { ws.send(JSON.stringify({ type: 'error', message: error?.message || String(error) })) } catch {
          // Best-effort notify: the socket may already be gone.
        }
        try { ws.close() } catch {
          // Best-effort teardown: upgrade failure has no recovery path here.
        }
      })
    })
    return
  }

  // /ws/terminal — browser-side terminal card connection. Routes through
  // the appropriate fleet-daemon via start/stop-terminal-watch RPCs.
  if (url.pathname === '/ws/terminal') {
    const agentId = url.searchParams.get('agent')
    if (!agentId || !fleetStore) { socket.destroy(); return }
    const agent = await fleetStore.findAgent(agentId)
    const seat = agent ? await processRoute(agent.id) : null
    if (!agent || !seat) {
      // Decline cleanly with a JSON message before close so the UI shows
      // a useful error instead of "WebSocket error".
      terminalWss.handleUpgrade(req, socket, head, (ws) => {
        sendTerminalFrame(ws, { type: 'error', message: 'agent has no daemon route; terminal routing unavailable' }, { agentId, operation: 'terminal-open' })
        try { ws.close() } catch {
          // Socket already closed by peer; no server-side recovery remains.
        }
      })
      return
    }
    terminalWss.handleUpgrade(req, socket, head, async (ws) => {
      ws._agentId = agent.id
      ws._machineId = seat.machine_id
      const terminalInputAllowed = daemonTerminalInputAllowed(seat.daemon_key)
      const sendCapabilities = (submitReceipts = false) => sendTerminalFrame(ws, {
        type: 'capabilities',
        terminalInputAllowed,
        capabilities: { terminalInputAllowed, ...(submitReceipts && { submitReceipts: true, inputReceipts: true }) },
      }, { agentId: agent.id, operation: 'terminal-capabilities' })
      sendCapabilities()

      // Add to watcher set, then start the daemon poll. Always — this set only
      // records which browsers are attached, and says nothing about whether the
      // daemon's watch PTY is still alive. A daemon restart kills the watch while
      // leaving these sockets open, so gating on "first watcher" meant every later
      // viewer inherited a dead stream and its pane froze with the socket healthy.
      // rpcStartTerminalWatch is idempotent: an existing watch re-sends size and a
      // fresh snapshot and returns { already: true }.
      let set = terminalWatchers.get(agent.id)
      if (!set) { set = new Set(); terminalWatchers.set(agent.id, set) }
      set.add(ws)

      try {
        const res = await sendDaemonEphemeral(seat.daemon_key, 'start-terminal-watch', {
          agent_id: agent.id, poll_ms: 500,
        })
        if (res && res.cols && res.rows) terminalSizes.set(agent.id, { cols: res.cols, rows: res.rows })
      } catch (e) {
        sendTerminalFrame(ws, { type: 'error', message: e.message }, { agentId: agent.id, operation: 'start-terminal-watch' })
      }

      // Tell the viewer the agent's real tmux window size BEFORE seeding content,
      // so the peek grid is created at the right width and the seed doesn't wrap.
      const cachedSize = terminalSizes.get(agent.id)
      if (cachedSize && ws.readyState === 1) {
        sendTerminalFrame(ws, { type: 'size', cols: cachedSize.cols, rows: cachedSize.rows }, { agentId: agent.id, operation: 'terminal-size' })
      }

      // Seed with current terminal content so the card isn't blank on open.
      // The live attach stream only repaints on a fresh attach (and the daemon
      // skips the repaint if a watch already exists), so without this seed an
      // idle awake agent shows nothing. capture-pane takes `lines` and returns
      // the screen as `pane` (see rpcCapturePane in fleet-daemon.mjs).
      try {
        const { pane } = await sendDaemonEphemeral(seat.daemon_key, 'capture-pane', {
          agent_id: agent.id, visible: true,
        })
        if (pane && ws.readyState === 1) {
          // capture-pane emits bare `\n` line endings; xterm has no convertEol,
          // so `\n` is a line-feed WITHOUT carriage-return → every line renders
          // one column further right (a staircase). The daemon's own PTY seed
          // already converts (fleet-daemon.mjs), but this server-side seed did
          // not — invisible for Claude (its TUI streams continuous full-screen
          // repaints that overwrite the garble) but permanent for an idle goose
          // agent that never repaints. Convert here too so the seed is readable.
          const seed = trimTerminalSeedBlankRows(pane).replace(/\r?\n/g, '\r\n')
          sendTerminalFrame(ws, { type: 'output', data: Buffer.from(seed).toString('base64'), encoding: 'base64' }, { agentId: agent.id, operation: 'terminal-seed' })
        }
      } catch (e) {
        console.warn(`[terminal] seed capture failed for ${agent.id}: ${e.message}`)
        if (ws.readyState === 1) {
          sendTerminalFrame(ws, { type: 'error', message: `Cannot determine ${agent.friendly_name || agent.id}'s terminal state: ${e.message}. Daemon: ${seat.daemon_key}; observed at ${new Date().toISOString()}.` }, { agentId: agent.id, operation: 'terminal-seed' }, (sendError) => {
            if (sendError) console.warn(`[terminal] failed to send capture error for ${agent.id}: ${sendError.message}`)
          })
        }
      }

      ws.on('message', async (raw) => {
        let msg
        try { msg = JSON.parse(raw.toString()) } catch { return }
        await fleetOperationContext.run(msg.fleet_operation || null, async () => {
          if (msg.type === 'input' && typeof msg.data === 'string') {
            if (msg.receipt === true) {
              const reply = await terminalSubmitReply(msg.operation_id, () =>
                sendDaemonEphemeral(seat.daemon_key, 'terminal-input', {
                  agent_id: agent.id, data: msg.data,
                }, { timeoutMs: TERMINAL_RECEIPT_TIMEOUT_MS }))
              sendTerminalFrame(ws, reply, { agentId: agent.id, operation: 'terminal-input' })
              return
            }
            try {
              await sendDaemonEphemeral(seat.daemon_key, 'terminal-input', {
                agent_id: agent.id, data: msg.data,
              })
            } catch (e) {
              if (ws.readyState === 1) {
                sendTerminalFrame(ws, { type: 'error', message: e.message }, { agentId: agent.id, operation: 'terminal-input' })
              }
            }
          } else if (msg.type === 'submit' && typeof msg.text === 'string') {
            const reply = await terminalSubmitReply(msg.operation_id, () =>
              sendDaemonEphemeral(seat.daemon_key, 'send-text', {
                agent_id: agent.id, text: msg.text, enter: true,
              }, { timeoutMs: TERMINAL_RECEIPT_TIMEOUT_MS }))
            sendTerminalFrame(ws, reply, { agentId: agent.id, operation: 'terminal-submit' })
          } else if (msg.type === 'resize' && msg.cols && msg.rows) {
            try {
              await sendDaemonEphemeral(seat.daemon_key, 'terminal-resize', {
                agent_id: agent.id, cols: msg.cols, rows: msg.rows,
              })
            } catch (e) {
              const browserNotified = sendTerminalFrame(ws, {
                type: 'error',
                message: `terminal resize failed: ${e.message}`,
              }, { agentId: agent.id, operation: 'terminal-resize' })
              await reportTerminalBridgeIncident({
                operation: 'terminal-resize',
                agent,
                error: e,
                browserNotified,
                evidence: { cols: msg.cols, rows: msg.rows },
              })
            }
          }
        })
      })

      // Advertise receipt support only once this socket can receive submits.
      if (terminalInputAllowed) sendCapabilities(true)

      const cleanup = async () => {
        const set = terminalWatchers.get(agent.id)
        if (!set) return
        set.delete(ws)
        if (set.size === 0) {
          terminalWatchers.delete(agent.id)
          terminalSizes.delete(agent.id)
          try {
            await sendDaemonEphemeral(seat.daemon_key, 'stop-terminal-watch', {
              agent_id: agent.id,
            })
          } catch (e) {
            await reportTerminalBridgeIncident({
              operation: 'stop-terminal-watch',
              agent,
              error: e,
              evidence: { remainingWatchers: 0 },
            })
          }
        }
      }
      ws.on('close', cleanup)
      ws.on('error', cleanup)
    })
    return
  }

  // /ws/fleet-daemon — fleet daemon connection. Owned by bin/fleet-daemon.mjs.
  // The daemon pushes activity-event / terminal-chat
  // messages and (Phase 2) handles RPC requests routed by machine_id.
  // Daemons connect through /nats (server/lib/daemon-broker-link.mjs). An old
  // daemon still dialing this path is told so rather than silently dropped.
  if (url.pathname === '/ws/fleet-daemon') {
    socket.end('HTTP/1.1 410 Gone\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\ndaemons connect through /nats since the broker replaced this socket; update this daemon\n')
    return
  }

  // /ws/fleet — direct fleet WebSocket (no proxy)
  if (url.pathname === '/ws/fleet') {
    if (requireFleetAuthentication && !mayUseFleetSocket(req)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
      socket.destroy()
      return
    }
    const remoteAddr = req.socket.remoteAddress
    const remotePort = req.socket.remotePort
    // Behind `tailscale serve` (Fly) the socket peer is 127.0.0.1; the client's
    // real tailnet IP is the first hop of X-Forwarded-For. Capture it so a chat
    // message can be stamped with the sender's machine (resolveMachine).
    const fwdFor = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || null
    fleetWss.handleUpgrade(req, socket, head, (ws) => {
      ws._fleetAccess = { required: requireFleetAuthentication, request: req, active: true, epoch: 0 }
      ws._fwdFor = fwdFor
      ws._remoteAddr = remoteAddr
      const agentFilter = url.searchParams.get('agent') || null
      ws._agentFilter = agentFilter
      wsFleetClients.add(ws)
      sendDaemonCapabilitiesSnapshot(ws)
      trackWs(ws, {
        kind: 'fleet',
        sessionId: `fleet-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        remoteAddr,
        remotePort,
      })

      // Never send roster/task lists on connect.  A browser may immediately
      // send login; putting a multi-megabyte snapshot ahead of its reply made
      // identity establishment timeout on slow links.  List views fetch their
      // own bounded pages over HTTP, while this socket carries RPC replies and
      // incremental deltas for every client type.

      ws.on('message', (raw) => {
        handleFleetWsFrame(ws, raw)
      })
      ws.on('close', (code, reason) => {
        logWsClose('fleet', ws, code, reason?.toString?.() || '')
        wsFleetClients.delete(ws)
        filterSubscriptions.dropConnection(ws)
        humanPresence.detach(ws)
        daemonlessSeatPresence.detach(ws)
        // A doc subscription is durable and outlives this socket. Closing it
        // used to tear down the agent's tlda-feedback watches, which silently
        // disarmed every subscription whose row was still in the table.
        if (ws._tldaAgentId && agentFleetConnections.get(ws._tldaAgentId) === ws) {
          agentFleetConnections.delete(ws._tldaAgentId)
        }
        if (viewingPresence.drop(ws)) void notifyBuildViewingChanged().catch(() => {})
      })
      ws.on('error', () => {
        wsFleetClients.delete(ws)
        filterSubscriptions.dropConnection(ws)
        humanPresence.detach(ws)
        daemonlessSeatPresence.detach(ws)
        if (ws._tldaAgentId && agentFleetConnections.get(ws._tldaAgentId) === ws) {
          agentFleetConnections.delete(ws._tldaAgentId)
        }
        if (viewingPresence.drop(ws)) void notifyBuildViewingChanged().catch(() => {})
      })
    })
    return
  }

  // /voice/deepgram-sdk — same-origin relay to the SDK Deepgram bridge.
  if (url.pathname === '/voice/deepgram-sdk') {
    voiceWss.handleUpgrade(req, socket, head, (browserWs) => {
      proxyDeepgramVoice(browserWs, {
        bridgeUrl: DEEPGRAM_SDK_BRIDGE_URL,
        maxPendingBytes: DEEPGRAM_PROXY_PCM_BACKLOG_MAX_BYTES,
      })
    })
    return
  }

  socket.destroy()
})

// ---------- Fleet WS message handler ----------
// Handles request/response messages from the fleet operation transport.

function sendFleetResponseFrame(ws, frame) {
  if (ws?.readyState !== 1) return false
  ws.send(JSON.stringify(frame))
  return true
}

// A notification to an agent goes over the broker: one directed message on the
// agent's own subject, which its MCP shows to the harness and acknowledges.
// Ordinary mail keeps only the newest notification and carries the unread
// count; urgent mail keeps every one. Repeats of one notification (a retried
// send, the same batch) carry the same msg id and are stored once.
function notificationMsgId(agentId, source = {}) {
  if (source.sourceEventId) return `${source.sourceEventId}:${agentId}`
  if (source.sourceEventIds?.length) return `batch:${Math.max(...source.sourceEventIds.map(Number))}:${source.sourceEventIds.length}:${agentId}`
  if (source.sourceTaskId) return `task:${source.sourceTaskId}:${agentId}`
  return null
}

async function publishAgentNotification(agent, text, traceId, source = {}) {
  if (!fleetBroker) return { ok: false, reason: serverRuntimeConfig.broker ? 'broker-not-connected' : 'broker-not-configured' }
  const eventIds = source.sourceEventIds || (source.sourceEventId ? [source.sourceEventId] : [])
  try {
    const published = await fleetBroker.publishNotification({
      agentId: agent.id,
      text,
      priority: source.priority || 'normal',
      unread: await fleetStore.getInboxDeliveryCount?.(agent.id),
      eventIds,
      traceId,
      msgId: notificationMsgId(agent.id, source),
    })
    if (traceId) controlPlaneTraces.append({ trace_id: traceId, component: 'server', operation: 'notify.publish', status: published.duplicate ? 'duplicate' : 'published', detail: { agent: agent.id, ...published } })
    return { ok: true, ...published }
  } catch (error) {
    if (traceId) controlPlaneTraces.append({ trace_id: traceId, component: 'server', operation: 'notify.publish', status: 'failed', detail: { agent: agent.id, error: error?.message || String(error) } })
    return { ok: false, reason: 'publish-failed', error: error?.message || String(error) }
  }
}

// Rewrites this recipient's entries in a chat event's delivery record.
async function recordNotificationOutcome(item, change) {
  const eventId = item.source?.sourceEventId
  if (!eventId) return
  const rewrite = entries => Array.isArray(entries)
    ? entries.map(entry => entry?.recipient === item.agentId ? { ...entry, ...change } : entry)
    : entries
  await patchEventMetadata(eventId, metadata => ({
    ...metadata,
    ...(metadata.recipient_delivery ? { recipient_delivery: rewrite(metadata.recipient_delivery) } : {}),
    ...(metadata.subscription_deliveries ? { subscription_deliveries: rewrite(metadata.subscription_deliveries) } : {}),
  }))
}

// Notifications the broker did not take: server/lib/held-notifications.mjs.
const heldNotifications = createHeldNotifications({
  keyFor: notificationMsgId,
  connected: () => !!fleetBroker?.connected(),
  wake: (item, { heldSince }) => requestWake(item.agentId, item.text, item.asker, item.traceId, item.source, { heldSince }),
  onGivenUp: async (item, ageMs) => {
    if (item.traceId) controlPlaneTraces.append({ trace_id: item.traceId, component: 'server', operation: 'notify.held', status: 'given-up', detail: { agent: item.agentId, held_since: item.heldAt, reason: item.reason } })
    await recordNotificationOutcome(item, { delivery: 'accepted', reason: `notification not delivered: the broker did not take it from ${item.heldAt} for ${Math.round(ageMs / 60000)} minutes (${item.reason})` }).catch(() => {})
  },
  onReleased: async (item, result, trigger) => {
    if (item.traceId) controlPlaneTraces.append({ trace_id: item.traceId, component: 'server', operation: 'notify.held', status: 'released', detail: { agent: item.agentId, held_since: item.heldAt, trigger, status: result?.status || null } })
    await recordNotificationOutcome(item, { delivery: 'notified', notified_at: new Date().toISOString(), held_since: item.heldAt, reason: undefined }).catch(() => {})
  },
  onNotReleased: async (item, result, trigger) => {
    if (item.traceId) controlPlaneTraces.append({ trace_id: item.traceId, component: 'server', operation: 'notify.held', status: 'not-released', detail: { agent: item.agentId, held_since: item.heldAt, trigger, status: result?.status || null, reason: result?.reason || null } })
  },
  tellSender: async ({ to, item, text }) => deliverTldaFeedbackChat({ from: 'fleet:tlda', to, text,
    metadata: { source: 'held-notification', source_event_id: item.source?.sourceEventId || null, recipient: item.agentId, state: 'given-up', priority: 'important' } }),
})
const releaseHeldNotifications = trigger => heldNotifications.release(trigger)

setInterval(() => { void releaseHeldNotifications('retry') }, HELD_NOTIFICATION_RETRY_MS).unref()

// The symptoms a daemon acts on, observed on the broker rather than guessed
// from a socket timeout: `no-channel` (nobody is pulling this agent's
// notifications: no process, or no MCP) and `channel-silent` (its MCP pulls
// and does not acknowledge). See `readerSymptom` in server/lib/fleet-broker.mjs
// and the daemon's action map in daemon/notification-symptom-action.mjs.
async function reportNotificationSymptom(agent, symptom, traceId = null, observedAt = new Date().toISOString()) {
  if (!symptom) return
  const route = await processRoute(agent.id)
  const daemonKey = route?.daemon_key || null
  // Open point 4: what the server does when it has no daemon to report to. It
  // records the symptom and stops. Not a fallback — nothing is retried and
  // nothing is delivered another way — and the record is what keeps the removal
  // of the second path from producing silence.
  if (!daemonKey) {
    if (traceId) {
      controlPlaneTraces.append({
        trace_id: traceId,
        component: 'server',
        operation: 'notification.symptom',
        status: 'no-daemon-route',
        detail: { agent: agent.id, symptom, observed_at: observedAt },
      })
    }
    return
  }
  if (traceId) {
    controlPlaneTraces.append({
      trace_id: traceId,
      component: 'server',
      operation: 'notification.symptom',
      status: 'reported',
      detail: { agent: agent.id, symptom, daemon: daemonKey, observed_at: observedAt },
    })
  }
  const report = {
    requested_at: new Date().toISOString(),
    daemon_key: daemonKey,
    daemon_connected: daemonConnections.get(daemonKey)?.readyState === 1,
  }
  // Return the request fact, not the eventual wake verdict. A daemon may wait
  // for its harness prompt; that wait must not hold the sender's receipt.
  void recordNotificationRemedy(agent, symptom, traceId, observedAt, daemonKey)
  return report
}

async function recordNotificationRemedy(agent, symptom, traceId, observedAt, daemonKey) {
  try {
    const remedy = await sendDaemonDurable(daemonKey, 'notification-symptom', {
      agent_id: agent.id,
      symptom,
      observed_at: observedAt,
      // The daemon echoes this on its `channel-unreachable` emission so the
      // sustained-gap signal lands on the trace of the wake that produced it.
      // Reporting-only: the daemon decides nothing from it.
      trace_id: traceId || null,
      detail: { channel: 'broker' },
    }, wakeRpcOptions())
    // What the daemon DID, recorded where the investigation happens.
    //
    // `rpcNotificationSymptom` answers honestly — `acted`, `action`, and
    // `already_alive` — and this call discarded the whole reply, so the server's
    // trace ended at `reported` and the outcome existed only in that machine's
    // log. On 2026-09-12 establishing that eight notifications to one agent had
    // every one of them no-op meant reading `fleet-daemon.testing.log` on the
    // mini; with the server on Fly and a daemon per machine, that log is not
    // reliably reachable from where the trace is read.
    //
    // Recording only. The server still selects no remedy and decides nothing
    // from this — see §"What this design rules out", "No remedy selection by the
    // server". It is the same fact the daemon already logged, written where the
    // reader already is.
    //
    // `queued` is checked FIRST and kept separate, because a durable operation
    // that could not reach the daemon resolves to a queue receipt with no
    // `acted` field — and reading that absence as "the remedy did nothing" would
    // report a no-op that was never attempted. Not-yet-delivered and
    // delivered-and-inapplicable are different facts.
    if (traceId) {
      const queued = remedy?.queued === true
      const status = queued ? 'remedy-queued'
        : !remedy?.acted ? 'remedy-none'
        : remedy?.already_alive ? 'remedy-no-op'
        : 'remedy-applied'
      controlPlaneTraces.append({
        trace_id: traceId,
        component: 'server',
        operation: 'notification.symptom',
        status,
        detail: {
          agent: agent.id,
          symptom,
          daemon: daemonKey,
          action: queued ? null : remedy?.action ?? null,
          already_alive: queued ? null : remedy?.already_alive ?? null,
        },
      })
    }
  } catch (e) {
    // Reporting is best-effort by construction. Every daemon action this could
    // provoke is idempotent, so a lost report costs a round of convergence and
    // nothing else — which is exactly why the server keeps no memory of having
    // sent it and does not retry here.
    if (traceId) {
      controlPlaneTraces.append({
        trace_id: traceId,
        component: 'server',
        operation: 'notification.symptom',
        status: 'report-failed',
        detail: { agent: agent.id, symptom, daemon: daemonKey, error: e?.message || String(e) },
      })
    }
  }
}

// `heldSince`: a held notification being sent again keeps its first hold time
// if the broker refuses it once more (server/lib/held-notifications.mjs).
async function requestWake(agentId, nudgeText = null, asker = null, traceId = null, source = {}, { heldSince = null } = {}) {
  const agent = await fleetStore.getAgent(agentId)
  if (!agent) return { ok: false, delivered: false, skipped: true, reason: 'missing-agent' }
  if (agent.dead) return { ok: false, delivered: false, skipped: true, reason: 'dead-agent' }
  if (agent.human) return { ok: false, delivered: false, skipped: true, reason: 'human-agent' }
  // An explicit hosted route selects one transport. The platform owns its
  // session lifecycle; no daemon presence or fabricated process state is used.
  if (hostedEvents?.configured(agentId)) {
    const result = await hostedEvents.notify(agentId, source)
    if (traceId) controlPlaneTraces.append({ trace_id: traceId, component: 'server', operation: 'hosted-event.notify', status: result.ok ? (result.channel === 'claude-cloud-cli' ? 'cloud-queued' : 'callback-accepted') : 'not-accepted', detail: { agent: agentId, delivered: false, reason: result.reason || null, ...(result.channel ? { channel: result.channel } : {}) } })
    return result
  }
  // A Claude cloud agent that joined over the tailnet has the same single
  // transport: its turns are queued into its session. Its MCP socket can be open
  // while the session sits between turns, and a channel notice then reaches no
  // turn, so the channel is not tried first.
  if (await cloudMachineWake?.route(agentId)) {
    const result = await cloudMachineWake.notify(agentId, source)
    if (traceId) controlPlaneTraces.append({ trace_id: traceId, component: 'server', operation: 'cloud-machine.notify', status: result.ok ? 'cloud-queued' : 'not-accepted', detail: { agent: agentId, delivered: false, reason: result.reason || null, channel: 'claude-cloud-cli' } })
    return result
  }
  if (isReservedShellAgent(agent)) {
    spawnLibrarian.observeLiveness({
      type: 'agent-liveness',
      agent_id: agentId,
      state: 'spawning',
      reason: 'reserved shell has not logged in yet',
      ts: new Date().toISOString(),
    })
    // A shell inside its login deadline is STILL STARTING and is nobody's
    // business: its process is being made right now, and reporting `no-channel`
    // would race `ensure-process` against the mint that is already running.
    //
    // Past the deadline it is not starting, it has FAILED to start -- and it is
    // then an agent with no MCP socket, which is exactly `no-channel` and
    // exactly what a hibernating agent is. So it falls through to the same
    // report every other channel-less agent gets, and the daemon chooses the
    // remedy.
    //
    // WHAT THIS RETURN WAS DOING WRONG: selecting a remedy. The server's whole
    // job on this path is to report a fact about its own socket and choose
    // nothing -- docs/notifications-and-liveness.md, "No remedy selection by the
    // server" -- and returning here chose "do nothing" for 1,675 rows. Measured
    // 2026-09-12: 5 of 5 sampled pending shells were holding mail accepted and
    // never announced, 18 messages, oldest eight days, three of them Skip's.
    //
    // `last_seen` is the right clock for this ONE question and not for liveness:
    // the reserve-shell handler writes it at the moment the shell is reserved,
    // so its age IS the age of the reservation. (See docs/naming-errata.md on
    // why it answers nothing else.)
    if (reservedShellStillStarting(agent)) {
      if (traceId) {
        controlPlaneTraces.append({
          trace_id: traceId,
          component: 'server',
          operation: 'wake.request',
          status: 'pending-shell',
          detail: { agent: agentId },
        })
      }
      return { ok: true, delivered: false, status: 'pending-shell', reason: 'reserved-shell' }
    }
  }
  if (!nudgeText) return { ok: false, delivered: false, skipped: true, reason: 'no-notification-text' }
  const notification = await publishAgentNotification(agent, nudgeText, traceId, source)
  if (!notification.ok) {
    const held = serverRuntimeConfig.broker ? heldNotifications.hold({ agentId, text: nudgeText, asker, traceId, source, reason: notification.error || notification.reason, heldSince }) : null
    const status = held?.held ? 'notification-held' : 'notification-not-published'
    if (traceId) controlPlaneTraces.append({ trace_id: traceId, component: 'server', operation: 'wake.request', status, detail: { agent: agentId, reason: notification.reason, error: notification.error || null, ...(held ? { held_since: held.heldAt, held_refused: held.refused || null } : {}) } })
    return { ok: false, delivered: false, status, reason: notification.reason, ...(notification.error ? { error: notification.error } : {}), ...(held?.held ? { heldSince: held.heldAt } : {}), ...(held?.refused ? { heldRefused: held.refused } : {}) }
  }
  // Delivered means the agent's MCP acknowledged it, which happens on the
  // broker and is not waited for here. What the server reports is whether
  // anyone is reading this agent's notifications; the daemon owns the remedy
  // (start a process for `no-channel`, suggest a restart for `channel-silent`).
  // An agent with no daemon route is not woken: `reportNotificationSymptom`
  // records the symptom and stops, as a missing route always has.
  let channelHealth = null
  try {
    channelHealth = await fleetBroker.readerHealth(agentId)
  } catch (error) {
    channelHealth = { symptom: 'unknown', observed_at: new Date().toISOString(), reason: error?.message || String(error) }
    if (traceId) controlPlaneTraces.append({ trace_id: traceId, component: 'server', operation: 'notify.reader', status: 'unknown', detail: { agent: agentId, error: error?.message || String(error) } })
  }
  const symptom = channelHealth.symptom === 'unknown' ? null : channelHealth.symptom
  const recipientRuntime = runtimeStatusStore.project(agent)
  const report = symptom ? await reportNotificationSymptom(agent, symptom, traceId, channelHealth.observed_at) : null
  const wakeRequest = symptom === 'no-channel' && recipientRuntime.status === 'hibernating' && report
    ? report : null
  const status = symptom ? 'symptom-reported' : 'notification-published'
  if (traceId) controlPlaneTraces.append({ trace_id: traceId, component: 'server', operation: 'wake.request', status, detail: { agent: agentId, symptom, class: notification.class } })
  return { ok: true, delivered: false, status, channel_health: channelHealth, ...(symptom ? { symptom } : {}), ...(wakeRequest ? { wake_request: wakeRequest } : {}) }
}

// Coalesce a retried fleet operation onto the attempt already running.
//
// Two frames carrying the same `operation_id` are the SAME logical operation --
// that is what the id means -- so the work behind them must run once. The
// completed-result check below (getTransportOperationResult) only recognises an
// operation that already FINISHED, because its row is written by reply()/error()
// after the handler returns. Nothing marked "in flight", so a retry that landed
// while the first attempt was still running ran the whole handler a second time.
//
// 2d408dcd4 fixed this for `spawn` alone, inline, and _chatTempInflight does the
// same job for chat. Fixing `delegate` the same way would have been the third
// copy of one guard with the other 79 operation types still exposed, so the
// guard lives here instead, once, for every type.
//
// What it cost while it was missing (2026-08-17): one delegate() of a recurring
// task produced FOUR notifications -- two `delegate` events with consecutive ids
// from the two runs, then two `timer` events, because each run also wrote a
// pending reminder with the same fire_at and both later fired.
//
// The second frame does not share the first frame's reply: it waits, then
// re-dispatches, and the completed-result check answers it from storage against
// its OWN request id. That is why this awaits the recorded result rather than
// just the handler -- reply() fires the record write without awaiting it, so
// "the handler returned" does not yet mean "the result is readable".
const _fleetOperationInflight = new Map() // operation_id -> in-flight attempt

async function handleFleetWsMessage(ws, msg) {
  const inflightKey = msg?.operation_id || msg?.fleet_operation?.operation_id || null
  if (!inflightKey) return dispatchFleetWsMessage(ws, msg)

  const prior = _fleetOperationInflight.get(inflightKey)
  if (prior) {
    // Swallowed deliberately: the first attempt's failure is reported to the
    // first attempt's caller. This frame only needs it to be OVER before asking
    // storage what happened.
    await prior.catch(() => {})
    return dispatchFleetWsMessage(ws, msg)
  }

  const attempt = (async () => {
    try {
      return await dispatchFleetWsMessage(ws, msg)
    } finally {
      // Settle only after the result row is durable, so a retry awaiting this
      // promise cannot read back "no result yet" and re-run the work.
      await msg._fleetResultRecorded?.catch?.(() => {})
    }
  })()
  _fleetOperationInflight.set(inflightKey, attempt)
  try {
    return await attempt
  } finally {
    if (_fleetOperationInflight.get(inflightKey) === attempt) _fleetOperationInflight.delete(inflightKey)
  }
}

async function dispatchFleetWsMessage(ws, msg) {
  const { id, type } = msg
  const access = ws._fleetAccess
  const bindingEpoch = msg[FLEET_FRAME_ACCESS_EPOCH]
  if (access?.required && (bindingEpoch !== access.epoch || !mayUseFleetSocket(access.request))) return
  const acceptBinding = () => {
    if (access?.required && access.epoch === bindingEpoch
      && (type === 'login' || (type === 'register' && msg.human))) {
      access.active = mayUseFleetSocket(access.request)
      if (access.active) sendDaemonCapabilitiesSnapshot(ws)
    }
  }
  const operationEnvelope = msg.fleet_operation || null
  if (operationEnvelope) {
    if (operationEnvelope.operation_type !== type) {
      throw new Error(`fleet operation envelope type ${operationEnvelope.operation_type} does not match message type ${type}`)
    }
    if (!['durable', 'ephemeral'].includes(operationEnvelope.delivery_class)) {
      throw new Error(`fleet operation ${type} has invalid delivery class ${operationEnvelope.delivery_class}`)
    }
  }
  const clientOperationId = msg.operation_id || operationEnvelope?.operation_id || null
  const reply = (result) => {
    acceptBinding()
    if (clientOperationId && fleetStore) {
      // Still not awaited here -- the reply must not wait on the record write.
      // It is PARKED on the message so the coalescing wrapper above can await it
      // before releasing a retry, which is what makes the completed-result check
      // below reliable for the second frame.
      msg._fleetResultRecorded = fleetStore.recordTransportOperationResult(clientOperationId, type, 'result', result, operationEnvelope)
        .catch(e => console.error(`[fleet-ws] record transport result failed for ${clientOperationId}: ${e?.message || e}`))
    }
    if (id) {
      sendFleetResponseFrame(ws, { id, result })
      msg._fleetReplied = true
    }
  }
  const error = (err) => {
    if (!id) return
    const payload = err && typeof err === 'object'
      ? {
          message: err.message || String(err),
          code: err.code,
          reason: err.reason,
          ...(err.payload ? { payload: err.payload } : {}),
        }
      : err
    if (clientOperationId && fleetStore) {
      // Parked for the coalescing wrapper, same as the result path above.
      msg._fleetResultRecorded = fleetStore.recordTransportOperationResult(clientOperationId, type, 'error', payload, operationEnvelope)
        .catch(e => console.error(`[fleet-ws] record transport error failed for ${clientOperationId}: ${e?.message || e}`))
    }
    if (err && typeof err === 'object') {
      sendFleetResponseFrame(ws, {
        id,
        error: payload,
      })
      msg._fleetReplied = true
    } else {
      sendFleetResponseFrame(ws, { id, error: err })
      msg._fleetReplied = true
    }
  }

  if (!fleetStore) { error('fleet store unavailable'); return }
  if (type === 'report-close' && msg.choiceAnswer !== undefined &&
      (!msg.task_id || !msg.close || !ws._tldaHumanId || ws._tldaAgentId || ws._tldaHumanId !== msg.agent)) {
    // Check before returning a durable reply cached on another connection.
    if (id) sendFleetResponseFrame(ws, { id, error: 'A choice answer requires the task ID and the assignee’s browser session' })
    return
  }
  if (['chat', 'amend'].includes(type) && msg.metadata?.client_request_key) {
    const previous = await fleetStore.getChatRequestResult(msg.metadata.client_request_key, msg.metadata.client_request_hash)
    if (previous?.conflict) throw Object.assign(new Error('request_id was already used with different arguments'), { code: 'request-id-conflict' })
    if (previous) {
      if (ws._authorizeFleetRecipients) await ws._authorizeFleetRecipients(previous.recipients)
      reply(previous.result)
      return
    }
  }
  if (clientOperationId) {
    try {
      if (operationEnvelope) await fleetStore.beginTransportOperation(operationEnvelope)
      const previous = await fleetStore.getTransportOperationResult(clientOperationId, type)
      if (previous?.kind === 'error') {
        sendFleetResponseFrame(ws, { id, error: previous.payload })
        msg._fleetReplied = true
        return
      }
      if (previous?.kind === 'result') {
        // A durable login replay after an ACK-loss reconnect must claim the new
        // socket even though the logical login lifecycle already completed on
        // the old one. The operation envelope was matched above, so this is the
        // same authenticated claim, not trust in the query parameter.
        if (type === 'login' && msg.agent_id && previous.payload?.agent?.id === msg.agent_id) {
          // A completed transport result does not authorize reconnecting an
          // identity that was retired afterwards. Normal login refuses a
          // missing or dead row and so must a replay of one, before its route
          // is normalized and before any socket is bound to it
          // (pic-route-reviewer, 9995201).
          const current = await fleetStore.getAgent(msg.agent_id)
          if (!current || current.dead) {
            sendFleetResponseFrame(ws, { id, error: { message: `login replay refused: no live agent "${msg.agent_id}"` } })
            msg._fleetReplied = true
            return
          }
          let replayRoute
          try {
            replayRoute = loginDaemonRouteProof(msg)
            // Compared against the recorded route, so it has to be the route
            // normal login would have recorded for this agent.
            if (replayRoute) replayRoute = cloudLoginRouteForAgent(replayRoute, current, serverRuntimeConfig.cloudMachines || {})
          } catch (e) {
            sendFleetResponseFrame(ws, { id, error: { message: e.message || String(e) } })
            msg._fleetReplied = true
            return
          }
          if (!replayRoute?.daemon_key || replayRoute.daemon_key !== previous.payload.agent.route_daemon_key) {
            sendFleetResponseFrame(ws, { id, error: { message: 'login replay daemon route does not match the completed claim' } })
            msg._fleetReplied = true
            return
          }
          agentFleetConnections.set(msg.agent_id, ws)
          ws._tldaAgentId = msg.agent_id
          ws._tldaLaunchPrincipal = msg.agent_id
          if (daemonless(replayRoute.daemon_key)) daemonlessSeatPresence.attach(ws, msg.agent_id)
        }
        acceptBinding()
        sendFleetResponseFrame(ws, { id, result: previous.payload })
        msg._fleetReplied = true
        return
      }
    } catch (e) {
      error(e)
      return
    }
  }

  if (type === 'lecture-recording-proposal') {
    const actor = ws._tldaAgentId || null
    if (!actor) { error('lecture recording proposal requires an authenticated fleet-agent connection'); return }
    const projectName = typeof msg.project === 'string' ? msg.project.trim() : ''
    const recordingId = typeof msg.recording_id === 'string' ? msg.recording_id.trim() : ''
    if (!projectName || !await readProject(projectName)) { error('lecture recording proposal requires an existing project'); return }
    if (!/^[A-Za-z0-9._-]+$/.test(recordingId)) { error('lecture recording proposal has an invalid recording id'); return }
    const dir = join(getProjectDir(projectName), 'recordings')
    const metaPath = join(dir, `${recordingId}.json`)
    if (!existsSync(metaPath)) { error('recording not found'); return }
    try {
      const recording = JSON.parse(readFileSync(metaPath, 'utf8'))
      reply(writeCandidateClip(dir, recording, { startMs: msg.start_ms, endMs: msg.end_ms }, actor))
    } catch (e) {
      error(e)
    }
    return
  }

  if (type === 'notify') {
    try {
      if (msg.action === 'dismiss') {
        if (!msg.id) throw new Error('notify dismiss requires id')
        dismissItem(msg.userId, msg.id)
        reply({ ok: true, action: 'dismiss', id: msg.id })
      } else {
        const item = raiseItem(msg.userId, msg.item)
        reply({ ok: true, action: 'raise', item })
      }
    } catch (e) {
      error(e)
    }
    return
  }

  if (type === 'items') {
    const userId = msg.userId || SERVER_OWNER_ID
    reply({ userId, items: unexpiredItemsFor(userId) })
    return
  }

  if (type === 'suggestions-get') {
    reply({ suggestions: flattenSuggestions() })
    return
  }

  if (type === 'suggestions-set') {
    const { agentId, suggestions } = msg
    if (!agentId) { error('Missing agentId'); return }
    if (!Array.isArray(suggestions)) { error('Missing suggestions array'); return }
    if (suggestions.length === 0) _suggestions.delete(agentId)
    else _suggestions.set(agentId, suggestions.map(s => ({ ...s, from: agentId })))
    refreshSuggestionItems(agentId, _suggestions.get(agentId) || [])
    broadcastEvent('suggestions', { suggestions: flattenSuggestions() })
    reply({ ok: true })
    return
  }

  if (type === 'prefs-get-all') {
    if (!msg.user || typeof msg.user !== 'string') { error('prefs-get-all requires user'); return }
    reply(await fleetStore.getAllFleetPrefs(msg.user))
    return
  }

  if (type === 'prefs-set') {
    if (!msg.user || typeof msg.user !== 'string') { error('prefs-set requires user'); return }
    if (!msg.key || typeof msg.key !== 'string') { error('prefs-set requires key'); return }
    if (msg.value === undefined) { error('prefs-set requires value'); return }
    if (msg.key === DECK_DEPTH_PREF && !mayWriteDeckDepth(ws, msg.user)) {
      error('Deck display depth can only be changed by that human in the app'); return
    }
    await fleetStore.setFleetPref(msg.user, msg.key, msg.value)
    reply({ ok: true })
    return
  }

  if (type === 'reanimate') {
    if (!msg.agent) { error('reanimate requires agent'); return }
    try {
      const result = await reanimateAgent(msg.agent)
      reply(result)
    } catch (e) {
      error(e)
    }
    return
  }

  if (type === 'mark-dead') {
    const agentId = msg.agent_id || msg.agent
    if (!agentId) { error('mark-dead requires agent'); return }
    try {
      await markAgentDeadAndRetire(agentId, msg.reason || 'mark-dead')
      // F4: the death emits (actor from the caller when supplied).
      await emitAgentDiedEvent({
        share: event => fleetStore.share(event),
        agentId,
        path: 'ws-mark-dead',
        actor: msg.actor,
        serverOwnerId: SERVER_OWNER_ID,
      })
      clearEphemeralState(agentId)
      // Pass the id — a no-arg broadcast queues nothing and the death never
      // reaches browsers (ghost rows; see failServerMintShell).
      broadcastState(agentId)
      reply({ ok: true })
    } catch (e) {
      error(e)
    }
    return
  }

  if (type === 'fleet-roster-truth') {
    const agents = await fleetStore.getAliveAgents?.() || []
    const totals = await fleetStore.getAgentSummary?.() || { total: agents.length }
    reply({
      totals,
      agents: agents.slice(0, Math.max(1, Math.min(Number(msg.limit) || 50, 500))).map(agentWithDaemonCapabilities),
      shown: Math.min(agents.length, Math.max(1, Math.min(Number(msg.limit) || 50, 500))),
      matched: agents.length,
      wholeFleet: totals,
    })
    return
  }

  if (type === 'agents-page') {
    const page = await fleetStore.getAliveAgentsPage({
      limit: msg.limit,
      cursor: msg.cursor || null,
    })
    const pageAgents = page.agents || []
    const subscriptionsByOwner = await fleetStore.getSubscriptionsByOwners?.(pageAgents.map(agent => agent.id)) || {}
    reply({ ...page, agents: pageAgents.map(agent => agentWithSubscriptions(agentWithDaemonCapabilities(agent), subscriptionsByOwner)), totals: await fleetStore.getAliveAgentCounts(rosterCountInputs()) })
    return
  }

  if (type === 'agent-contacts') {
    const recipientId = ws._tldaHumanId || ws._tldaAgentId
    if (!recipientId) { error('agent-contacts requires a logged-in reader'); return }
    reply({ contacts: await fleetStore.getLatestContactsTo(recipientId) })
    return
  }

  if (type === 'tasks-page') {
    const page = await fleetStore.getActiveTasksPage({
      limit: msg.limit,
      cursor: msg.cursor || null,
    })
    reply({ ...page, total: await fleetStore.getActiveTaskCount() })
    return
  }

  // ---- Timer countdown widget (timer-set / timer-fire / timer-cancel) ----
  // Bridges the `timer` event the viewer renders as a live ticking bubble. Used
  // by both the MCP timer() tool and a bot's action countdowns — same wire
  // format, so bots speak the same language as real agents. timer-set stores +
  // broadcasts a pending timer; timer-fire/cancel patches it to a terminal state.
  if (type === 'timer-set') {
    const { agent, message, fire_at, to: toAgent, repeat_seconds, expires_at, task_id, trace_id } = msg
    // Address the countdown to the conversation it belongs to (e.g. the agent
    // being handed off). A chat panel only renders events whose from/to matches
    // its target agent, so a countdown hardcoded to the server owner never
    // appears in the panel the requester triggered it from.
    const { from, to } = await resolveTimerParticipants({
      agent,
      toAgent,
      findAgent: fleetStore.findAgent?.bind(fleetStore),
      fallbackOwner: SERVER_OWNER_ID,
    })
    const metadata = {
      pending: true,
      fire_at,
      message,
      ...(repeat_seconds ? { repeat_seconds: Number(repeat_seconds) } : {}),
      ...(expires_at ? { expires_at } : {}),
      ...(task_id ? { task_id } : {}),
      ...(trace_id ? { trace_id } : {}),
    }
    const event = await fleetStore.share({ type: 'timer', from, to, text: `⏱ ${message}`, metadata })
    await serverTimerScheduler?.refresh()
    reply({ ok: true, id: event.id })
    return
  }
  if (type === 'timer-fire' || type === 'timer-cancel') {
    const eventId = msg.event_id
    const state = type === 'timer-cancel' ? 'cancelled' : 'fired'
    if (eventId == null) {
      reply(timerTerminalInputFailureResult({ state, eventId }))
      return
    }
    const event = await fleetStore.getEventById(Number(eventId))
    if (!event) {
      reply(timerTerminalInputFailureResult({ state, eventId }))
      return
    }
    try {
      const result = state === 'cancelled'
        ? await serverTimerScheduler.cancel(Number(eventId))
        : await serverTimerScheduler.fire(Number(eventId), { message: msg.message })
      reply(result)
    } catch (e) {
      reply(timerDeliveryFailureResult({ state, eventId, error: e }))
    }
    return
  }

  if (type === 'subagent-observed' || type === 'native-subagent-provenance') {
    const parentAgentId = msg.parent_agent_id || null
    if (!parentAgentId) { error('subagent-observed requires parent_agent_id'); return }
    const parent = await fleetStore.getAgent?.(parentAgentId)
    if (type === 'native-subagent-provenance') {
      const child = await fleetStore.getAgent(msg.child_agent_id)
      if (!parent || !child || child.parent_agent_id !== parent.id) {
        error('observed native child does not belong to the named parent')
        return
      }
      if (child.metadata?.native_subagent !== true) {
        await fleetStore.updateAgentMeta(child.id, { native_subagent: true })
        broadcastState(child.id)
      }
      reply({ ok: true, agent: agentWithDaemonCapabilities(await fleetStore.getAgent(child.id)) })
      return
    }
    if (!parent || parent.dead) { error(`subagent parent "${parentAgentId}" is not live`); return }

    const childAgentId = mintFleetId()
    const childPart = sanitizeNativeSubagentNamePart(msg.child_name)
    const requestedName = `${parent.friendly_name || parent.id}:${childPart}`
    let assignedName
    try {
      assignedName = await fleetStore.allocateFreshFriendlyName(requestedName, { excludeId: childAgentId })
    } catch (e) {
      error(e)
      return
    }
    const now = new Date().toISOString()
    const child = {
      id: childAgentId,
      parent_agent_id: parent.id,
      friendly_name: assignedName,
      cwd: parent.cwd || null,
      labels: [],
      registered_at: now,
      last_seen: now,
      dead: false,
      human: false,
      is_manager: false,
      metadata: { native_subagent: true },
    }
    try {
      await fleetStore.upsertAgent(child)
    } catch (e) {
      error(e)
      return
    }
    // A native subagent is minted here rather than through a shell reservation,
    // so this is its mint and this is where its subscription is written. The
    // call that used to be here named a method deleted on 7/28 and, being an
    // optional call, had been silently doing nothing ever since — the code has
    // been asking for a default subscription for four days with nothing
    // answering.
    await fleetStore.ensureSubscription?.({
      owner: child.id,
      query: DEFAULT_SUBSCRIPTION_QUERY,
      notificationPolicy: DEFAULT_SUBSCRIPTION_POLICY,
    })
    const stored = await fleetStore.getAgent?.(child.id) || child
    broadcastState(stored)
    reply({ ok: true, agent: agentWithDaemonCapabilities(stored) })
    return
  }

  if (type === 'native-subagent-notification-ack') {
    const parentAgentId = msg.parent_agent_id || null
    const childAgentId = msg.child_agent_id || null
    if (!parentAgentId || !childAgentId) {
      error('native-subagent-notification-ack requires parent_agent_id and child_agent_id')
      return
    }
    const result = await fleetStore.acknowledgeNativeSubagentNotifications?.(parentAgentId, childAgentId, msg.event_ids)
    reply({ ok: true, ...(result || { acknowledged: 0 }) })
    return
  }

  // The identity a Claude cloud session joins under: the legacy hosted binding
  // that already names it, else the one derived from its session id.
  if (type === 'cloud-identity') {
    let identity
    try { identity = await cloudJoin.identity(msg.session_id, msg.machine) } catch (e) { error(e.message); return }
    // `joined`: the row is already this session's under this machine, so the
    // session logs in without a reservation (which re-sends subscriptions).
    reply({ ok: true, ...identity })
    return
  }

  if (type === 'cloud-reassociate') {
    const request = ws._fleetAccess?.request
    if (!request || resolveIdentity(extractToken(request))?.kind !== 'operator') {
      error('cloud-reassociate requires operator admission'); return
    }
    try {
      const result = await cloudJoin.reassociate({ agentId: msg.agent_id, sessionId: msg.session_id,
        fromMachine: msg.from_machine, toMachine: msg.to_machine, apply: msg.apply === true })
      if (result.applied) { noteDaemonCapabilitiesChanged({ routes: true }); broadcastState(result.agentId) }
      reply({ ok: true, ...result })
    } catch (e) { error(e.message) }
    return
  }

  // A new cloud session started under a configured cloud machine's account,
  // and the agent it joins as; see createCloudLaunch.
  // The caller is the identity this connection logged in as, never one the
  // message names: a launch spends an account's sessions and records who asked.
  if (type === 'cloud-launch') {
    const launchedBy = ws._tldaLaunchPrincipal || null
    if (!launchedBy) { error('refused: cloud-launch requires a connection logged in as a fleet agent or person; this one is not'); return }
    let launched
    try {
      launched = await coalesceInflight(_cloudLaunchInflight, clientOperationId, () => cloudLaunch({ machine: msg.machine, name: msg.name, prompt: msg.prompt, launchedBy }))
    } catch (e) { error(e.message); return }
    reply({ ok: true, ...launched })
    watchCloudLaunch({ machine: msg.machine, session: launched.session_id, agentId: launched.agent_id, name: launched.name, launchedBy, sessionUrl: launched.session_url })
    return
  }

  if (type === 'register' || type === 'reserve-shell' || type === 'mint-shell') {
    // Prefer agent_id over id: the transport adapter stamps a correlation `id`
    // onto every message, so the real fleet id arrives as agent_id. Falling
    // back to id keeps direct WS callers that send id=fleet_id working. Reading
    // the bare `id` first here was the root cause of phantom UUID-keyed rows.
    const { agent_id, id: msgId, local_agent_id, name, pretty_name, labels, manager, metadata, machine_id, env_name, kind, fail_if_not_fresh } = msg
    const isShellReservation = type === 'reserve-shell' || type === 'mint-shell'
    if (type === 'register' && !msg.human) {
      error('register is only for human browser sessions; agents must use reserve-shell before startup and login after startup')
      return
    }
    if (isShellReservation && msg.human) {
      error('reserve-shell is only for agent spawn shells')
      return
    }
    let agentId = agent_id || msgId
    if (type === 'mint-shell') {
      agentId = agent_id || mintFleetId()
    }
    if (!agentId) { error('missing id'); return }
    // A cloud session may only reserve the identity cloud-identity gives it,
    // under the machine it joined with; see createCloudJoin.
    if (isShellReservation && metadata?.cloud_session_id !== undefined) {
      try { await cloudJoin.claim(agentId, metadata.cloud_session_id, metadata.cloud_machine) } catch (e) { error(e.message); return }
    }
    // Duplicate clients are allowed to coexist. Closing an existing socket here
    // is unsafe because fleet clients such as Todd auto-reconnect on close; two
    // same-identity clients then repeatedly kick each other off the server.
    if (!msg.human) {
      agentFleetConnections.set(agentId, ws)
      // Remember which agent owns this WS so we can clean up their
      // tlda-feedback subscriptions on close.
      ws._tldaAgentId = agentId
    }
    // Whatever this socket logged in as before, it now speaks for a reserved
    // or registered identity nobody logged in as.
    ws._tldaLaunchPrincipal = null
    const now = new Date().toISOString()
    const existing = await fleetStore.getAgent?.(agentId)
    // The friendly name is set once (first identity creation) and is thereafter owned
    // by rename/rotation. Re-login must NOT clobber it with the spawn name
    // — that would undo a lineage rotation. So only the *first* name is taken
    // from `name`; once set, it's preserved.
    const requestedName = name || null
    let assignedName = (existing && !existing.dead) ? (existing.friendly_name || requestedName) : requestedName
    const willSetName = (!existing?.friendly_name || existing?.dead) && requestedName
    if (willSetName) {
      if (type === 'mint-shell' && fail_if_not_fresh) {
        const collisions = await fleetStore.checkNameAvailable?.([requestedName], { excludeId: agentId, asFriendlyName: true }) || []
        if (collisions.length) {
          error(`Spawn name "${requestedName}" is unavailable: ${formatNameCollisions(collisions)}. Wake the existing agent.`)
          return
        }
      }
      const incomingLabels = Array.isArray(labels) ? labels : []
      if (incomingLabels.includes('bot') && incomingLabels.includes(requestedName)) {
        for (const holder of await fleetStore.getLiveAgentsByFriendlyName?.(requestedName) || []) {
          if (holder.id === agentId || holder.dead || holder.friendly_name !== requestedName) continue
          const holderLabels = Array.isArray(holder.labels) ? holder.labels : []
          if (!holderLabels.includes('bot') || !holderLabels.includes(requestedName)) continue
          // Rotate the previous holder off the name; do not kill it. Claiming a
          // name is a naming operation, and the row being displaced may be a
          // live bot. Skip: "the name rotation doesn't kill an agent — it wipes
          // their name, but it doesn't kill them."
          let rotated = null
          try { rotated = await fleetStore.allocateFreshFriendlyName(requestedName, { excludeId: holder.id }) } catch { rotated = null }
          console.log(`[register] rotating legacy bot row ${holder.id} off ${requestedName} → ${rotated || '(name cleared)'} so ${agentId} can claim it`)
          fleetStore.renameAgentFriendlyName(holder.id, rotated, { reason: 'name-claimed-by-new-holder' })
            .catch(e => console.warn(`[register] could not rotate ${holder.id} off ${requestedName}: ${e.message}`))
        }
      }
      try {
        assignedName = await fleetStore.allocateFreshFriendlyName(requestedName, { excludeId: agentId })
      } catch (e) {
        error(e.message)
        return
      }
      if (type === 'mint-shell' && fail_if_not_fresh && requestedName && assignedName !== requestedName) {
        error(`Spawn name "${requestedName}" is unavailable: mint-shell assigned "${assignedName || '(none)'}" instead. Wake the existing agent.`)
        return
      }
    }
    const agent = {
      id: agentId,
      friendly_name: assignedName || null,
      pretty_name: pretty_name ?? existing?.pretty_name ?? null,
      labels: labels || existing?.labels || [],
      registered_at: existing?.registered_at || now,
      last_seen: now,
      dead: false,
      human: !!msg.human,
      is_manager: !!manager,
      // `kind` is the harness an agent runs under. A human does not have one,
      // so it is dropped here rather than merged — and the merge is why that
      // matters: once stamped, `...existing?.metadata` carries it forward on
      // every later register, indefinitely.
      //
      // Observed on the live store: `fleet:skip`, `human: 1`, carrying
      // `{"kind":"claude"}` from a registration on or before 2026-07-21, still
      // there two months later with nothing re-registering it. The field it
      // would have been dated by, `registered_at`, was being overwritten by
      // every server restart, so when it arrived is not recoverable.
      metadata: (metadata || existing?.metadata || (kind && !msg.human))
        ? preserveRecordedLaunchMetadata(existing?.metadata, {
            ...(existing?.metadata || {}),
            ...(metadata || {}),
            ...(kind && !msg.human ? { kind } : {}),
          })
        : null,
    }
    // Shell reservation vs claim. The spawn flow reserves the identity as a
    // "shell" (msg.shell) before the agent process exists — addressable
    // (dead=0, in the not-dead registry) but NOT awake. The agent's login/claim
    // is a separate login message, handled below.
    if (isShellReservation) {
      agent.metadata = { ...(agent.metadata || {}), shell: true }
    } else if (agent.metadata?.shell) {
      // Human registration can replace a stale shell row. Clear the shell flag
      // explicitly because upsertAgent merges metadata via SQLite
      // json_patch, which DELETES a key only when the patch sets it to null —
      // omitting it would leave the old shell:true intact through the merge.
      agent.metadata = { ...agent.metadata, shell: null }
    }
    try {
      await fleetStore.upsertAgent(agent)
      if (agent.human) {
        ws._tldaAgentId = null
        // Cleared again at the rebinding itself: a login that ran while the
        // store write above was pending set a principal this socket no longer
        // speaks for.
        ws._tldaLaunchPrincipal = null
        humanPresence.attach(ws, agent.id)
      }
    } catch (e) {
      if (e.message?.includes('already taken')) {
        error(e.message)
        return
      }
      throw e
    }
    // "It's Mint writes it to the database." The subscription is declared in
    // daemon.yaml, read by the daemon — the machine that has the file — and sent
    // with the reservation. From here the row is live and mutable: "then you can
    // fucking change it at will."
    //
    // Written when the ROW IS CREATED, which is what mint means — not only for
    // spawn shells. A human registers through this same handler and never
    // reserves a shell, so gating on the reservation left Skip's own row with no
    // subscription and therefore no chat: caught on the preview, where his agent
    // came back with an empty list.
    //
    // Creation-only is also what keeps it a mint rather than a reconcile. An
    // agent that unsubscribes stays unsubscribed through every subsequent wake
    // and every re-register, because nothing refreshes the row.
    //
    // The server never reads daemon.yaml here. That is what makes this work on
    // Fly, which has no daemon.yaml because it runs no daemon.
    //
    // Once-per-agent is recorded on the agent rather than inferred from the row
    // being new. `!existing` was the wrong test for it: a spawn allocates the
    // fleet id and upserts the agent before any shell exists, so by the time the
    // reservation arrives the row it is testing for is one the spawn already
    // wrote. The condition was false for every agent minted that way, the write
    // was skipped, and there was no later chance — delivery has no floor, so
    // those agents heard nothing at all. Three keyed one-shot backfills in one
    // day were all repairs of this, each fixing the past and leaving the next
    // mint broken.
    //
    // The mark says the thing directly, so it does not depend on what order the
    // row happened to be created in, and it still only ever fires once.
    if (!existing?.metadata?.mintSubscriptionsWrittenAt) {
      for (const wanted of normalizeMintSubscriptions(msg.subscriptions)) {
        // A `doc:<name>` slot is a document monitor, as `subscribe` stores it.
        const docMatch = wanted.query.match(/^doc:([^\s]+)$/i)
        await fleetStore.ensureSubscription?.({
          owner: agentId,
          query: wanted.query,
          notificationPolicy: wanted.notification_policy,
          adapter: docMatch ? 'document_monitor' : 'subscription',
        })
        if (docMatch) tldaFeedback.arm(docMatch[1])
      }
      // The whole row, not just the mark: the upsert writes `human`, `dead` and
      // `last_seen` as given, so a partial row turned every new human browser
      // identity into an agent, and mail to that person was then refused as
      // having no daemon route.
      await fleetStore.upsertAgent({
        ...agent,
        metadata: { ...(agent.metadata || {}), mintSubscriptionsWrittenAt: now },
      })
    }
    const lifecycleLabel = agent.friendly_name || requestedName || agentId
    const eventType = isShellReservation ? 'lifecycle' : 'register'
    const eventText = isShellReservation
      ? `${lifecycleLabel} shell reserved`
      : `${lifecycleLabel} registered`
    void fleetStore.share?.({ type: eventType, agent_id: agentId, from: agentId, to: agentId, text: eventText })
    const storedAgent = await fleetStore.getAgent?.(agentId) || agent
    broadcastState(storedAgent)
    reply({
      ok: true,
      agent: storedAgent,
      ...(local_agent_id ? { local_agent_id } : {}),
      server_agent_id: storedAgent.id,
      assigned_name: storedAgent.friendly_name || null,
      requested_name: requestedName,
      name_changed: !!(requestedName && storedAgent.friendly_name && requestedName !== storedAgent.friendly_name),
    })
    return
  }

  // Login has two forms:
  // - agents claim a server-created shell by `agent_id`
  // - humans attach by `name`
  // Neither form creates a new identity.
  //
  // Identity here is SPECIFIED — read scratch/daemon-mint-sift.md (Skip,
  // 2026-07-24) before changing it. A mint id and a fleet id are different
  // things, and `fleet_id` is an optional fact that arrives asynchronously,
  // so "no fleet id yet" is a normal state and not an error to design around.
  if (type === 'login') {
    const { agent_id, name, labels, manager, metadata, kind, project } = msg
    let loginAgentId = agent_id || null
    if (loginAgentId) {
      const existing = await fleetStore.getAgent?.(loginAgentId)
      if (!existing) { error(`No live shell for agent "${loginAgentId}". Spawn must create the shell before login.`); return }
      if (existing.dead) {
        // The refusal is correct and stays. What is new is that it no longer
        // ends here: a process logging in for a retired identity is the only
        // evidence the server ever gets that the two authorities disagree, and
        // it used to be spent on an error the refused process cannot act on.
        //
        // A retired identity's process is one a kill did not reach, so it is
        // stopped here through the daemon it logged in from, with the session
        // it names, rather than left running and offered for reanimation.
        // Refused first: the stop waits on a daemon and the refusal must not.
        error(deadIdentityRefusal(existing))
        let loginDaemonKey = null
        try { loginDaemonKey = loginDaemonRouteProof(msg)?.daemon_key || null } catch { /* the stop falls back to the recorded route */ }
        void announceDeadIdentityLogin({
          store: fleetStore,
          chat: (...args) => fleetStore.chat(...args),
          event: record => fleetStore.insertEventRecord(record, { notify: false }),
          log: console,
          stop: async ({ daemonKey, agentId, tmuxSession }) => {
            if (daemonless(daemonKey)) throw new Error(`${daemonKey} runs no daemon, so nothing there holds this process`)
            return sendDaemonDurable(daemonKey, 'kill-session',
              { agent_id: agentId, ...(tmuxSession ? { tmux_session: tmuxSession } : {}) },
              { attemptTimeoutMs: 10_000, totalDeadlineMs: 20_000 })
          },
        }, existing, { daemonKey: loginDaemonKey, tmuxSession: typeof msg.tmux_session === 'string' ? msg.tmux_session : null })
        return
      }
      let routeProof
      try {
        routeProof = loginDaemonRouteProof(msg)
      } catch (e) {
        error(e)
        return
      }
      if (!routeProof?.daemon_key) {
        error(`Agent login for "${loginAgentId}" requires daemon route information.`)
        return
      }
      // A cloud account is the association established at join (or by the
      // ownership-verified operator correction), not a stale client setting.
      if (existing.metadata?.cloud_session_id && Object.hasOwn(serverRuntimeConfig.cloudMachines || {}, existing.metadata.cloud_machine)) {
        const account = existing.metadata.cloud_machine
        try {
          routeProof = cloudLoginRouteForAgent(routeProof, existing, serverRuntimeConfig.cloudMachines || {})
        } catch (e) { error(e.message || String(e)); return }
        if (metadata?.cloud_machine !== undefined && metadata.cloud_machine !== account) {
          error('Login cannot change a joined cloud account association'); return
        }
        if (metadata?.cloud_session_id !== undefined && metadata.cloud_session_id !== existing.metadata.cloud_session_id) {
          error('Login cannot change a joined cloud session'); return
        }
      }
      humanPresence.detach(ws)
      // Step 1 of the notification proposal: login is where the return notice
      // is handed over, because login is where the server hands an agent
      // everything else it missed. Until now the notice rode on the daemon's
      // wake payload, which is the second delivery route the design removes —
      // and the reanimate variant of it never arrived at all (§S1: it was
      // broadcast without a `wake_ack_id`, and every MCP drops such a frame).
      //
      // Computed from `existing`, before the upsert below sets `last_seen` to
      // now — after that the away duration is zero and the notice says nothing.
      //
      // A reanimate notice was parked for this agent and is handed over
      // whatever the timings; otherwise the notice is emitted only if the agent
      // was genuinely away — see `agentReturnNoticeIfAway`, which also excludes
      // a freshly minted shell that has never run. The MCP channel's own login
      // is excluded from both: it registers for pushes and ignores its reply.
      const handover = loginReturnNoticeHandover({
        pendingNotice: existing.metadata?.pendingReturnNotice || null,
        awayNotice: agentReturnNoticeIfAway(existing),
        isChannelLogin: msg.channel === true,
      })
      const pendingReanimateNotice = handover.consume ? (existing.metadata?.pendingReturnNotice || null) : null
      const returnNotice = handover.notice
      const now = new Date().toISOString()
      const agent = {
        ...existing,
        labels: withProjectLabel(labels || existing.labels || [], project),
        last_seen: now,
        dead: false,
        human: false,
        // Login also claims the persistent notification channel. A channel
        // claim carries no role authority, so omission preserves the seat.
        is_manager: manager === undefined ? !!existing.is_manager : !!manager,
        metadata: (metadata || existing.metadata || kind)
          ? preserveRecordedLaunchMetadata(existing.metadata, { ...(existing.metadata || {}), ...(metadata || {}), ...(kind ? { kind } : {}) })
          : null,
      }
      if (agent.metadata?.shell) {
        agent.metadata = { ...agent.metadata, shell: null }
      }
      // Handed over, so it is no longer pending. Clearing it here rather than
      // tracking delivery is deliberate: this is mail, not a liveness flag, and
      // the failure modes are asymmetric. A login that dies after replying
      // repeats the notice next time, which is harmless; keeping it until
      // something confirmed receipt would be a second delivery-state machine of
      // exactly the kind this design exists to remove.
      if (pendingReanimateNotice) {
        agent.metadata = { ...(agent.metadata || {}), pendingReturnNotice: null }
      }
      if (existing.metadata?.cloud_session_id && Object.hasOwn(serverRuntimeConfig.cloudMachines || {}, existing.metadata.cloud_machine)) {
        try {
          await fleetStore.commitCloudAgentLogin({ agent, expectedMachine: existing.metadata.cloud_machine,
            expectedSession: existing.metadata.cloud_session_id, daemonKey: routeProof.daemon_key })
        } catch (e) { error(e.message); return }
      } else {
        await fleetStore.setAgentDaemonRoute(loginAgentId, routeProof.daemon_key)
        await fleetStore.upsertAgent(agent)
      }
      scheduleCourseLockSync(routeProof.daemon_key)
      noteDaemonCapabilitiesChanged({ routes: true })
      agentFleetConnections.set(loginAgentId, ws)
      ws._tldaAgentId = loginAgentId
      if (daemonless(routeProof.daemon_key)) daemonlessSeatPresence.attach(ws, loginAgentId)
      // The one identity this socket logged in as, which a launch is
      // attributed to. A shell reservation or register binds an identity to
      // the socket too, without a login, and clears this.
      ws._tldaLaunchPrincipal = loginAgentId
      const stored = await fleetStore.getAgent?.(loginAgentId) || agent
      const storedAgent = agentWithDaemonCapabilities(await fleetStore.projectAgentDaemonRoute?.(stored) || stored)
      reply({ ok: true, agent: storedAgent, assigned_name: storedAgent.friendly_name || null, ...(returnNotice ? { return_notice: returnNotice } : {}) })
      void fleetStore.share?.({ type: 'login', agent_id: loginAgentId, from: loginAgentId, to: loginAgentId, text: `${agent.friendly_name || loginAgentId} logged in` })
      spawnLibrarian.observeLogin(await fleetStore.getAgent?.(loginAgentId) || agent)
      broadcastState(storedAgent)
      return
    }

    if (!name || typeof name !== 'string') { error('missing name'); return }
    const sanitized = name.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '')
    if (!sanitized) { error('invalid name'); return }
    // Find existing agent by friendly_name
    const agent = await fleetStore.getLiveHumanByFriendlyName(sanitized)
    if (!agent) {
      error(`No agent named "${sanitized}". Register first.`)
      return
    }
    await fleetStore.upsertAgent({ ...agent, last_seen: new Date().toISOString() })
    ws._tldaAgentId = null
    humanPresence.attach(ws, agent.id)
    // A name login names a fleet person; it authenticates no account.
    ws._tldaLaunchPrincipal = agent.id
    broadcastState(agent.id)
    reply({ id: agent.id, name: agent.friendly_name, human: !!agent.human })
    return
  }

  if (type === 'spawn') {
    const callerId = spawnCallerId(ws, msg)
    if (!callerId) { error('spawn requires a caller identity'); return }
    const caller = await fleetStore.getAgent?.(callerId)
    if (!caller) { error(`spawn caller ${callerId} is not registered`); return }
    try {
      reply(await coalesceInflight(_spawnInflight, clientOperationId, () => performSpawnRelay(caller, msg)))
    } catch (e) {
      error(e)
    }
    return
  }

  if (type === 'resolve-chat-recipients') {
    let filterAst
    try {
      filterAst = parseFilter(msg.to)
    } catch (e) {
      error(`bad filter "${msg.to}": ${e.message}`)
      return
    }
    reply({
      recipients: await fleetStore.resolveChatRecipients(filterAst, {
        from: msg.from || null,
        filter: msg.to || '',
      }),
    })
    return
  }

  if (type === 'store-agents-by-ids') {
    const ids = [...new Set((msg.ids || []).filter(id => typeof id === 'string' && id))]
    if (ids.length > 20) {
      error('store-agents-by-ids accepts at most 20 ids')
      return
    }
    reply(await fleetStore.getAgentsByIds(ids))
    return
  }

  if (type === 'resolve-agent') {
    reply({ agent: agentWithDaemonCapabilities(await fleetStore.findAgent(msg.agent) || null) })
    return
  }

  if (type === 'task-by-id') {
    if (!msg.task_id) {
      error('task-by-id requires task_id')
      return
    }
    reply({ task: await fleetStore.getTask(msg.task_id) || null })
    return
  }

  // The mint wait handle: poll the spawn mailbox the mint result names. An
  // unknown id is a status, not an error — polling a wrong or expired id is
  // normal use, and mailboxes are in-memory so a restart orphans them.
  if (type === 'spawn-mailbox') {
    if (!msg.mailbox_id) {
      error('spawn-mailbox requires mailbox_id')
      return
    }
    const entry = mailboxLibrarian.get(msg.mailbox_id) || null
    reply({
      ok: true,
      ...(await buildSpawnMailboxStatus(entry, { findAgent: (id) => fleetStore.findAgent(id) })),
      ...(!entry ? { mailbox_id: msg.mailbox_id } : {}),
    })
    return
  }

  // Append a follow-up to a task without transferring it. The fence is the
  // owner, the recording delegator, or a human; strangers are refused with
  // their names on the refusal. The owner is nudged only after arrival — a
  // pending owner reads the follow-up at pickup.
  if (type === 'task-append') {
    const { task_id, message, from: rawFrom } = msg
    if (!task_id) { error('task-append requires task_id'); return }
    if (!message) { error('task-append requires message'); return }
    const task = await fleetStore.getTask?.(task_id)
    if (!task) { error(`task not found: ${task_id}`); return }
    const callerRow = rawFrom ? await fleetStore.findAgent(rawFrom).catch(() => null) : null
    const caller = { id: callerRow?.id || rawFrom || null, human: !!callerRow?.human }
    const ownerRow = task.agent ? await fleetStore.findAgent(task.agent).catch(() => null) : null
    let outcome
    try {
      outcome = await appendTaskLifecycle({
        fleetStore,
        task,
        caller,
        message,
        ownerRow,
        operationId: clientOperationId,
        onNudge: async (agentId, text) => {
          try {
            const wake = await requestWake(agentId, text, caller.id)
            // Nudged = the notification was accepted by the broker; the MCP's
            // acknowledgement comes later and is not waited for.
            if (wake?.ok) return { nudged: true }
            return { nudged: false, reason: wake?.reason || 'nudge-skipped' }
          } catch (e) {
            // The append already landed: failing the reply would report failure
            // for a completed write (and poison retries with a replayed error),
            // so a dead wake path degrades to a reported skip, never silence.
            console.error(`[task-append] nudge failed for ${agentId}: ${e?.message || e}`)
            return { nudged: false, reason: 'nudge-error' }
          }
        },
      })
    } catch (e) {
      error(e.message)
      return
    }
    broadcastState()
    reply({
      ok: true,
      task_id: task.id,
      owner: task.agent,
      appended_chars: message.length,
      nudged: outcome.nudged,
      nudge_skipped: outcome.nudgeSkipped,
      ...(outcome.duplicate ? { duplicate: true } : {}),
    })
    return
  }

  // The id the system hands out everywhere -- `id:2923649` in inbox(), the
  // number chat() returns, the one approval_id and amend_id take -- is only a
  // real reference if it can be read back. This is the read.
  if (type === 'event-by-id') {
    const eventId = Number(msg.event_id)
    if (!Number.isSafeInteger(eventId) || eventId <= 0) {
      error('event-by-id requires a positive integer event_id')
      return
    }
    const original = await grantOpenedEventReaderRefs(await fleetStore.getEventById(eventId), ws._tldaAgentId || null)
    if (!original || original.type !== 'chat') {
      reply({ event: original || null })
      return
    }
    const amend = await fleetStore.getLatestAmendForEvent(eventId)
    reply({
      event: amend
        ? {
            ...original,
            text: amend.text,
            metadata: {
              ...(amend.metadata || {}),
              // The amend replaces the text. The files stay the original's
              // unless the amend brought its own, and the per-reader refs
              // that let a daemonless reader fetch them live on the original:
              // dropping them left even an addressed cloud recipient with only
              // the upload line.
              ...(amend.metadata?.inline_attachments ? {} : original.metadata?.inline_attachments ? { inline_attachments: original.metadata.inline_attachments } : {}),
              ...(original.metadata?.recipient_refs || amend.metadata?.recipient_refs
                ? { recipient_refs: { ...(original.metadata?.recipient_refs || {}), ...(amend.metadata?.recipient_refs || {}) } }
                : {}),
              original_event_id: original.id,
              amended_by_event_id: amend.id,
            },
          }
        : original,
    })
    return
  }

  if (type === 'task-events') {
    if (!msg.task_id) {
      error('task-events requires task_id')
      return
    }
    reply({ events: await fleetStore.getEventsForTask(msg.task_id) })
    return
  }

  if (type === 'active-task-by-agent') {
    if (!msg.agent) {
      error('active-task-by-agent requires agent')
      return
    }
    reply({ task: await fleetStore.getTaskByAgent(msg.agent) || null })
    return
  }

  // ---- jsonl-index: daemon pushes JSONL text entries for unified search ----
  if (type === 'jsonl-index') {
    const entries = msg.entries || []
    // Ack immediately (accept-on-queue), then index in the BACKGROUND. Historical
    // search-backfill is best-effort per sign-off (2026-07-22): the FTS insert must
    // not couple to the daemon's request health — a slow/large index batch delaying
    // this reply was timing out the daemon's `jsonl-index` request → WS flap. This
    // reply advances NO offset/liveness cursor on the daemon (that stays keyed to
    // `job-complete`), so the risk is bounded to SEARCH only. A background failure is
    // surfaced loudly (never silent) with its session_ids so the gap is detectable
    // and re-indexable.
    reply({ ok: true })
    measureHotOp('fleet-ws jsonl-index', `entries=${entries.length}`, () => fleetStore.insertSessionEntries(entries))
      .catch(e => recordJsonlIndexBgFailure('fleet-ws', entries, e))
    return
  }

  // ---- fleet-search-stats: small diagnostic surface for search corpus scale ----
  if (type === 'fleet-search-stats') {
    try {
      reply(await fleetSearchStore.getSearchStats())
    } catch (e) { error(e.message) }
    return
  }

  // ---- fleet-search: unified search across fleet events + session JSONL text ----
  if (type === 'fleet-search') {
    // Where a search's time went, by leg. The store calls log their own queue
    // and run; this says which leg waited on them and what the handler spent
    // around them (name stamping, filters, the reply), so a 40 s search with a
    // 1 s document leg names the other 39 (2026-11-30).
    const searchClock = { startedAt: performance.now(), at: performance.now(), phases: {} }
    const lap = name => {
      const now = performance.now()
      searchClock.phases[name] = (searchClock.phases[name] || 0) + (now - searchClock.at)
      searchClock.at = now
    }
    let searchContextForLog = null
    try {
      // Refuse oversized requests before resolving filters or starting a
      // worker query. Silent truncation breaks old clients' continuation tests.
      msg.limit = fleetSearchLimit(msg.limit)
      // `type:` names the KIND of result, the same on every surface that sends
      // here. `type:agent` is answered below with identity rows. A task is
      // the events that record it -- its delegation, updates, reports and
      // completion -- answered one row per task. A document is document
      // content and nothing from the event store. A message event type
      // (`type:chat`, `type:delegate`, ...) is that event type, as before.
      // Before this, `type:task` and `type:document` were compared to an
      // event's own type, which is never `task` and never `document`, so
      // both answered with nothing (diagnosis chat#10466576).
      const resultKind = msg.eventType === 'task' || msg.eventType === 'document' ? msg.eventType : null
      if (resultKind === 'task') {
        msg.eventTypes = SEARCH_RESULT_KINDS.task
        msg.eventType = undefined
        msg.eventOnly = true
      } else if (resultKind === 'document') {
        msg.eventType = 'document_content'
      }
      const taskCursor = normalizeTaskThreadCursor(msg.task_cursor)
      if (taskCursor && !msg.task_id) throw new Error('A task continuation cursor requires task_id.')
      const searchRequestContext = searchContextForLog = {
        requestId: `search:${randomUUID()}`,
        caller: String(msg.me || msg.agent || 'unknown'),
        surface: msg.searchSurface || (msg.historyOnly && msg.eventOnly ? 'thread-or-history' : 'search'),
        payload: {
          query: msg.query || '',
          limit: msg.limit || null,
          filterExpression: msg.filterExpression || null,
          agent: msg.agent || null,
          task_id: msg.task_id || null,
          task_cursor: taskCursor,
          agentQuery: msg.agentQuery || null,
          eventType: msg.eventType || null,
          eventTypes: msg.eventTypes || null,
          since: msg.since || null,
          before: msg.before || null,
          historyOnly: !!msg.historyOnly,
          eventOnly: !!msg.eventOnly,
          excludeToolActivity: !!msg.excludeToolActivity,
        },
      }
      const noMatch = '__fleet_search_no_match__'
      const currentSearchActor = () => {
        const me = String(msg.me || '').trim()
        if (!me) throw new Error('fleet-search requires caller identity for `me`')
        return me
      }
      // Names in the filter that match no agent at all. A query built on one can
      // only ever return zero rows, and zero rows is indistinguishable from
      // "nothing matched" — so the caller is told which name failed instead of
      // being left to conclude the history is empty.
      const unresolvedNames = new Set()
      // An agent expression resolves to the SPANS it names — who, and over what
      // interval — because a name binds at the point of use. `from:chief` names
      // whoever held `chief` when each message was sent, so the answer cannot be
      // a flat id set: one would have to blend every holder's traffic together
      // with nothing in the result to say which era a row belongs to.
      //
      // Both ends null is unconditional: an id, and `me`, name the same agent at
      // every instant.
      const unconditionalSpan = (id) => ({ id, from_ts: null, to_ts: null })
      const resolveAgentNode = async (node) => {
        if (!node) return []
        switch (node.t) {
          case 'lit': {
            // agentNodesInMessageFilter annotates every leaf before the query.
            // The post-filter runs this same function once per result row and
            // recipient; ignoring the annotation repeated the full selector
            // query dozens or hundreds of times for one search request.
            if (Array.isArray(node.spans)) return node.spans
            if (node.v?.startsWith?.('fleet:')) return [unconditionalSpan(node.v)]
            const spans = await fleetSearchStore.resolveAgentSpans({
              ...(node.selector || { fragment: node.v }),
              _requestContext: searchRequestContext,
            })
            if (!spans.length) unresolvedNames.add(node.v)
            return spans
          }
          case 'me': return [unconditionalSpan(currentSearchActor())]
          case 'and':
            return intersectAgentSpans(await resolveAgentNode(node.l), await resolveAgentNode(node.r))
          case 'or': return [...await resolveAgentNode(node.l), ...await resolveAgentNode(node.r)]
          case 'not':
            // Search-side negated agent sets are enforced by the post-filter.
            // Do not broaden the SQL prefilter to "all agents" here.
            return []
          default: return []
        }
      }
      // The ids those spans reach, which is the SQL prefilter's candidate set:
      // everyone the name ever pointed at. Deliberately a superset — the span
      // test narrows it where a row and its timestamp are both in hand.
      const collectPrefilterIds = async (node, out = new Set()) => {
        if (!node) return out
        switch (node.t) {
          case 'from':
          case 'to':
            for (const span of await resolveAgentNode(node.x)) out.add(span.id)
            break
          case 'lit':
          case 'me':
            for (const span of await resolveAgentNode(node)) out.add(span.id)
            break
          // Authors, so a superset of the rows the leaf admits, like a name.
          case 'model':
            for (const id of node.prefilterIds || []) out.add(id)
            break
          case 'and':
          case 'or':
            await collectPrefilterIds(node.l, out); await collectPrefilterIds(node.r, out)
            break
          case 'not':
            break
        }
        return out
      }
      const matchesAgentNode = async (node, id, timestamp) => {
        if (!node) return true
        switch (node.t) {
          case 'lit':
          case 'me': return agentSpansCover(await resolveAgentNode(node), id, timestamp)
          case 'and': return await matchesAgentNode(node.l, id, timestamp) && await matchesAgentNode(node.r, id, timestamp)
          case 'or': return await matchesAgentNode(node.l, id, timestamp) || await matchesAgentNode(node.r, id, timestamp)
          case 'not': return !await matchesAgentNode(node.x, id, timestamp)
          default: return false
        }
      }
      // `from:` and `<>` are message-direction operators. A session/task row's
      // agentId names its owner, not its sender; treating that owner as `from`
      // makes another agent's report look like a message authored by the owner.
      const rowFrom = (row) => row.from || null
      // `model:` resolves NOW, against the author's present model — the one
      // node type that does not bind at the row's timestamp, because
      // model-at-message-time is recorded nowhere (the events table has no
      // model column; only agents.metadata.model exists). Cached per request:
      // the post-filter runs once per row and the value cannot change
      // mid-search.
      const modelCache = new Map()
      const currentModelOf = async (id) => {
        if (!id) return null
        if (!modelCache.has(id)) {
          modelCache.set(id, (await fleetStore.getAgent(id))?.metadata?.model || null)
        }
        return modelCache.get(id)
      }
      // The recipient side is a SET, not a field: group send made one event carry
      // many recipients, so a `to:` leaf matches when ANY recipient satisfies it.
      // This read used to be `row.to`, a column group send deleted — which made
      // every `to:` leaf silently false, and with it `involving:` and a bare
      // token (their received half) and `<>` entirely, since both of its
      // disjuncts contain a `to:`.
      const matchesRecipient = async (node, row) => {
        for (const id of row.recipients || []) {
          if (await matchesAgentNode(node, id, row.timestamp)) return true
        }
        return false
      }
      const matchesMessageNode = async (node, row) => {
        if (!node) return true
        switch (node.t) {
          case 'from': return await matchesAgentNode(node.x, rowFrom(row), row.timestamp)
          case 'to': return await matchesRecipient(node.x, row)
          case 'lit':
          case 'me': return await matchesAgentNode(node, rowFrom(row), row.timestamp) || await matchesRecipient(node, row) || await matchesAgentNode(node, row.agentId, row.timestamp)
          case 'since': return !row.timestamp || row.timestamp >= node.v
          case 'before': return !row.timestamp || row.timestamp < node.v
          case 'type': return row.type === node.v || row.role === node.v
          case 'project': return row.project === node.v
          // The sender's present model — or the owner's where the row has no
          // sender, since a session or activity row belongs to its owner the
          // way a message belongs to its sender. Recipients never count:
          // `from:X & model:muse` means X is muse today, not that a muse
          // agent is merely copied. Exact value, case-insensitive: the
          // roster's `model:` token, evaluated per row rather than per agent.
          case 'model': {
            const author = rowFrom(row) || row.agentId || null
            const current = await currentModelOf(author)
            return matchesModelSelector(current, node.v)
          }
          // The id we hand out is the event id. A session row carries an id of
          // its own that nothing prints and nobody can reference, so `id:` is
          // false against one rather than matching a different numbering.
          case 'id': return row.source === 'fleet' && Number(row.id) === node.v
          case 'and': return await matchesMessageNode(node.l, row) && await matchesMessageNode(node.r, row)
          case 'or': return await matchesMessageNode(node.l, row) || await matchesMessageNode(node.r, row)
          case 'not': return !await matchesMessageNode(node.x, row)
          default: return false
        }
      }

      // Support lineage search: agents[] (array of fleet IDs to union)
      let searchAgent = msg.agents?.length ? msg.agents : msg.agent;
      const messageFilter = msg.filterExpression ? resultKindFilter(resultKind === 'document'
        ? documentResultFilter(parseFilter(msg.filterExpression))
        : parseMessageFilter(msg.filterExpression)) : null
      const projectFilter = documentProjectFilter(messageFilter)
      // Resolve every agent leaf ONCE, onto the tree, and send the tree to the
      // store so the filter is in the WHERE clause rather than applied to
      // whatever the LIMIT happened to return. `matchesMessageNode` below stays
      // the authority and still runs; this is what makes `limit` mean "limit
      // matching rows". See server/lib/message-filter-sql.mjs.
      if (messageFilter) {
        for (const node of agentNodesInMessageFilter(messageFilter)) {
          node.spans = await resolveAgentNode(node)
        }
        // `model:` resolves to the recorded model values its selector matches,
        // so the compiled filter can test it before the page is cut. Without
        // this the whole filter declined to compile and `model:` dropped rows
        // after the LIMIT had been spent, with nothing said about them.
        const modelNodes = []
        const walkModels = (node) => {
          if (!node) return
          if (node.t === 'model') modelNodes.push(node)
          else if (node.t === 'and' || node.t === 'or') { walkModels(node.l); walkModels(node.r) }
          else if (node.t === 'not') walkModels(node.x)
        }
        walkModels(messageFilter)
        // Only a `model:` every match must satisfy -- a term of the top-level
        // AND -- may narrow the read to its agents. Under an OR or a NOT its
        // agents are not a superset of the answer.
        const conjunctModels = new Set()
        const walkConjuncts = (node) => {
          if (node?.t === 'and') { walkConjuncts(node.l); walkConjuncts(node.r) } else if (node?.t === 'model') conjunctModels.add(node)
        }
        walkConjuncts(messageFilter)
        if (modelNodes.length) {
          const models = await fleetSearchStore.distinctAgentModels({ _requestContext: searchRequestContext })
          for (const node of modelNodes) {
            node.models = models.filter(model => matchesModelSelector(model, node.v))
            // A model few agents run is read as those agents' traffic: the
            // ids join the prefilter below, which walks each one on its own
            // indexes instead of testing every event in the store for an
            // author with that model. A model many agents run finds its page
            // quickly in the general walk and is left to it.
            if (!conjunctModels.has(node)) continue
            const ids = await fleetSearchStore.agentIdsWithModels(node.models, MODEL_PREFILTER_MAX_AGENTS, { _requestContext: searchRequestContext })
            if (ids.length <= MODEL_PREFILTER_MAX_AGENTS) node.prefilterIds = ids
          }
        }
      }
      if (messageFilter) {
        // KNOWN GAP, deliberate: this id union is a superset of the answer only
        // while every mention of a name is positive. `from:a | !from:b` matches
        // rows naming neither, and narrowing to {a} drops them. Left as it is
        // because removing the narrowing turns a filter that matches little
        // into a scan of the whole window on the events table (19.7 GB and
        // 5,515,168 rows on 2026-09-19; 13.09 GB on 2026-09-12), and a
        // negated agent term is rare where a slow read on Skip's box is not.
        // The compiled predicate above bounds everything else.
        const ids = [...await collectPrefilterIds(messageFilter)]
        if (ids.length) searchAgent = ids
      }
      // A bare `A <> B` is the whole of a thread read, and the pair test below
      // runs AFTER searchAll has limited. Over one busy participant's traffic a
      // page could therefore contain none of the pair's messages and come back
      // empty with the conversation intact underneath — measured at 0 of 4 on
      // page_size 5 while page_size 400 returned all four. So the pair goes to
      // the store, where it can bound the query instead of discarding its result.
      // Read pre-desugar: parseMessageFilter expands `between` into or/and/from/to.
      let betweenPair = null
      if (msg.filterExpression) {
        const sugared = parseFilter(msg.filterExpression)
        if (sugared?.t === 'between') {
          // The pair read bounds the QUERY, and it is bounded by id: the
          // desugared filter's own `from`/`to` leaves carry the spans, and the
          // compiled predicate and the evaluator both narrow what comes back.
          const a = [...new Set((await resolveAgentNode(sugared.l)).map(span => span.id))]
          const b = [...new Set((await resolveAgentNode(sugared.r)).map(span => span.id))]
          if (a.length && b.length) betweenPair = { a, b }
        }
      }
      // A typed name fragment (agent:/from:) resolves on the SERVER to the spans
      // it refers to — who held that name, and when. An empty match yields an
      // impossible id (an empty result set), NOT an unfiltered search.
      //
      // The spans travel to the store alongside the ids. This path carries no
      // filter expression, so there is no compiled predicate behind it; without
      // them the same name would bind lexically through `from:` and dynamically
      // here, and which answer you got would depend on how you phrased the
      // question.
      let resolvedAgentIds = []
      let searchAgentSpans = null
      if (msg.agent) resolvedAgentIds = (Array.isArray(msg.agent) ? msg.agent : [msg.agent]).filter(Boolean)
      const documentProjectSelector = resultKind === 'document' && msg.project && msg.agentResolve?.fragment === `project:${msg.project}`
      if ((msg.agentQuery || msg.agentResolve) && !documentProjectSelector) {
        const selector = { ...(msg.agentResolve || { fragment: msg.agentQuery }), _requestContext: searchRequestContext }
        const spans = await fleetSearchStore.resolveAgentSpans(selector)
        const ids = [...new Set(spans.map(span => span.id))]
        if (!ids.length) unresolvedNames.add(selector.fragment)
        searchAgent = ids.length ? ids : [noMatch];
        searchAgentSpans = spans.length ? spans : null
        resolvedAgentIds = ids
      }
      // Identity rows, not messages: one row per agent, which the browser
      // groups under Agents.
      const agentIdentityRows = async (ids) => {
        const agentRows = await fleetSearchStore.getAgentsByIds(ids)
        const agentById = new Map(agentRows.map(agent => [agent.id, agent]))
        return ids
          .map(id => agentById.get(id))
          .filter(Boolean)
          .map(agent => ({
            source: 'fleet',
            type: 'project_agent',
            id: agent.id,
            agent_id: agent.id,
            agentId: agent.id,
            from: agent.id,
            to: null,
            agentName: agent.friendly_name || null,
            agentNameNow: agent.friendly_name || null,
            prettyName: agent.pretty_name || null,
            friendly_name: agent.friendly_name || null,
            timestamp: agent.last_seen || agent.registered_at || '',
            latest_relevant_at: agent.last_seen || agent.registered_at || '',
            text: '',
            snippet: '',
            project: msg.project || null,
            cwd: agent.cwd || null,
            latest_activity: { source: 'agent', type: 'agent', summary: '' },
            status: { dead: !!agent.dead, last_seen: agent.last_seen || null, last_active: agent.last_active || null },
            thread: { agent: agent.id, query: `thread(agent: "${agent.id}")` },
          }))
      }
      // `type:agent` asks which AGENTS match, so the answer is agent rows and
      // nothing else. No event or document carries type `agent`, and the store
      // and document searches would only ever add other kinds of rows: the
      // name text narrows the agents instead of being matched against
      // messages, and an agent filter (`agent:`, `from:`) narrows them too.
      if (msg.eventType === 'agent') {
        const text = (msg.query || '').trim()
        const filtered = Array.isArray(searchAgent) ? searchAgent.filter(id => id !== noMatch) : resolvedAgentIds
        // What a typed name finds: the agents it names exactly (an id, a label,
        // a name held now or before), then those whose name contains it, so
        // `slate` finds `slate-lead-neon`.
        const named = text
          ? [...new Set([
              ...await fleetSearchStore.resolveAgentSelector({ fragment: text, _requestContext: searchRequestContext }),
              ...await fleetSearchStore.agentIdsByNameFragment(text, msg.limit || 50),
            ])]
          : null
        const narrowed = searchAgent || resolvedAgentIds.length ? filtered : null
        const ids = named === null && narrowed === null
          ? (await fleetStore.getAliveAgents()).slice(0, msg.limit || 50).map(agent => agent.id)
          : named && narrowed ? named.filter(id => narrowed.includes(id)) : named || narrowed || []
        const results = await stampNames(await agentIdentityRows(ids.slice(0, msg.limit || 50)))
        reply({ results, context: {}, unresolvedNames: [...unresolvedNames] })
        return
      }
      const hasText = (msg.query || '').trim().length > 0;
      lap('prepare')
      let results = resultKind === 'document' ? [] : await fleetSearchStore.searchAll(msg.query || '', {
        taskId: msg.task_id,
        taskCursor,
        limit: msg.limit, agent: searchAgent, agentSpans: searchAgentSpans, role: msg.role, type: msg.eventType, types: msg.eventTypes, since: msg.since, before: msg.before,
        // No keyword + an agent filter → return that agent's whole history
        // instead of FTS-matching the literal query text.
        agentOnly: msg.agentOnly ?? (!hasText && !!searchAgent),
        historyOnly: msg.historyOnly,
        eventOnly: msg.eventOnly,
        distinctTask: resultKind === 'task',
        excludeToolActivity: !!msg.excludeToolActivity,
        fromOnly: msg.fromOnly,
        between: betweenPair,
        messageFilterAst: messageFilter,
        _requestContext: searchRequestContext,
      })
      lap('fleet')
      let autoWindowSince = results.autoWindowSince || null
      let naturalResolvedIds = []
      if (hasText && (msg.naturalAgentQuery || msg.naturalAgentQueries?.length) && !searchAgent && !msg.filterExpression) {
        const naturalQueries = msg.naturalAgentQueries?.length ? msg.naturalAgentQueries : [msg.naturalAgentQuery]
        const resolvedNaturalTokens = new Set()
        const spans = (await Promise.all(naturalQueries.map(async query => {
          const trimmed = String(query || '').trim()
          const resolved = trimmed === 'me'
            ? [unconditionalSpan(currentSearchActor())]
            : await fleetSearchStore.resolveAgentSpans({
                ...(parseUnifiedAgentSelector(trimmed) || { fragment: trimmed }),
                _requestContext: searchRequestContext,
              })
          if (resolved.length) resolvedNaturalTokens.add(trimmed.toLowerCase())
          return resolved
        }))).flat()
        // Bare words in `naturalAgentQueries` are speculative name guesses on a
        // filterless search (`voice`, `table of contents`, `chiefsoso history`).
        // A word that names no agent is ordinary search text — adding it to
        // `unresolvedNames` made `searchFleet(..., { throwOnError: true })` in
        // the Search panel reject every text search with `Unknown conversation
        // names: ...` (chat#10504635). Near-miss filter keys (`sinse:30m`) are
        // already refused at parse time by `nearestFilterKey`.
        const ids = [...new Set(spans.map(span => span.id))]
        naturalResolvedIds = ids
        if (ids.length) {
          // Strip tokens that actually resolved to an agent so single-word names
          // without `[-_:~]` (`chiefsoso history`, `skip voice`) narrow that
          // agent's messages by the remaining text just like `chief~..3 consensus`.
          const naturalTextQuery = (msg.naturalTextQuery || '')
            .trim()
            .split(/\s+/)
            .filter(token => token && !resolvedNaturalTokens.has(token.toLowerCase()))
            .join(' ')
          const agentResults = await fleetSearchStore.searchAll(naturalTextQuery, {
            limit: msg.limit, agent: ids, agentSpans: spans, role: msg.role, type: msg.eventType, types: msg.eventTypes, since: msg.since, before: msg.before,
            agentOnly: !naturalTextQuery,
            historyOnly: msg.historyOnly,
            eventOnly: msg.eventOnly,
            distinctTask: resultKind === 'task',
            excludeToolActivity: !!msg.excludeToolActivity,
            _requestContext: searchRequestContext,
          })
          if (agentResults.autoWindowSince && (!autoWindowSince || agentResults.autoWindowSince > autoWindowSince)) {
            autoWindowSince = agentResults.autoWindowSince
          }
          const seen = new Set(results.map(r => `${r.source}:${r.id}`))
          for (const row of agentResults) {
            const key = `${row.source}:${row.id}`
            if (!seen.has(key)) {
              seen.add(key)
              results.push(row)
            }
          }
          results = results.sort((a, b) => (b.timestamp ?? '').localeCompare(a.timestamp ?? '')).slice(0, msg.limit || 50)
        }
      }
      // One filter for every row in the result, whatever source it came from.
      // Document rows are merged in below, AFTER this point, so when these two
      // passes were written inline here they applied to nothing but the store's
      // rows — `type:chat` returned 22 document rows out of 25.
      const applyRowFilters = async (rows) => {
        let out = msg.eventType ? rows.filter(r => r.type === msg.eventType || r.role === msg.eventType) : rows
        if (messageFilter) {
          const filtered = []
          for (const row of out) {
            if (await matchesMessageNode(messageFilter, row)) filtered.push(row)
          }
          out = filtered
        }
        return out
      }
      lap('agentNames')
      results = await applyRowFilters(results)
      lap('rowFilters')
      if (resultKind === 'task') {
        // One row per task: the first row of each task the page reached, which
        // is its best match for a text query and its newest event otherwise.
        const seenTasks = new Set()
        results = results.filter(row => {
          if (!row.task_id || seenTasks.has(row.task_id)) return false
          seenTasks.add(row.task_id)
          return true
        })
      }
      if (messageFilter && !resolvedAgentIds.length) resolvedAgentIds = [...await collectPrefilterIds(messageFilter)]
      const naturalAgentOnly = !!(msg.naturalAgentQueries?.length || msg.naturalAgentQuery) && !msg.naturalTextQuery && !msg.filterExpression
      // Identity rows, not messages: this list names WHICH agents the query
      // reached, which is an id question with no instant to bind at.
      if (naturalResolvedIds.length && !resolvedAgentIds.length) {
        resolvedAgentIds = naturalResolvedIds
      } else if (naturalAgentOnly && !resolvedAgentIds.length) {
        const naturalQueries = msg.naturalAgentQueries?.length ? msg.naturalAgentQueries : [msg.naturalAgentQuery]
        resolvedAgentIds = [...new Set((await Promise.all(naturalQueries.map(async query => {
          if (String(query || '').trim() === 'me') return [currentSearchActor()]
          return await fleetSearchStore.resolveAgentSelector({
            ...(parseUnifiedAgentSelector(query) || { fragment: query }),
            _requestContext: searchRequestContext,
          })
        }))).flat())]
      }
      const naturalMatchedAgent = naturalResolvedIds.length > 0 && !msg.eventType && !resultKind && !msg.eventOnly && !msg.historyOnly
      const agentIdentityQuery = naturalAgentOnly || naturalMatchedAgent || msg.agentIdentityQuery === true || msg.agentResolve?.scope === 'any'
      if (resultKind !== 'document' && agentIdentityQuery && (!hasText || naturalAgentOnly || naturalMatchedAgent)) {
        const identityLimit = naturalMatchedAgent && !naturalAgentOnly ? 10 : resolvedAgentIds.length
        results = [...await agentIdentityRows(resolvedAgentIds.slice(0, identityLimit)), ...results]
      }
      lap('identity')
      const excludesDocuments = (msg.eventType && resultKind !== 'document') || resultKind === 'task' || (messageFilter && filterExcludesSessions(messageFilter))
      if (hasText && !msg.historyOnly && !msg.eventOnly && !excludesDocuments) {
        // The date bound goes to this path too. `since`/`before` arrive as their
        // own fields rather than in the filter AST, so nothing else applies them
        // here — a `since: 1d` header sat over rows from weeks earlier. Bounding
        // in the store also means an out-of-window project costs no file reads.
        // The search child names the doc-history.db it feeds when it starts.
        if (!fleetSearchStore.docHistoryPath) await fleetSearchStore.ready()
        let documentRows = await applyRowFilters(await searchProjectContent(msg.query || '', {
          docHistoryPath: fleetSearchStore.docHistoryPath,
          limit: msg.limit || 50,
          currentProject: msg.currentProject || null,
          projectFilter,
          since: msg.since || null,
          before: msg.before || null,
        }))
        // `type:document` also answers from every past version: NOW and
        // REMOVED places with their pinned version links. It runs on the
        // search child, so the per-query bound that kills a slow child
        // applies to it. A plain search has no `type:` and is not changed.
        if (resultKind === 'document') {
          const { withDocumentHistory } = await import('./lib/doc-history-index.mjs')
          const history = await fleetSearchStore.searchDocHistory(msg.query || '', {
            limit: msg.limit || 50,
            projectFilter,
            since: msg.since || null,
            before: msg.before || null,
            headsFor: [...new Set(documentRows.map(row => row.project).filter(Boolean))],
            _requestContext: searchRequestContext,
          })
          documentRows = withDocumentHistory(documentRows, {
            rows: await applyRowFilters(history.rows),
            heads: history.heads,
          }, msg.limit || 50)
        }
        if (documentRows.length) {
          const identityHead = results.filter(r => r.type === 'project_agent')
          const bodyRows = results.filter(r => r.type !== 'project_agent')
          const seen = new Set(bodyRows.map(r => `${r.source}:${r.id}`))
          for (const row of documentRows) {
            const key = `${row.source}:${row.id}`
            if (!seen.has(key)) {
              seen.add(key)
              bodyRows.push(row)
            }
          }
          const bodyBudget = Math.max(0, (msg.limit || 50) - identityHead.length)
          results = [
            ...identityHead,
            ...bodyRows
              .sort((a, b) => {
                const scoreDelta = (b.score || 0) - (a.score || 0)
                if (scoreDelta) return scoreDelta
                return (b.timestamp ?? '').localeCompare(a.timestamp ?? '')
              })
              .slice(0, bodyBudget),
          ]
        }
      }
      lap('documents')
      results = await stampNames(results)
      lap('stampNames')
      const context = {}
      // A context window without explicit timestamps means the caller's own
      // page: the first 10 fleet rows. The MCP client used to fetch those
      // timestamps with one search and re-issue the whole search for context;
      // deriving them here makes that second full search unnecessary.
      const contextTimestamps = msg.context_timestamps?.length
        ? msg.context_timestamps
        : (msg.context_window > 0
          ? results.filter(r => r.source === 'fleet' && r.timestamp).slice(0, 10).map(r => r.timestamp)
          : [])
      for (const ts of contextTimestamps) {
        const ctx = await fleetSearchStore.getChatContext(ts, msg.context_window || 3)
        await stampNames(ctx.before); await stampNames(ctx.after)
        context[ts] = ctx
      }
      lap('context')
      // Which end of the matches a full page kept, so a caller can ask for
      // the rest instead of guessing. A text query is ranked. A history read
      // over an agent or a pair inside a time bound pages forward from the
      // bound's oldest row (_queryAgentEventsForSearch, _queryPairEventsForSearch);
      // every other history read keeps the newest rows.
      const pageWindow = messageFilter ? conjunctiveTimeWindow(messageFilter) : {}
      const pageBounded = !!(msg.since || msg.before || pageWindow.since || pageWindow.before)
      const pageAgentRead = !!betweenPair || (Array.isArray(searchAgent) ? searchAgent.length > 0 : !!searchAgent)
      const pageKept = hasText ? 'rank' : pageBounded && pageAgentRead ? 'oldest' : 'newest'
      const page = {
        kept: pageKept,
        ...(autoWindowSince ? { autoWindowSince, nextBefore: autoWindowSince, morePossible: true } : {}),
      }
      reply({
        results,
        context,
        page,
        ...(autoWindowSince ? { autoWindowSince, nextBefore: autoWindowSince, morePossible: true } : {}),
        unresolvedNames: [...unresolvedNames],
        ...(msg.task_id ? { task_id: msg.task_id, ...(taskCursor ? { task_cursor: taskCursor } : {}) } : {}),
      })
      lap('reply')
      recordSlowFleetSearch(searchClock, searchContextForLog, { rows: results.length, ok: true })
    } catch (e) {
      lap('failed')
      recordSlowFleetSearch(searchClock, searchContextForLog, { ok: false })
      error(e.message)
    }
    return
  }


  const previewForWake = (raw, max = 120) => {
    // Collapsed for the same reason as taskWakePreview: the notification is one
    // line, and a preview that carries newlines spills unmarked lines.
    const s = String(raw || '').replace(/\s+/g, ' ').trim()
    return s.length > max ? `${s.slice(0, max)}… (${s.length - max} more characters)` : s
  }
  // Reads the agent, so async — and the read is immediately property-accessed,
  // which is the `(await …)?.x` shape that must not be written as
  // `await …?.x`: that reads .metadata off a Promise and normalises undefined.
  const inboxStatusFor = async (agentId) => {
    const status = (await fleetStore.getAgent(agentId))?.metadata?.inboxStatus
    return normalizeInboxStatus(status)
  }
  const unreadPendingFor = (eventId, agentId) => fleetStore.isUnreadPending(eventId, agentId)
  const agentDisplayName = async (id) => (id ? (await fleetStore.getAgent?.(id))?.friendly_name || id : 'someone')
  const wakeText = ({ what, preview }) => `${NOTIFICATION_MARKER} Check your inbox(). You have ${what}${preview ? `: ${preview}` : '.'}`
  const chatWakeText = async (text, agentId, from) => wakeText({ what: `a message from ${await agentDisplayName(from)}`, preview: previewForWake(text) })
  const subscriptionBatchKey = (delivery) => `${delivery.recipient}\u0000${delivery.subscription_id}\u0000${delivery.notification_policy}`
  const reserveSubscriptionBatch = (delivery) => {
    // A subscription-less recipient resolves no deliveryDecision (null). Without
    // this guard the chat insert crashed here dereferencing null instead of
    // recording the bounded `no_direct_subscription` failure the entry already
    // carries. Measured 2026-09-21: `Cannot read properties of null (reading
    // 'delivery')` on a chat to a reanimated agent whose subscriptions death had
    // ended. Proven by `fleet-store-reanimate-messaging`: without the guard the
    // wire send to a subscription-less recipient rejects with that throw; with
    // it the receipt records `no_direct_subscription`.
    if (!delivery) return delivery
    if (delivery.delivery !== 'batched' || !delivery.notifyBy) return delivery
    const key = subscriptionBatchKey(delivery)
    const now = Date.now()
    let state = _subscriptionBatchWakes.get(key)
    if (!state || (Date.parse(state.notifyBy) || 0) <= now) {
      state = {
        key,
        recipient: delivery.recipient,
        subscriptionId: delivery.subscription_id,
        notifyBy: delivery.notifyBy,
        eventIds: new Set(),
        timer: null,
        preview: null,
        from: null,
        traceId: null,
        priority: null,
      }
      _subscriptionBatchWakes.set(key, state)
    }
    return { ...delivery, notifyBy: state.notifyBy, batch_key: key }
  }
  // `unreadCheck: false` for a reader the mail was not addressed to: read state
  // is kept only for the address today, so there is no row to ask. (Inbox and
  // read state as a per-reader subscription view is separate work; see
  // docs/messaging-broker.md.)
  const queueDirectSubscriptionBatchWake = ({ delivery, eventId, text, from, traceId, priority, unreadCheck = true }) => {
    if (delivery?.delivery !== 'batched' || !delivery.batch_key) return
    const state = _subscriptionBatchWakes.get(delivery.batch_key)
    if (!state) return
    state.unreadCheck = unreadCheck
    state.eventIds.add(eventId)
    state.preview ||= text
    state.from ||= from
    state.traceId ||= traceId
    state.priority ||= priority
    if (state.timer) return
    const delay = Math.max(0, Date.parse(state.notifyBy) - Date.now())
    state.timer = setTimeout(() => { void (async () => {
      _subscriptionBatchWakes.delete(state.key)
      let pending = !state.unreadCheck
      for (const id of state.eventIds) {
        if (pending) break
        if (await unreadPendingFor(id, state.recipient)) pending = true
      }
      if (!pending) return
      await requestWake(state.recipient, wakeText({
        what: `messages from ${await agentDisplayName(state.from)}`,
        preview: previewForWake(state.preview),
      }), state.from, state.traceId, {
        sourceEventIds: [...state.eventIds],
        priority: state.priority,
        subscriptionId: state.subscriptionId,
      })
    })().catch(e => console.error(`[wake] direct subscription batch wake failed for ${state.recipient}: ${e?.message || e}`)) }, delay)
    state.timer.unref?.()
  }

  if (type === 'amend') {
    // Amend = a NEW event of type 'amend' that REFERENCES the original chat
    // event (metadata.amends = <original id>). The original row is NEVER
    // mutated — fully immutable, an accountability trail. The client folds
    // amend events into their original message and renders the version (V{n})
    // stepper. Each version (original + each amend) carries its OWN
    // metadata.source — the { file, section, url } location a body was baked
    // from — so the file-section provenance chip reflects whichever version is
    // being viewed (an amend sent as a plain string has no source → no chip).
    const { from: rawFrom, event_id, message: text, inline_attachments, source } = msg
    if (!text) { error('missing message'); return }
    const resolveSingle = async (id) => {
      if (id === SERVER_OWNER_NAME) return SERVER_OWNER_ID
      const a = await fleetStore?.findAgent(id); return a ? a.id : null
    }
    const from = rawFrom ? (await resolveSingle(rawFrom) || rawFrom) : null
    if (!from) { reply({ ok: false, error: 'missing from' }); return }
    let target
    if (event_id != null) {
      target = await fleetStore.getEventById(Number(event_id))
      if (!target) { reply({ ok: false, error: `no message with id ${event_id}` }); return }
      // getEventById aliases the sender column to `from` (not `from_id`).
      if (target.from !== from) { reply({ ok: false, error: `message ${event_id} was not sent by you` }); return }
    } else {
      target = await fleetStore.getLatestChatFrom?.(from)
      if (!target) { reply({ ok: false, error: 'you have no message to amend' }); return }
    }
    // All amends chain off the ORIGINAL chat event. If the target is itself an
    // amend (agent passed an amend id), follow its reference to the original.
    const origId = (target.type === 'amend' && target.metadata?.amends) ? target.metadata.amends : target.id
    const orig = origId === target.id ? target : await fleetStore.getEventById(Number(origId))
    if (!orig || orig.type !== 'chat') { reply({ ok: false, error: `cannot resolve original message for ${target.id}` }); return }
    if (ws._authorizeFleetRecipients) await ws._authorizeFleetRecipients(orig.recipients || [])

    const ts = new Date().toISOString()
    const meta = {
      amends: orig.id,
      ...(msg.metadata?.client_request_key ? { client_request_key: msg.metadata.client_request_key, client_request_hash: msg.metadata.client_request_hash } : {}),
      ...(source ? { source } : {}),
      ...(inline_attachments ? { inline_attachments } : {}),
    }
    // One event per send means an amend now corrects the message every recipient
    // is reading. Under the old fan-out it bound to the first recipient's copy
    // and silently left the rest reading the unamended text.
    const inserted = await measureHotOp('fleet-ws amend event insert', `from=${from} to=${(orig.recipients || []).join(',')}`, () => fleetStore.insertEventRecord({
      type: 'amend',
      timestamp: ts,
      from,
      to: orig.recipients,
      text,
      metadata: meta,
      unread: true,
    }, { notify: false }))
    const amendId = Number(inserted.id)

    // An amend notifies. It used to insert silently and broadcast, so the only
    // thing that ever moved was the version stepper on a message already sitting
    // in the scrollback — nothing arrived, nothing badged, no inbox changed. An
    // agent answered Skip that way at 06:10:41 on 2026-08-22 and he spent the
    // next twenty minutes believing it had not replied.
    //
    // There is no read-state condition on this and there cannot be: nothing in
    // this app records whether a message was read, so "notify only if they had
    // already read it" is unimplementable. Skip: "nobody know if iv e read a
    // fucking message". A typo fix costing one notification is nothing next to
    // an answer costing twenty minutes of silence.
    //
    // Delivery is decided by the same machinery a chat uses, not a second path
    // beside it — so an agent that has set its own subscription to `hold` stays
    // held for amends too. The envelope is the original's resolved recipient
    // list: an amend is addressed to exactly the agents that received the
    // message it corrects. That makes `to:me` match on id, and it is narrower
    // than the original address for a label-based subscription, which is the
    // honest reading — the amend goes to those specific agents, not to whatever
    // the label means now.
    // An amend gets its own trace, for the same reason a chat has one: without
    // it the wake is unobservable in the control plane, and "did the
    // notification go out" is answerable only by watching a pane. A silent
    // notification path with no trace is how this defect survived.
    const amendTraceId = msg.trace_id || createTraceId('amend')
    const amendRecipients = (orig.recipients || []).filter(id => id && id !== from)
    const amendWakes = []
    if (amendRecipients.length) {
      let amendAst = null
      try { amendAst = parseFilter(amendRecipients.join(' | ')) } catch { amendAst = null }
      const nowMs = Date.parse(ts) || Date.now()
      for (const to of amendRecipients) {
        const recipientAgent = await fleetStore.getAgent?.(to)
        if (recipientAgent && !recipientAgent.human && to !== SERVER_OWNER_ID) {
          if (recipientAgent.metadata?.shell) continue
          const hasOpenDirectChannel = hasOpenFleetSocketForAgent(to)
          const daemonRoute = await fleetStore.getAgentDaemonRoute?.(to)
          // A routeless mailbox is accepted mail that can never be delivered.
          if (!hasOpenDirectChannel && !daemonRoute) continue
          if (recipientAgent.parent_agent_id && !hasOpenDirectChannel && !daemonRoute) continue
        }
        const matches = await fleetStore.resolveSubscriptionDeliveries?.(from, to, 'chat', amendAst) || []
        const direct = matches.find(m => m.direct)
        if (!direct) continue
        const decision = decideSubscriptionDelivery({ policy: direct.notification_policy, priority: 'normal', now: nowMs })
        if (decision?.delivery !== 'notified') continue
        amendWakes.push({ to, text: await chatWakeText(text, to, from) })
      }
    }

    reply({ ok: true, event_id: orig.id, amend_id: amendId })
    // Broadcast the amend event; the client folds it into the original message.
    broadcastEvent('fleet-event', {
      id: amendId,
      type: 'amend',
      timestamp: ts,
      from_id: from,
      recipients: orig.recipients,
      text,
      metadata: meta,
    })
    for (const wake of amendWakes) {
      await requestWake(wake.to, wake.text, from, amendTraceId, { sourceEventId: amendId, priority: 'normal' })
    }
    return
  }

  if (type === 'chat-mark') {
    // A highlighter mark on a chat message (shared/chat-marks.mjs): live, cut
    // or question, over a quoted span. Stored in the message's metadata; the
    // text is never changed. A person's mark wins over an agent's.
    const { from: rawFrom, event_id, quote, occurrence, start, status, remove, mark_id, slide: rawSlide } = msg
    const isOwner = rawFrom === SERVER_OWNER_NAME || rawFrom === SERVER_OWNER_ID
    const fromAgent = rawFrom && !isOwner ? await fleetStore?.findAgent(rawFrom) : null
    const from = isOwner ? SERVER_OWNER_ID : fromAgent?.id
    if (!from) { reply({ ok: false, error: rawFrom ? `no agent or person named ${JSON.stringify(rawFrom)}` : 'missing from' }); return }
    const byHuman = isOwner || !!fromAgent?.human
    const target = event_id != null ? await fleetStore.getEventById(Number(event_id)) : null
    if (!target) { reply({ ok: false, error: `no message with id ${event_id}` }); return }
    if (target.type !== 'chat') { reply({ ok: false, error: `event ${event_id} is a ${target.type}, not a chat message` }); return }
    const current = target.metadata?.chat_marks || []
    // Which slide a mark is about. Named by the marker ({ n, title? } or
    // { after } for a slide that does not exist yet, or null for none);
    // otherwise, for a new mark, the slide he was looking at when he sent the
    // message (metadata.context.slide). The deck and build come from that
    // context unless the marker names a deck.
    const ctx = target.metadata?.context || {}
    const placeSlide = (named) => {
      if (named === null) return null
      const base = named || ctx.slide
      if (!base) return null
      const deck = named?.deck || ctx.doc || null
      return {
        ...(deck ? { deck } : {}),
        ...(ctx.version && (!named?.deck || named.deck === ctx.doc) ? { version: ctx.version } : {}),
        // A slide is its section id; the number is kept only to order a plan.
        ...(base.afterId ? { afterId: String(base.afterId).replace(/^#/, '') } : {}),
        ...(base.id ? { id: String(base.id).replace(/^#/, '') } : {}),
        ...(base.n != null ? { n: Number(base.n) } : {}),
        ...(base.title ? { title: String(base.title) } : {}),
        ...(!named && base.near ? { near: true } : {}),
      }
    }
    const result = remove != null
      ? removeChatMark(current, { id: String(remove), byHuman })
      : mark_id != null
      ? restatusChatMark(current, { id: String(mark_id), status, by: from, byHuman, ...(rawSlide !== undefined ? { slide: placeSlide(rawSlide) } : {}) })
      : addChatMark(current, { text: target.text, quote, occurrence: occurrence == null ? 1 : Number(occurrence), ...(start != null ? { start: Number(start) } : {}), status, by: from, byHuman, slide: placeSlide(rawSlide) })
    if (result.error) { reply({ ok: false, error: result.error }); return }
    await patchEventMetadata(target.id, metadata => ({ ...metadata, chat_marks: result.marks }))
    reply({ ok: true, event_id: target.id, marks: result.marks, ...(result.mark ? { mark: result.mark } : {}), ...(result.replaced?.length ? { replaced: result.replaced } : {}) })
    return
  }

  if (type === 'chat-plan') {
    // Every chat message carrying highlighter marks since a time, for the
    // plan view (shared/chat-marks.mjs formatChatPlan groups them by slide).
    const since = typeof msg.since === 'string' ? msg.since : null
    const rows = await fleetStore.getChatMarkedEvents({ since, limit: 2000 })
    const events = rows.map(e => ({
      id: e.id,
      timestamp: e.timestamp,
      metadata: { chat_marks: e.metadata?.chat_marks || [], context: { doc: e.metadata?.context?.doc || null } },
    }))
    reply({ ok: true, events })
    return
  }

  if (type === 'chat') {
    const { message: sentText, to: rawTo, max_recipients: rawMaxRecipients, from: rawFrom, metadata, inline_attachments, attachments, context, preambleRef, source, outline: rawOutline } = msg
    if (!rawTo || !sentText) { error('missing to or message'); return }
    const text = sentText
    const maxRecipients = rawMaxRecipients == null ? Infinity : Number(rawMaxRecipients)
    if (maxRecipients !== Infinity && (!Number.isInteger(maxRecipients) || maxRecipients < 1)) { error('max_recipients must be a positive integer'); return }
    const traceId = metadata?.trace_id || msg.trace_id || (msg._tempId ? `chat:${msg._tempId}` : createTraceId('chat'))
    controlPlaneTraces.append({
      trace_id: traceId,
      component: 'server',
      operation: 'chat.ingress',
      status: 'received',
      detail: { from: rawFrom, to: rawTo, temp_id: msg._tempId },
    })
    const finishChat = (result) => {
      if (!msg._fleetReplied) reply(result)
      return result
    }
    const runChatInsert = async () => {
      // Idempotency: if the client retries with the same _tempId, return the
      // previously inserted event IDs instead of creating duplicates.
      if (msg._tempId && _chatTempIds.has(msg._tempId)) {
        const prev = _chatTempIds.get(msg._tempId)
        if (ws._authorizeFleetRecipients) await ws._authorizeFleetRecipients(prev.recipients)
        if (msg.metadata?.client_request_key) await fleetStore.updateEventMetadata(prev.eventIds[0], { client_request_key: msg.metadata.client_request_key, client_request_hash: msg.metadata.client_request_hash })
        controlPlaneTraces.append({
          trace_id: traceId,
          component: 'server',
          operation: 'chat.idempotency',
          status: 'memory-hit',
          detail: { temp_id: msg._tempId, event_ids: prev.eventIds },
        })
        return { ok: true, event_ids: prev.eventIds, recipients: prev.recipients, receipts: prev.receipts || [], _tempId: msg._tempId, trace_id: traceId }
      }
      if (msg._tempId) {
        const prev = await fleetStore.getChatTempIdResult?.(msg._tempId)
        if (prev) {
          if (ws._authorizeFleetRecipients) await ws._authorizeFleetRecipients(prev.recipients)
          if (msg.metadata?.client_request_key) await fleetStore.updateEventMetadata(prev.eventIds[0], { client_request_key: msg.metadata.client_request_key, client_request_hash: msg.metadata.client_request_hash })
          _chatTempIds.set(msg._tempId, { ...prev, ts: Date.now() })
          controlPlaneTraces.append({
            trace_id: traceId,
            component: 'server',
            operation: 'chat.idempotency',
            status: 'db-hit',
            detail: { temp_id: msg._tempId, event_ids: prev.eventIds },
          })
          return { ok: true, event_ids: prev.eventIds, recipients: prev.recipients, receipts: prev.receipts || [], _tempId: msg._tempId, trace_id: traceId }
        }
      }
      return insertChatEvent()
    }
    const insertChatEvent = async () => {
    const resolveSingle = async (id) => {
      if (id === SERVER_OWNER_NAME) return SERVER_OWNER_ID
      const a = await fleetStore?.findAgent(id); return a ? a.id : null
    }
    const from = rawFrom ? (await resolveSingle(rawFrom) || rawFrom) : null
    // `to` is a filter expression (e.g. "fleet:skip", "awake & reviewers",
    // "mathy & !goose"). Parse once, then test each agent's label set.
    let filterAst
    try { filterAst = parseFilter(rawTo) } catch (e) { error(`bad filter "${rawTo}": ${e.message}`); return }
    // Resolve over agents, NEVER delivering to dead ones. A dead agent
    // isn't running and can't act on a message; delivering to it also
    // double-fans a filter when a dead twin shares a live agent's name (e.g.
    // an old `preread` row + the live `preread`) → the sender sees their
    // message twice. But a dead sole holder addressed BY NAME is resolved, not
    // refused: death stops delivery, not addressing, and the receipt below
    // states the message will not be delivered. Filter expressions keep
    // excluding dead; only the direct-name fallback reaches them.
    let recipients = await fleetStore.resolveChatRecipients(filterAst, { from, filter: rawTo })
    // Mailbox completions (screenshot) are addressed owner→owner: the caller
    // is the only one waiting on the result, and the sender exclusion above
    // resolves that address to nobody. Retry admitting exactly the solo
    // sender — group fan-out is unchanged (a non-empty first resolve never
    // retries, and the flag admits no sender into a group).
    if (recipients.length === 0 && metadata?.type === 'mailbox_complete') {
      recipients = await fleetStore.resolveChatRecipients(filterAst, { from, filter: rawTo, includeSelf: true })
    }
    // Server-owner pseudo-recipient: not in the roster, so evaluate the filter
    // against its literal id/name label set. An empty filter (null) does NOT
    // fan out to the owner.
    if (filterAst && evalExpr(filterAst, [SERVER_OWNER_ID, SERVER_OWNER_NAME])) {
      if (!recipients.includes(SERVER_OWNER_ID)) recipients.push(SERVER_OWNER_ID)
    }
    if (recipients.length === 0) { error(`No recipients matched: ${JSON.stringify(rawTo)}`); return }
    if (recipients.length > maxRecipients) {
      error(`Broadcast to ${recipients.length} agents exceeds max_recipients=${maxRecipients}`)
      return
    }
    // Internal hosted calls carry a server-created authorizer on the synthetic
    // connection, never in caller-controlled JSON. Check the actual resolved set
    // here, before heartbeat, insert or delivery; an earlier preview can change.
    if (ws._authorizeFleetRecipients) await ws._authorizeFleetRecipients(recipients)
    if (msg.choiceSections !== undefined && (!Array.isArray(msg.choiceSections) || !msg.choiceSections.length)) {
      error('Expected a nonempty list of choice sections'); return
    }
    if (metadata?.reply_to !== undefined) {
      const reference = Number.isSafeInteger(metadata.reply_to) && metadata.reply_to > 0
        ? await fleetStore.getEventById(metadata.reply_to) : null
      if (!reference) { error('reply_to must reference a canonical event'); return }
    }
    // Sender heartbeat stays (presence); activity evidence goes to the daemon.
    if (from) {
      await fleetStore.updateHeartbeat?.(from)
      void forwardServerActivity(from).catch(error => {
        console.error(`server-activity forward failed: agent=${from} error=${error?.message || error}`)
      })
    }
    // Resolve CC (still single-string list)
    // Copy attachments into the persistent upload dir (once for all recipients),
    // the SAME dir /api/upload uses (RESOLVED_UPLOAD_DIR honors TLDA_UPLOAD_DIR).
    // Previously this wrote to an ephemeral container path that Fly wiped on every
    // redeploy, 404-ing the materialized attachment URLs afterward.
    const processedAttachments = msg[INTERNAL_ATTACHMENTS_STORED] ? attachments : copyAttachmentsToUploadDir(attachments, RESOLVED_UPLOAD_DIR)
    const senderAgent = await fleetStore.getAgent?.(from)
    const chatReminder = senderAgent?.metadata?.chatReminder || undefined
    // Pre-send chat linters (docs/chat-linters.md). The claimed type triggers
    // both validations: a marked outline must carry a source file and must
    // actually be an outline (deeper than a flat list). A refused send is never
    // stored; the refusal text reaches the sender through the existing
    // serverRejected → NOT DELIVERED path. Humans (Skip) are never gated, and
    // unmarked messages never reach the linters at all.
    if (rawOutline === true && from !== SERVER_OWNER_ID && senderAgent?.human !== true) {
      let chatLintersConfig
      try {
        chatLintersConfig = loadServerConfig().chatLinters
      } catch (e) {
        // A config fault fails open (and loud): chat is the
        // accessibility-critical channel, and refusing a send for a reason the
        // sender cannot fix is worse than an unlinted message.
        console.error(`[chat-linters] server.yaml unreadable, linters off: ${e?.message || e}`)
      }
      const lintVerdict = lintChatOutbound({ text, source, outline: rawOutline, config: chatLintersConfig })
      if (!lintVerdict.pass) {
        controlPlaneTraces.append({
          trace_id: traceId,
          component: 'server',
          operation: 'chat.lint-refused',
          status: 'refused',
          detail: { from, to: rawTo, linter: lintVerdict.linter },
        })
        error(lintVerdict.error)
        return
      }
    }
    // docs-link (docs/chat-linters.md): an agent's `/docs/<project>/...` link
    // must reach a built page or a source place, decided by the same lookup
    // the `/docs` route serves from. Humans are never gated; an amend is a
    // separate message type and never reaches here.
    if (from !== SERVER_OWNER_ID && senderAgent?.human !== true) {
      const unreachable = []
      for (const link of docsLinksInChat(text)) {
        if (await unreachableDocsLink(link)) unreachable.push(link)
      }
      if (unreachable.length) {
        controlPlaneTraces.append({
          trace_id: traceId,
          component: 'server',
          operation: 'chat.lint-refused',
          status: 'refused',
          detail: { from, to: rawTo, linter: 'docs-link' },
        })
        error(docsLinkRefusal(unreachable))
        return
      }
    }
    // Stamp the human sender's physical machine onto the message context so any
    // agent can see what machine Skip is on without inferring from Tailscale.
    // Resolved server-side from the connection's tailnet IP; fail-visible (omit
    // when unknown — never a wrong machine). Folded into context so it renders
    // next to the doc/page chip.
    let outContext = context
    if (senderAgent?.human) {
      const machine = resolveMachine(ws?._fwdFor || ws?._remoteAddr)
      if (machine) outContext = { ...(context || {}), machine }
    }
    return deliverResolvedChat({
      from, rawTo, recipients, filterAst, text, metadata, traceId,
      processedAttachments, inline_attachments, outContext, preambleRef, chatReminder, source,
      completionOwner: hostedCompletionOwner(ws._hostedDocumentCompletionOwner, { from, to: rawTo, metadata }),
      tempId: msg._tempId, onStored: reply, choiceWrite: msg.choiceSections && { sections: msg.choiceSections },
    })
    }
    if (msg._tempId) {
      const existing = _chatTempInflight.get(msg._tempId)
      if (existing) {
        if (existing.requestHash && msg.metadata?.client_request_hash && existing.requestHash !== msg.metadata.client_request_hash) {
          error(Object.assign(new Error('request_id was already used with different arguments'), { code: 'request-id-conflict' }))
          return
        }
        return existing.promise.then(async result => {
          if (ws._authorizeFleetRecipients) await ws._authorizeFleetRecipients(result.recipients || [])
          if (msg.metadata?.client_request_key) await fleetStore.updateEventMetadata(result.event_ids[0], { client_request_key: msg.metadata.client_request_key, client_request_hash: msg.metadata.client_request_hash })
          return finishChat(result)
        }, error)
      }
      const promise = runChatInsert()
      const pending = { promise, requestHash: msg.metadata?.client_request_hash }
      _chatTempInflight.set(msg._tempId, pending)
      promise.catch(() => {}).finally(() => {
        if (_chatTempInflight.get(msg._tempId) === pending) _chatTempInflight.delete(msg._tempId)
      })
      return promise.then(finishChat, error)
    }
    return runChatInsert().then(finishChat, error)
  }

  // The report already has its canonical sender and delegator. Share chat's
  // insert, delivery policy, receipt and dispatch without resolving the delegator ID
  // as a recipient filter or creating a second addressed event.
  async function deliverResolvedChat({
    from, rawTo, recipients, filterAst, text, metadata, traceId,
    processedAttachments, inline_attachments, outContext, preambleRef, chatReminder, source,
    completionOwner, tempId, onStored, directOnly = false, choiceWrite,
  }) {
    const ts = new Date().toISOString()
    const eventIds = []
    const insertedEvents = []
    const receipts = []
    const wakeRequests = []
    const basePriority = normalizeMessagePriority(metadata?.priority || parsePriorityPhrase(text) || (from === SERVER_OWNER_ID ? 'urgent' : 'normal'))
    controlPlaneTraces.append({
      trace_id: traceId,
      component: 'server',
      operation: 'chat.resolve',
      status: 'matched',
      detail: { from, to: rawTo, recipients },
    })
    // One send is ONE event. Everything that is genuinely per-recipient —
    // subscription and tap matching, inbox status, delivery decision, wake — is
    // still decided per recipient here, but it is now recorded as per-recipient
    // entries on that single event instead of being stamped onto N copies of it.
    const perRecipient = []
    const watchRecipients = new Set()
    const subscriptionDeliveriesAll = []
    // Resolve subscriptions per recipient — tap labels are matched against this `to`.
    const deliveryResolveStartedAtMs = performance.now()
    const selfCompletionOwner = completionOwner || ownMailboxCompletionOwner({ from, recipients, metadata })
    const eventSubscriptionMatches = await fleetStore.resolveSubscriptionDeliveries?.(from, recipients.length === 1 ? recipients[0] : recipients, 'chat', filterAst, { selfCompletionOwner }) || []
    controlPlaneTraces.append({
      trace_id: traceId,
      component: 'server',
      operation: 'chat.delivery-resolve',
      status: 'matched',
      detail: {
        recipients: recipients.length,
        subscription_matches: eventSubscriptionMatches.length,
        duration_ms: Number((performance.now() - deliveryResolveStartedAtMs).toFixed(1)),
      },
    })
    for (let recipientIndex = 0; recipientIndex < recipients.length; recipientIndex++) {
      const to = recipients[recipientIndex]
      const subscriptionMatches = eventSubscriptionMatches.filter(match => match.direct ? match.recipient === to : !directOnly && recipientIndex === 0)
      const recipientAgent = await fleetStore.getAgent?.(to)
      const nativeParentId = recipientAgent?.parent_agent_id || null
      const hasOpenDirectChannel = hasOpenFleetSocketForAgent(to)
      const daemonRoute = await fleetStore.getAgentDaemonRoute?.(to)
      const hostedConfigured = hostedEvents?.configured(to) || false
      const hostedRoute = hostedConfigured && await hostedEvents.hasRoute(to)
      // Its notice is queued into a cloud session, like a hosted Claude one.
      // Any route on a cloud machine, including one that answers with a
      // `problem` it cannot start a turn for: this has to match the transport
      // requestWake actually selects, which is the cloud one for every truthy
      // route. Classifying a problem route on-broker instead left its failure
      // recorded by neither loop -- the on-broker one reads only held and
      // unpublished broker statuses, and the off-broker one would not have
      // seen it at all (pic-route-reviewer, 9992019). The reason it returns is
      // carried by the off-broker failure recorder below.
      const cloudRouted = !!(await cloudMachineWake?.route(to))
      const localAttachmentCopy = needsLocalAttachmentCopy({ completionOwner, recipientId: to, hostedConfigured, daemonRoute })
      const deliveryBlockReason = (() => {
        if (!recipientAgent || recipientAgent.human || to === SERVER_OWNER_ID) return null
        // Load-bearing wording: the receipt renders "It was not delivered:
        // <reason>", and for a dead recipient that sentence is the whole
        // difference between addressing (allowed) and delivery (stopped). It
        // must name death, not a mechanism — "no daemon route" reads as a
        // transient routing fault and invites a retry that can never work.
        if (recipientAgent.dead) return 'recipient is dead — reanimate it to deliver'
        if (hostedConfigured) return hostedRoute ? null : 'recipient has no active hosted event subscription'
        // ONLY while it is still starting. Past its deadline a shell is an
        // unreachable agent, and blocking here is what made 1,675 rows accept
        // mail that was never announced -- measured 2026-09-12, 5 of 5 sampled
        // holding it, oldest eight days, three of them Skip's.
        //
        // THIS is the gate that governs a chat send, not the matching branch in
        // `requestWake`: a block nulls `deliveryDecision`, and the wake loop
        // skips any recipient without one, so `requestWake` is never called for
        // a shell at all. Found by the counterfactual -- the past-deadline test
        // reported no RPC whatsoever while only the other branch was gated.
        if (reservedShellStillStarting(recipientAgent)) return 'recipient is a pending shell'
        if (!hasOpenDirectChannel && !daemonRoute) return 'recipient has no daemon route'
        return null
      })()
      const nativeChildHasDirectChannel = nativeParentId
        ? hostedConfigured || hasOpenDirectChannel || !!daemonRoute
        : false
      const nativeNeedsParent = !!nativeParentId && !nativeChildHasDirectChannel
      const inboxStatus = normalizeInboxStatus(recipientAgent?.metadata?.inboxStatus)
      const inboxStatusTag = recipientAgent?.metadata?.inboxStatusTag || null
      const deliveryChannel = normalizeDeliveryChannel(recipientAgent?.metadata?.deliveryChannel)
      const nowMs = Date.parse(ts) || Date.now()
      // The handler no longer decides anything about delivery. Every entry —
      // the recipient's own and every observer's — arrives from the matching
      // layer already carrying a policy, and is classified here by the one
      // function that classifies policies. `direct` marks the recipient's own,
      // which is the entry that feeds the stored `recipient_delivery`, the
      // sender's receipt, and the wake.
      const subscriptionDeliveries = []
      let deliveryDecision = null
      for (const match of subscriptionMatches) {
        const decision = decideSubscriptionDelivery({ policy: match.notification_policy, priority: basePriority, now: nowMs })
        if (!decision) continue
        if (match.direct) {
          deliveryDecision = promptestSubscriptionDelivery(deliveryDecision, {
            recipient: match.recipient,
            subscription_id: match.subscription_id,
            query: match.query,
            notification_policy: match.notification_policy,
            ...decision,
          })
          continue
        }
        subscriptionDeliveries.push({
          recipient: match.recipient,
          subscription_id: match.subscription_id,
          query: match.query,
          notification_policy: match.notification_policy,
          ...decision,
        })
      }
      deliveryDecision = reserveSubscriptionBatch(deliveryDecision)
      const subscriptionRecipients = [...new Set(subscriptionDeliveries.map(d => d.recipient))]
      for (const id of subscriptionRecipients) watchRecipients.add(id)
      subscriptionDeliveriesAll.push(...subscriptionDeliveries)
      const entry = deliveryBlockReason ? {
        recipient: to,
        delivery: 'accepted',
        status: inboxStatus,
        statusTag: inboxStatusTag,
        deliveryChannel,
        reason: deliveryBlockReason,
      } : deliveryDecision ? {
        recipient: to,
        delivery: nativeNeedsParent || ((hostedConfigured || cloudRouted) && deliveryDecision.delivery === 'notified') ? 'queued' : deliveryDecision.delivery,
        status: inboxStatus,
        statusTag: inboxStatusTag,
        deliveryChannel,
        ...(deliveryDecision.notifyBy ? { notifyBy: deliveryDecision.notifyBy } : {}),
      } : {
        recipient: to,
        delivery: 'no_direct_subscription',
        status: inboxStatus,
        statusTag: inboxStatusTag,
        deliveryChannel,
        reason: 'no matching direct subscription',
      }
      perRecipient.push({
        to,
        recipientAgent,
        nativeNeedsParent,
        nativeParentId,
        hostedConfigured,
        cloudRouted,
        localAttachmentCopy,
        subscriptionDeliveries,
        // The delivery facts that used to be scalar metadata keys describing
        // "the" recipient. One entry per recipient of this one event.
        entry,
        deliveryDecision: deliveryBlockReason ? null : deliveryDecision,
      })
    }

    const materializableAttachments = (inline_attachments || []).filter(isMaterializableAttachment)
    // Per-recipient attachment refs are written only by this server: a ref is
    // what lets a reader's own process fetch a file (readerFetchAttachment), so
    // a sender-supplied one would make another reader's machine fetch and write.
    const { recipient_refs: _clientRecipientRefs, ...clientMetadata } = metadata || {}
    let combinedMetadata = {
      ...clientMetadata,
      priority: basePriority,
      trace_id: traceId,
      recipient_delivery: perRecipient.map(r => r.entry),
      ...(processedAttachments ? { attachments: processedAttachments } : {}),
      ...(inline_attachments ? { inline_attachments } : {}),
      ...(tempId ? { client_temp_id: tempId } : {}),
      ...(watchRecipients.size ? { wiretap_cc: [...watchRecipients] } : {}),
      ...(subscriptionDeliveriesAll.length ? { subscription_deliveries: subscriptionDeliveriesAll } : {}),
      ...(outContext ? { context: outContext } : {}),
      ...(preambleRef ? { preambleRef } : {}),
      ...(chatReminder ? { chatReminder } : {}),
      ...(source ? { source } : {}),
    }
    // Local-copy refs are per recipient. Hosted own view completions return
    // verified uploads inline instead; do not leave phantom local pending refs.
    const refRecipients = perRecipient.filter(r => r.recipientAgent && !r.recipientAgent.human && r.localAttachmentCopy).map(r => r.to)
    // Whoever is shown a message may have its files. A subscription or tap
    // reader the message was not addressed to is shown it too, and a daemonless
    // one (a cloud session) can only take the bytes through a ref this server
    // writes for it. Observers with a daemon are left as they were: shown the
    // upload, with nothing copied to their machine. Readers who gain sight of
    // the message after this send (a later subscription, a fleetRead thread by
    // id) are not covered here.
    const observerRefRecipients = []
    if (materializableAttachments.length) {
      for (const id of watchRecipients) {
        if (refRecipients.includes(id) || id === SERVER_OWNER_ID) continue
        const observer = await fleetStore.getAgent?.(id)
        if (!observer || observer.human || observer.dead) continue
        if ((await agentRouteOrError(observer)).daemonless) observerRefRecipients.push(id)
      }
    }
    const attachmentRefRecipients = [...refRecipients, ...observerRefRecipients]
    if (materializableAttachments.length) {
      for (const to of attachmentRefRecipients) {
        combinedMetadata = initializeRecipientRefs(combinedMetadata, to, materializableAttachments, { sourceAgent: from })
      }
    }
    const chatRecord = {
      type: 'chat',
      timestamp: ts,
      from,
      to: recipients,
      text,
      metadata: Object.keys(combinedMetadata).length ? combinedMetadata : null,
      unread: true,
    }
    const inserted = await measureHotOp('fleet-ws chat event insert', `from=${from} to=${recipients.join(',')} bytes=${text.length}`, () => choiceWrite
      ? fleetStore.insertChoiceChat(chatRecord, choiceWrite)
      : fleetStore.insertEventRecord(chatRecord, { notify: false }))
    if (inserted.replay) return { ok: true, event_ids: [inserted.id], answer: inserted.answer }
    if (choiceWrite) {
      combinedMetadata = inserted.metadata
      broadcastState()
    }
    const eventId = Number(inserted.id)
    for (const r of perRecipient) {
      if (!r.nativeNeedsParent) continue
      await fleetStore.createNativeSubagentNotification?.({
        eventId,
        parentAgentId: r.nativeParentId,
        childAgentId: r.to,
        senderAgentId: from,
        createdAt: ts,
      })
    }
    if (materializableAttachments.length && attachmentRefRecipients.length) {
      for (const to of attachmentRefRecipients) {
        combinedMetadata = finalizeRecipientRefProvenance(combinedMetadata, {
          recipientId: to,
          eventId,
          attachments: materializableAttachments,
        })
      }
      await patchEventMetadata(eventId, () => combinedMetadata, { broadcast: false })
    }
    controlPlaneTraces.append({
      trace_id: traceId,
      component: 'fleet-store',
      operation: 'chat.insert',
      status: 'stored',
      detail: {
        event_id: eventId,
        from,
        to: recipients,
        recipient_delivery: perRecipient.map(r => r.entry),
      },
    })
    eventIds.push(eventId)
    for (const r of perRecipient) {
      receipts.push({
        recipient: r.to,
        status: r.entry.status,
        tag: r.entry.statusTag,
        priority: basePriority,
        delivery: r.entry.delivery,
        deliveryChannel: r.entry.deliveryChannel,
        wokeRecipient: r.hostedConfigured || r.cloudRouted ? 'no' : r.deliveryDecision ? (r.nativeNeedsParent ? false : r.deliveryDecision.wokeRecipient) : 'no',
        notifyBy: r.deliveryDecision?.notifyBy || null,
        ...(r.entry.reason ? { reason: r.entry.reason } : {}),
        // The receipt formatter omits the inbox-status bracket for a dead
        // recipient (its presence value is stale); explicit, not sniffed.
        recipientDead: !!r.recipientAgent?.dead,
      })
    }
    // Echo _tempId on the broadcast so a client whose WS reply was lost during
    // a hiccup can still bind this echo to its orphaned optimistic entry
    // (the reply, not the DB row, is what normally carries _tempId).
    insertedEvents.push({ id: eventId, type: 'chat', timestamp: ts, from_id: from, recipients, text, metadata: Object.keys(combinedMetadata).length ? combinedMetadata : null, materializableAttachments, materializationRecipients: attachmentRefRecipients, readerFetchOnlyRecipients: observerRefRecipients, ...(tempId ? { _tempId: tempId } : {}) })
    for (const r of perRecipient) {
      if (!r.deliveryDecision) continue
      if (r.deliveryDecision.delivery === 'notified') {
        if (!r.nativeNeedsParent) {
          wakeRequests.push({ to: r.to, addressed: true, offBroker: r.hostedConfigured || r.cloudRouted, text: await chatWakeText(text, r.to, from), asker: from, traceId, source: { sourceEventId: eventId, priority: basePriority } })
        }
      } else if (r.deliveryDecision.delivery === 'batched' && !r.nativeNeedsParent) {
        queueDirectSubscriptionBatchWake({
          delivery: r.deliveryDecision,
          eventId,
          text,
          from,
          traceId,
          priority: basePriority,
        })
      }
      applyEmailPolicyDelivery({ service: emailNotifications, decision: r.deliveryDecision, eventId, recipientId: r.to, senderId: from })
    }
    // Observers: an agent whose subscription matched mail not addressed to it.
    // Same rule as the addressed (Skip, 2026-10-24: "notify on subscription ...
    // sleep is transparent"): notified as its subscription's policy says, and a
    // sleeping observer is woken by that notification like anyone else. One
    // notification per observer, whichever of its subscriptions matched first.
    const observersNotified = new Set()
    for (const observed of subscriptionDeliveriesAll) {
      if (observed.recipient === from || recipients.includes(observed.recipient) || observersNotified.has(observed.recipient)) continue
      if (observed.delivery !== 'notified' && observed.delivery !== 'batched') continue
      const observer = await fleetStore.getAgent?.(observed.recipient)
      if (!observer || observer.dead || observer.human) continue
      observersNotified.add(observed.recipient)
      if (observed.delivery === 'notified') {
        const offBroker = !!hostedEvents?.configured(observed.recipient) || !!(await cloudMachineWake?.route(observed.recipient))
        wakeRequests.push({ to: observed.recipient, addressed: false, offBroker, text: await chatWakeText(text, observed.recipient, from), asker: from, traceId, source: { sourceEventId: eventId, priority: basePriority } })
      } else {
        queueDirectSubscriptionBatchWake({ delivery: reserveSubscriptionBatch(observed), eventId, text, from, traceId, priority: basePriority, unreadCheck: false })
      }
    }
    // Broker acceptance and a live reader are separate observations. A held
    // notice or an observed channel fault must be visible in the sender's reply.
    const notificationOutcomes = new Map()
    for (const wake of wakeRequests.filter(w => !w.offBroker)) {
      const result = await requestWake(wake.to, wake.text, wake.asker, wake.traceId, wake.source)
      if (result?.status === 'symptom-reported') {
        notificationOutcomes.set(wake.to, {
          delivery: 'accepted',
          channel_health: result.channel_health,
          ...(result.wake_request ? { wake_request: result.wake_request } : {}),
          reason: result.wake_request ? pendingWakeTerms(result.wake_request)
            : channelSymptomTerms({ symptom: result.symptom, observedAt: result.channel_health.observed_at, mcpConnected: hasOpenFleetSocketForAgent(wake.to), heldFor: serverRuntimeConfig.broker?.maxAge }),
        })
        continue
      }
      if (result?.status !== 'notification-held' && result?.status !== 'notification-not-published') continue
      notificationOutcomes.set(wake.to, {
        delivery: 'accepted',
        reason: result.status === 'notification-held'
          ? heldNotificationTerms(result.heldSince, result.error || result.reason)
          : `notification not published: ${result.heldRefused || result.error || result.reason}`,
      })
    }
    if (notificationOutcomes.size) {
      for (const r of perRecipient) if (notificationOutcomes.has(r.to)) Object.assign(r.entry, notificationOutcomes.get(r.to))
      for (const observed of subscriptionDeliveriesAll) if (notificationOutcomes.has(observed.recipient)) Object.assign(observed, notificationOutcomes.get(observed.recipient))
      for (const receipt of receipts) {
        const change = notificationOutcomes.get(receipt.recipient)
        if (change) Object.assign(receipt, { ...change, wokeRecipient: 'no' })
      }
      // A release may already have recorded `notified` for an entry; keep it.
      const apply = entries => Array.isArray(entries)
        ? entries.map(entry => notificationOutcomes.has(entry?.recipient) && !entry.notified_at ? { ...entry, ...notificationOutcomes.get(entry.recipient) } : entry)
        : entries
      await patchEventMetadata(eventId, metadata => ({
        ...metadata,
        ...(metadata.recipient_delivery ? { recipient_delivery: apply(metadata.recipient_delivery) } : {}),
        ...(metadata.subscription_deliveries ? { subscription_deliveries: apply(metadata.subscription_deliveries) } : {}),
      }), { broadcast: false })
    }
    // Cache _tempId for idempotent retries
    if (tempId) _chatTempIds.set(tempId, { eventIds, recipients, receipts, ts: Date.now() })
    // Reply FIRST so the client can reconcile optimistic events before broadcasts arrive.
    const result = { ok: true, event_ids: eventIds, recipients, receipts, _tempId: tempId || null, trace_id: traceId,
      ...(inserted.answer ? { answer: inserted.answer } : {}) }
    onStored?.(result)
    for (const ev of insertedEvents) {
      const { materializableAttachments: _materializableAttachments, materializationRecipients, readerFetchOnlyRecipients = [], ...broadcastEv } = ev
      broadcastEvent('fleet-event', broadcastEv)
      if (_materializableAttachments?.length) {
        for (const recipientId of materializationRecipients) {
          queueRecipientMaterialization({
            eventId: ev.id,
            eventTimestamp: ev.timestamp,
            recipientId,
            sourceAgent: ev.from_id,
            attachments: _materializableAttachments,
            readerFetchOnly: readerFetchOnlyRecipients.includes(recipientId),
          })
        }
      }
    }
    const deliveredAt = Date.parse(ts) || Date.now()
    for (const to of recipients) {
      const recipient = await fleetStore.getAgent?.(to)
      if (recipient && !recipient.human) spawnLibrarian.observeDelivery(to, deliveredAt)
    }
    // Awaited in sequence, which is exactly what the synchronous version did:
    // each wake ran to completion before the next began.
    //
    // Its result is read, which it was not. A hosted or cloud recipient's
    // notice can fail for reasons the server already holds -- no active
    // callback, a session the row never joined, a dispatcher that refused --
    // and discarding that left the sender a receipt saying `queued` and the
    // reason in a trace nobody looks at. These calls run after `reply`, so the
    // receipt in hand cannot change; the durable record can, and is what the
    // sender reads afterwards.
    const offBrokerFailures = new Map()
    for (const wake of wakeRequests.filter(w => w.offBroker)) {
      const result = await requestWake(wake.to, wake.text, wake.asker, wake.traceId, wake.source)
      if (!result || result.ok === true || result.skipped) continue
      offBrokerFailures.set(wake.to, {
        delivery: 'accepted',
        reason: `notification not delivered: ${result.reason || result.status || 'the hosted route refused it'}`,
      })
    }
    if (offBrokerFailures.size) {
      // Through the store writer, which re-reads and replaces inside one
      // transaction. These outcomes land after the delivery attempts, which is
      // when notified_at and materialized attachments are being written, so a
      // read-modify-replace from out here would overwrite them
      // (pic-route-reviewer, 9992073).
      const updated = await fleetStore.recordUndeliveredRecipients?.(eventId, Object.fromEntries(offBrokerFailures))
      if (updated) broadcastEvent('event-update', { id: eventId, metadata_patch: updated })
    }

    // Plan mode approval routing: if Skip sends an affirmative/negative and
    // there's a pending plan approval for the targeted agent (or any agent),
    // route the keystroke to the agent's tmux pane.
    if (type === 'chat' && from === SERVER_OWNER_ID && pendingPlanApprovals.size > 0) {
      const key = matchApprovalResponse(text)
      if (key) {
        let approval = null
        for (const r of recipients) {
          if (pendingPlanApprovals.has(r)) { approval = pendingPlanApprovals.get(r); pendingPlanApprovals.delete(r); break }
        }
        if (!approval && pendingPlanApprovals.size === 1) {
          const [aid, a] = [...pendingPlanApprovals.entries()][0]
          approval = a; pendingPlanApprovals.delete(aid)
        }
        if (approval?.agent_id) {
          const agent = await fleetStore.findAgent?.(approval.agent_id)
          const { seat } = await agentRouteOrError(agent)
          if (seat) sendDaemonDurable(seat.daemon_key, 'send-text', terminalRpcPayload(agent, seat, {
            text: key,
            enter: false,
          })).catch(e => console.error(`[plan-approval] keystroke failed: ${e.message}`))
        }
      }
    }
    return result
  }

  if (type === 'heartbeat') {
    const { agent } = msg
    if (agent) await fleetStore.updateHeartbeat?.(agent)
    reply({ ok: true })
    return
  }

  if (type === 'viewing') {
    const { agent, context } = msg
    if (agent && context) viewingPresence.report(ws, agent, context)
    // Promotion, without delaying the reply: a background build the user just
    // opened changes scheduling class in place. Never throws; failure keeps it running.
    void notifyBuildViewingChanged().catch(() => {})
    reply({ ok: true })
    return
  }

  if (type === 'delegate') {
    const outcome = await performDelegate(msg)
    if (outcome.error) { error(outcome.error); return }
    reply(outcome.reply)
    if (msg.from) {
      void forwardServerActivity(msg.from).catch(forwardError => {
        console.error(`server-activity forward failed: agent=${msg.from} error=${forwardError?.message || forwardError}`)
      })
    }
    await outcome.finish?.()
    return
  }

  if (type === 'task-done') {
    const { agent: rawAgent, task_id, skip_qa, approval_id } = msg
    if (!rawAgent) { error('missing agent'); return }
    const agent = (await fleetStore.findAgent(rawAgent))?.id || rawAgent
    const task = task_id
      ? await fleetStore.getTask?.(task_id)
      : await fleetStore.getTaskByAgent?.(agent)
    if (!task) { error('no active task'); return }
    if (task.metadata?.requires_approval) {
      if (!approval_id) { error('This task requires approval. Pass approval_id (event ID of a human approval message).'); return }
      const evt = await fleetStore.getEventById(approval_id)
      if (!evt) { error(`approval_id ${approval_id} not found`); return }
      const fromAgent = (evt.from_id || evt.from) ? await fleetStore.getAgent(evt.from_id || evt.from) : null
      if (!fromAgent?.human) { error(`approval_id ${approval_id} is not from a human`); return }
    }
    if (!skip_qa && fleetStore.getQaAgentIds) {
      const qaIds = await fleetStore.getQaAgentIds()
      if (qaIds.length > 0) {
        const qaStatus = await fleetStore.getQaStatus(task.id)
        if (qaStatus.status === 'no_report') { error('Submit a report() first'); return }
        if (qaStatus.status === 'rejected') { error(`QA rejected: ${qaStatus.notes || 'no details'}. Fix and re-report.`); return }
        if (qaStatus.status === 'pending') {
          const approved = qaStatus.approved_by || []
          error(`Waiting for QA sign-off (${approved.length}/${qaIds.length} approved)`)
          return
        }
      }
    }
    const { eventId } = await completeTaskLifecycle({ fleetStore, agentId: agent, task })
    broadcastState()
    reply({ ok: true, task_id: task.id, event_id: eventId })
    return
  }

  async function reportText(task, agent, summary) {
    const sender = await fleetStore.getAgent?.(agent)
    return `**${sender?.friendly_name || agent} report: ${task.description}**\n\n${summary}`
  }

  async function sendClosingReport(task, agent, summary, metadata, choiceWrite) {
    const to = task.delegated_by
    return deliverResolvedChat({ from: agent, rawTo: to, recipients: [to], filterAst: { t: 'lit', v: to },
      text: await reportText(task, agent, summary), metadata, traceId: metadata.trace_id, directOnly: true, choiceWrite })
  }

  if (type === 'report-close') {
    const { agent: rawAgent, task_id, summary, close, reason, approval_id, operation_id } = msg
    if (!rawAgent) { error('missing agent'); return }
    if (!summary && !msg.choiceAnswer) { error('missing summary'); return }
    if (!operation_id) { error('missing operation_id'); return }
    const traceId = msg.trace_id || `report:${operation_id}`
    controlPlaneTraces.append({
      trace_id: traceId,
      component: 'server',
      operation: 'report.ingress',
      status: 'received',
      detail: { agent: rawAgent, task_id, operation_id, close: !!close },
    })
    const caller = await fleetStore.findAgent?.(rawAgent)
    const agent = caller?.id || rawAgent
    const task = task_id
      ? await fleetStore.getTask?.(task_id)
      : await fleetStore.getTaskByAgent?.(agent)
    if (!task) { error('no active task'); return }
    // No authorization gate here. The fence on reporting against someone else's
    // task lives in the MCP layer, which is where agents act — see the
    // authorization gate section in AGENTS.md. The approval requirement below is
    // the marker pattern, not a gate, and it stays.
    if (close && task.metadata?.requires_approval) {
      if (!approval_id) { error('This task requires approval. Pass approval_id (event ID of a human approval message).'); return }
      const evt = await fleetStore.getEventById(approval_id)
      if (!evt) { error(`approval_id ${approval_id} not found`); return }
      const fromAgent = (evt.from_id || evt.from) ? await fleetStore.getAgent(evt.from_id || evt.from) : null
      if (!fromAgent?.human) { error(`approval_id ${approval_id} is not from a human`); return }
    }

    if (msg.choiceAnswer !== undefined) {
      const answer = choiceTaskAnswer(task, agent, msg.choiceAnswer)
      const recorded = task.metadata.choice
      if (recorded.answer) { reply({ ok: true, task_id: task.id, answer, chat_event_id: recorded.chatEventId }); return }
      const result = await sendClosingReport(task, agent, answer.text,
        { trace_id: traceId, client_operation_id: operation_id, type: 'report', priority: 'normal' },
        { completion: { taskId: task.id, input: msg.choiceAnswer } })
      reply({ ok: true, task_id: task.id, answer: result.answer, chat_event_id: result.event_ids[0] })
      return
    }
    const previous = await fleetStore.getReportCloseOperationResult?.(operation_id)
    let reportEventId = previous?.reportEventId || null
    let chatEventId = previous?.chatEventId || null
    let closeEventId = previous?.closeEventId || null

    if (!reportEventId) {
      const insertedReport = await fleetStore.report?.(agent, task.id, summary, {
        trace_id: traceId,
        client_operation_id: operation_id,
        close_requested: !!close,
      })
      reportEventId = insertedReport?.id || null
      controlPlaneTraces.append({
        trace_id: traceId,
        component: 'fleet-store',
        operation: 'report.insert',
        status: 'stored',
        detail: { event_id: reportEventId, task_id: task.id, agent },
      })
    } else {
      controlPlaneTraces.append({
        trace_id: traceId,
        component: 'server',
        operation: 'report.idempotency',
        status: 'hit',
        detail: { event_id: reportEventId, operation_id },
      })
    }

    // A delegator can act as soon as its notice arrives. Persist completion first.
    if (close && !closeEventId) {
      const closeReason = reason || 'done'
      const { eventId } = await completeTaskLifecycle({
        fleetStore,
        agentId: agent,
        task,
        description: task.description,
        taskMetadataPatch: { close_reason: closeReason, closed_by: agent },
        eventMetadata: {
          trace_id: traceId,
          client_operation_id: operation_id,
          report_event_id: reportEventId,
          close_reason: closeReason,
          closed_by: agent,
        },
      })
      closeEventId = eventId || null
      controlPlaneTraces.append({
        trace_id: traceId,
        component: 'fleet-store',
        operation: 'report.close.insert',
        status: 'stored',
        detail: { event_id: closeEventId, task_id: task.id, reason: closeReason },
      })
    }

    if (!chatEventId && task.delegated_by) {
      const metadata = {
        trace_id: traceId,
        client_operation_id: operation_id,
        type: 'report',
        report_event_id: reportEventId,
        priority: 'normal',
      }
      if (close) {
        const result = await sendClosingReport(task, agent, summary, metadata)
        chatEventId = result.event_ids[0]
      } else {
        const text = await reportText(task, agent, summary)
        const insertedChat = await fleetStore.chat?.(agent, task.delegated_by, text, metadata)
        chatEventId = insertedChat?.id || null
      }
      controlPlaneTraces.append({
        trace_id: traceId,
        component: 'fleet-store',
        operation: 'report.chat.insert',
        status: 'stored',
        detail: { event_id: chatEventId, from: agent, to: task.delegated_by },
      })
    }

    broadcastState()
    reply({
      ok: true,
      task_id: task.id,
      task_description: task.description,
      report_event_id: reportEventId,
      chat_event_id: chatEventId,
      close_event_id: closeEventId,
      event_id: closeEventId || reportEventId,
      event_ids: [reportEventId, chatEventId, closeEventId].filter(id => id != null),
      operation_id,
      trace_id: traceId,
    })
    return
  }

  if (type === 'my-task') {
    const agentId = msg.agent
    if (!agentId) { error('missing agent'); return }
    const tasks = await fleetStore.getActiveTasksByAgentLimited?.(agentId, MY_TASK_TASK_LIMIT) || []
    const taskCount = await fleetStore.getActiveTaskCountByAgent?.(agentId) ?? tasks.length
    const task = tasks[0] || await fleetStore.getTaskByAgent?.(agentId) || null
    const view = msg.view === 'recent' ? 'recent' : 'default'
    const messages = await fleetStore.getInboxDeliveriesLimited?.(agentId, MY_TASK_DELIVERY_LIMIT, undefined, { view }) || []
    const messageCount = await fleetStore.getInboxDeliveryCount?.(agentId) ?? messages.length
    // Only when the page is short of the backlog: the header's "newest unshown"
    // has nothing to describe otherwise, and this is one extra query.
    const newestUnreadAt = view !== 'recent' && messageCount > messages.length
      ? await fleetStore.getNewestUnreadAt?.(agentId) ?? null
      : null
    reply({
      inbox_view: view,
      task,
      tasks: tasks.length ? tasks : (task ? [task] : []),
      messages,
      counts: {
        tasks: taskCount,
        messages: messageCount,
        task_limit: MY_TASK_TASK_LIMIT,
        message_limit: MY_TASK_DELIVERY_LIMIT,
        tasks_truncated: taskCount > tasks.length,
        messages_truncated: messageCount > messages.length,
        newest_unread_at: newestUnreadAt,
      },
    })
    return
  }

  // The unread count on its own, for the app-icon badge.
  //
  // Deliberately not `my-task`: that one also pulls a page of deliveries and
  // the agent's task rows, and its HTTP twin stamps a heartbeat on the agent it
  // is asked about — neither is something a badge refresh should do, and the
  // badge refreshes on every arrival and every read. This is the same canonical
  // number `my-task` reports as `counts.messages`, read from the same place:
  // unread rows in `recipients`. There is no PWA-specific count.
  //
  // Nothing here marks anything read.
  if (type === 'unread-count') {
    const agentId = msg.agent
    if (!agentId) { error('missing agent'); return }
    reply({ agent: agentId, count: await fleetStore.getInboxDeliveryCount?.(agentId) ?? 0 })
    return
  }

  // The "oh fuck" view. Deliberately separate from `my-task`: that one is a
  // delivery and is acked, this is a question about the fleet and must not be.
  // Nothing here marks anything read.
  if (type === 'raised-unread') {
    const hours = Math.max(1, Math.min(Number.parseInt(String(msg.hours), 10) || 24, 168))
    const since = new Date(Date.now() - hours * 3600_000).toISOString()
    const reader = ws._tldaAgentId || null
    const rows = []
    for (const row of await fleetStore.getUnreadRaisedFleetWide?.(since, msg.limit) || []) rows.push(await grantOpenedEventReaderRefs(row, reader))
    reply({ messages: rows, window_hours: hours, since })
    return
  }

  if (type === 'ack-inbox') {
    const agentId = msg.agent
    if (!agentId) { error('missing agent'); return }
    const eventIds = Array.isArray(msg.event_ids) ? msg.event_ids : []
    const readIds = await fleetStore.markEventsRead?.(agentId, eventIds) || []
    await fleetStore.updateHeartbeat?.(agentId)
    if (readIds.length) broadcastEvent('read-receipt', { event_ids: readIds, agent: agentId })
    reply({ ok: true, event_ids: readIds })
    return
  }

  if (type === 'inbox-status') {
    const { agent, status, tag } = msg
    if (!agent) { error('missing agent'); return }
    if (!INBOX_STATUSES.includes(status)) { error(`bad inbox status: ${status}`); return }
    await fleetStore.updateAgentMeta?.(agent, { inboxStatus: status, inboxStatusTag: tag || null })
    broadcastState(agent)
    reply({ ok: true, agent, status, tag: tag || null })
    return
  }

  if (type === 'delivery-channel') {
    const { caller: callerQuery, agent: agentQuery, channel: rawChannel } = msg
    if (!callerQuery) { error('missing caller'); return }
    const channel = validateDeliveryChannel(rawChannel)
    if (!channel) { error(`bad delivery channel: ${rawChannel}; use ${DELIVERY_CHANNELS.join(', ')}`); return }
    const caller = await fleetStore.findAgent?.(callerQuery)
    if (!caller) { error(`caller not found: ${callerQuery}`); return }
    const row = await fleetStore.findAgent?.(agentQuery || caller.id)
    if (!row) { error(`agent not found: ${agentQuery || caller.id}`); return }
    const targetLabel = row.friendly_name || row.id
    // Reported back to the caller, not a gate — see below.
    const self = caller.id === row.id
    // No authorization gate here. The fence lives in the MCP layer, which is where
    // agents act — see the authorization gate section in AGENTS.md.
    if (channel === 'tmux') {
      const route = resolveRpc('resolve-agent-route', row)
      if (route.via === 'none') { error(route.error); return }
      try {
        await sendDaemonEphemeral(route.machine_id, 'resolve-agent-route', { agent_id: row.id })
      } catch (e) {
        error(e.message)
        return
      }
    }
    await fleetStore.updateAgentMeta?.(row.id, { deliveryChannel: channel })
    broadcastState(row.id)
    reply({ ok: true, agent: row.id, target_label: targetLabel, caller: caller.id, channel, self })
    return
  }

  if (type === 'update-agent') {
    const { agent: agentData } = msg
    if (agentData?.id) {
      const forbidden = protectedAgentEditFields(agentData)
      if (forbidden.length) {
        error(`Cannot edit immutable identity/runtime route fields with update-agent: ${forbidden.join(', ')}`)
        return
      }
      if (agentData.friendly_name) {
        const cols = await fleetStore.checkNameAvailable([agentData.friendly_name], { excludeId: agentData.id, asFriendlyName: true })
        if (cols.length) {
          error(`Name "${agentData.friendly_name}" unavailable: ${cols.map(c => c.kind === 'pseudo_label' ? 'reserved routing label' : `collides with ${c.kind} on ${c.agent_id}`).join('; ')}`)
          return
        }
      }
      try {
        await fleetStore.upsertAgent(agentData)
      } catch (e) {
        if (e.message?.includes('already taken')) { error(e.message); return }
        throw e
      }
      broadcastState(agentData.id)
    }
    reply({ ok: true })
    return
  }

  if (type === 'agent-context') {
    if (msg.agentId != null && msg.contextPercent != null) {
      _contextState.set(msg.agentId, { percent: msg.contextPercent, inputTokens: msg.inputTokens || 0 })
      broadcastEvent('agent-context', { agent: msg.agentId, percent: msg.contextPercent, inputTokens: msg.inputTokens || 0 })
    }
    reply({ ok: true })
    return
  }

  // ---- rename ----
  if (type === 'rename') {
    const { agent: agentQuery, name: newName } = msg
    if (!agentQuery || newName == null) { error('agent and name required'); return }
    const agent = await fleetStore.findAgent(agentQuery)
    if (!agent) { error('agent not found'); return }
    if (newName) {
      // The same gate POST /api/rename already uses. This path used to ask
      // only nameTakenByOther, which compares names against names — so a rename
      // could take a name equal to another living agent's LABEL, which is the
      // fan-out this gate exists to stop, and it could take a reserved routing
      // word or an unaddressable string besides. Found by the singleton-label
      // wire test: `siren` held as a singleton label by one agent was still
      // available as a friendly name to another over this socket.
      const collisions = await fleetStore.checkNameAvailable([newName], { excludeId: agent.id, asFriendlyName: true }) || []
      if (newName === SERVER_OWNER_NAME) collisions.push({ name: newName, kind: 'server_owner' })
      if (collisions.length) { error(`Name "${newName}" unavailable: ${formatNameCollisions(collisions)}`); return }
    }
    try {
      await fleetStore.renameAgentFriendlyName(agent.id, newName, { actorId: agent.id, reason: 'ws-rename' })
      broadcastState(agent.id)
      reply({ ok: true, agent: agent.id, name: newName || null })
    } catch (e) {
      error(e.message)
    }
    return
  }

  // ---- lineage-stack operations ----
  if (type === 'lineage-stack') {
    const lineage = await fleetStore.getLineage(msg.lineage)
    if (!lineage) { error('lineage not found'); return }
    reply({
      lineage,
      stack: await fleetStore.getStack(lineage.id),
      history: await fleetStore.getLineageHistory(lineage.id),
    })
    return
  }

  if (type === 'lineage-push' || type === 'lineage-pop' || type === 'lineage-swap') {
    const assignments = Array.isArray(msg.name_assignments) ? msg.name_assignments : []
    const normalized = assignments.map(item => ({
      fleetId: item?.fleet_id,
      friendlyName: item?.friendly_name ?? null,
      prettyName: item?.pretty_name,
      labels: Array.isArray(item?.labels) ? item.labels : undefined,
    }))
    if (normalized.some(item => !item.fleetId)) { error('every name assignment requires fleet_id'); return }
    if (new Set(normalized.map(item => item.fleetId)).size !== normalized.length) {
      error('duplicate fleet_id in name assignments')
      return
    }
    try {
      let result
      if (type === 'lineage-push') {
        const incoming = await fleetStore.findAgent(msg.agent)
        if (!incoming) { error('incoming agent not found'); return }
        const lineage = await fleetStore.getLineage(msg.lineage) || await fleetStore.getOrCreateLineage(msg.lineage)
        const allowed = new Set([...(await fleetStore.getStack(lineage.id)).map(item => item.id), incoming.id])
        if (normalized.some(item => !allowed.has(item.fleetId))) { error('name assignment is outside the affected lineage'); return }
        result = await fleetStore.pushExisting(lineage.id, incoming.id, normalized, {
          actorId: msg.caller || null,
          reason: msg.reason || 'push-existing',
        })
      } else if (type === 'lineage-pop') {
        const lineage = await fleetStore.getLineage(msg.lineage)
        if (!lineage) { error('lineage not found'); return }
        const allowed = new Set((await fleetStore.getStack(lineage.id)).map(item => item.id))
        if (normalized.some(item => !allowed.has(item.fleetId))) { error('name assignment is outside the affected lineage'); return }
        result = await fleetStore.pop(lineage.id, normalized, {
          actorId: msg.caller || null,
          reason: msg.reason || 'pop',
        })
      } else {
        const recipient = await fleetStore.findAgent(msg.recipient)
        const incoming = await fleetStore.findAgent(msg.agent)
        if (!recipient || !incoming) { error('swap recipient and incoming agent are required'); return }
        const active = await fleetStore.getActiveStackEntry(recipient.id)
        if (!active) { error('swap recipient is not on an active lineage stack'); return }
        const allowed = new Set([...(await fleetStore.getStack(active.lineage_id)).map(item => item.id), incoming.id])
        if (normalized.some(item => !allowed.has(item.fleetId))) { error('name assignment is outside the affected lineage'); return }
        result = await fleetStore.swap(recipient.id, incoming.id, normalized, {
          actorId: msg.caller || null,
          reason: msg.reason || 'swap',
        })
      }
      broadcastState(result.affected)
      reply({ ok: true, ...result })
    } catch (e) {
      error(e.message)
    }
    return
  }

  // ---- label ----
  if (type === 'label') {
    const { agent: agentQuery, operation, labels, singleton } = msg
    const validValue = operation === 'replace'
      ? Array.isArray(labels)
      : (operation === 'add' || operation === 'remove')
        && (typeof labels === 'string' || Array.isArray(labels))
    if (!agentQuery || !validValue) {
      error('agent, operation, and labels are required; replace requires a list')
      return
    }
    const agent = await fleetStore.findAgent(agentQuery)
    if (!agent) { error('agent not found'); return }
    const result = await fleetStore.mutateAgentLabels(agent.id, operation, labels, {
      actorId: msg.caller || agent.id,
      singleton: singleton == null ? null : !!singleton,
    })
    broadcastState(agent.id)
    reply({ ok: true, ...result })
    return
  }

  // ---- kill-session ----
  if (type === 'kill-session') {
    const { agent: agentQuery } = msg
    const agent = await fleetStore.findAgent(agentQuery)
    if (!agent) { error('agent not found'); return }
    try {
      const { seat, result } = await killSession(agent)
      if (result?.terminal_unresolved) {
        error(`${seat.daemon_key} has no terminal binding for ${agent.friendly_name || agent.id}; nothing was killed or retired: ${result.reason}`)
        return
      }
      cancelKilledAgentStartup(agent.id, ws._tldaAgentId || null)
      await markAgentDeadAndRetire(agent.id, 'kill-session')
      // Killing the parent ends its native subagents too, but this handler has
      // not observed that — it has observed that it asked. The daemon's next
      // status batch establishes the parent's liveness and reconciles them from
      // it, with provenance.
      //
      // The event names who asked. Every browser and agent kill arrives here
      // over a logged-in connection, and until 2026-11-10 the event was
      // stamped with the server's own identity, so the chat card said the
      // server (dhirsh3 on the iMac) had killed an agent a collaborator had
      // killed by accident, and nobody could tell from the record. Skip:
      // "that's stupid". The operation ledger already held the sender; the
      // event now does too.
      const requester = ws._tldaAgentId || null
      const killEvent = {
        type: 'kill-session',
        from: requester || SERVER_OWNER_ID,
        to: agent.id,
        text: `Killed ${agent.friendly_name || agent.id}`,
        ...(requester ? { metadata: { requested_by: requester } } : {}),
      }
      await fleetStore.share(killEvent)
      // Pass the id, like the HTTP kill-session path — a no-arg broadcast
      // queues nothing and the death never reaches browsers.
      broadcastState(agent.id)
      reply({ ok: true, agent: agent.friendly_name || agent.id, ...result })
    } catch (e) { error(e.message) }
    return
  }

  // ---- hibernate-session ----
  if (type === 'hibernate-session') {
    const { agent: agentQuery } = msg
    const agent = await fleetStore.findAgent(agentQuery)
    if (!agent) { error('agent not found'); return }
    const { seat, error: seatError } = await agentRouteOrError(agent)
    if (!seat) { error(seatError); return }
    try {
      const condition = msg.automatic_hibernation
      if (condition !== undefined && (!Number.isSafeInteger(condition?.idle_seconds) || condition.idle_seconds <= 0)) {
        error('automatic hibernation requires a positive integer idle_seconds threshold')
        return
      }
      const result = await sendDaemonDurable(seat.daemon_key, 'kill-session', {
        ...terminalRpcPayload(agent, seat),
        ...(condition !== undefined ? { automatic_hibernation: { idle_seconds: condition.idle_seconds } } : {}),
      })
      if (result?.held || result?.unknown) {
        reply({ agent: agent.friendly_name || agent.id, ...result })
        return
      }
      // `ok` alone does not mean the session was killed: kill-session answers ok
      // when the daemon has no terminal binding for this agent, having done
      // nothing at all. Replying success to that leaves the caller believing the
      // agent went down — the process keeps running and re-announces as awake,
      // so the caller re-hibernates it every idle period forever, each round
      // reported as a success. Measured 2026-08-22 on testing: three agents
      // whose tmux sessions had been up 18-25h were "hibernated" at 00:03 and
      // again at 00:23, tmux session_created never changing, while an agent with
      // a ledger row hibernated correctly in the same sweep.
      //
      // The daemon's next verdict establishes the state; nothing is written
      // here. A pre-write would assert what the sweep has not yet observed.
      if (result?.terminal_unresolved) {
        error(`${seat.daemon_key} has no terminal binding for ${agent.friendly_name || agent.id}; nothing was hibernated`)
        return
      }
      broadcastState(agent.id)
      reply({ ok: true, agent: agent.friendly_name || agent.id, ...result })
    } catch (e) { error(e.message) }
    return
  }

  // ---- restart-agent-mcp ----
  // An agent whose MCP is dead cannot ask for it back, because asking is an MCP
  // call. So the restart is driven from here, and it is one operation rather
  // than a hibernate the operator has to follow with a wake: a half-finished
  // sequence leaves the agent switched off, which is worse than the fault.
  //
  // The cycle is kill-session then wake. `wake` alone is not a restart — a live
  // process short-circuits to alreadyAlive (daemon/wake-core.mjs:18), and
  // takeover_existing is cross-daemon only (:23-25), so the session has to be
  // gone before the wake. Identity survives: wake carries the fleet id, resumes
  // the recorded session, and hibernating never sets `dead`, so the agent keeps
  // its name.
  if (type === 'restart-agent-mcp') {
    const { agent: agentQuery } = msg
    const agent = await fleetStore.findAgent(agentQuery)
    if (!agent) { error('agent not found'); return }
    if (agent.human) { error('cannot restart a human'); return }
    if (agent.dead) { error('agent is dead; reanimate it instead'); return }
    const { seat, error: seatError } = await agentRouteOrError(agent)
    if (!seat) { error(seatError); return }
    const ownerDaemon = daemonConnections.get(seat.daemon_key)
    if (!ownerDaemon || ownerDaemon.readyState !== 1) {
      error(`No fleet-daemon connected for ${seat.daemon_key}`)
      return
    }
    try {
      await sendDaemonDurable(seat.daemon_key, 'kill-session', terminalRpcPayload(agent, seat))
      // A restart kills the session and wakes it again, so the native subagents
      // under the old process are gone and the new one starts with none. That
      // needs no continuity modelling and no pre-write here: the kill and the
      // wake each produce a daemon status batch, and the descendants are
      // reconciled from whichever one establishes the parent as not awake.
      const result = await runWakeRouteLifecycle({
        agentId: agent.id,
        agent,
        daemonKey: seat.daemon_key,
        ownerDaemon,
        nudgeText: null,
        returnNoticeText: 'Your MCP was restarted. Call login(), then inbox().',
        enterDelayMs: wakeEnterDelayMs(agent),
        notifyDelayMs: wakeNotifyDelayMs(agent),
        notifyReadyTimeoutMs: wakeNotifyReadyTimeoutMs(agent),
        sendDaemonDurable,
        appendControlTrace: (event) => controlPlaneTraces.append(event),
        getAgentDaemonRoute: (id) => fleetStore.getAgentDaemonRoute(id),
        insertWakeLifecycleEvent: async () => {
          await fleetStore.insertEventRecord({
            type: 'lifecycle',
            timestamp: new Date().toISOString(),
            from: agent.id,
            to: agent.id,
            text: 'MCP restarted',
            unread: false,
          }, { notify: false })
        },
      })
      broadcastState()
      reply({ ok: true, agent: agent.friendly_name || agent.id, action: result.action })
    } catch (e) { error(e.message) }
    return
  }

  // ---- agent-accounts / move-account ----
  // The account an agent bills to. The owning daemon answers which accounts it
  // can launch this agent on; a move is the restart above with the account
  // passed to the wake, so the agent keeps its conversation and identity. The
  // choice is checked against the daemon's list before the kill, so a refused
  // account never leaves the agent hibernated.
  if (type === 'agent-accounts' || type === 'move-account') {
    const { agent: agentQuery } = msg
    const agent = await fleetStore.findAgent(agentQuery)
    if (!agent) { error('agent not found'); return }
    if (agent.human) { error('a human has no account to move'); return }
    if (agent.dead) { error('agent is dead; reanimate it instead'); return }
    const { seat, error: seatError } = await agentRouteOrError(agent)
    if (!seat) { error(seatError); return }
    const ownerDaemon = daemonConnections.get(seat.daemon_key)
    if (!ownerDaemon || ownerDaemon.readyState !== 1) {
      error(`No fleet-daemon connected for ${seat.daemon_key}`)
      return
    }
    try {
      let choices
      try {
        choices = await sendDaemonDurable(seat.daemon_key, 'agent-accounts', { fleet_id: agent.id })
      } catch (rpcErr) {
        if (type === 'agent-accounts' && /^unknown op:\s*agent-accounts$/i.test(String(rpcErr?.message || ''))) {
          reply({ ok: true, agent: agent.friendly_name || agent.id, accounts: [], current: null, unsupported: true, reason: rpcErr.message })
          return
        }
        throw rpcErr
      }
      if (type === 'agent-accounts') {
        // The chat composer asks this for a usage-limited agent: the account it
        // may be moved to, or null (server/lib/usage-limit-move.mjs).
        const extra = msg.usage_limit_move ? { usage_limit_move: await usageLimitMoveFor(agent, choices) } : {}
        reply({ agent: agent.friendly_name || agent.id, ...choices, ...extra })
        return
      }
      const account = typeof msg.account === 'string' ? msg.account : ''
      const moved = await runMoveAccountLifecycle({
        agent,
        daemonKey: seat.daemon_key,
        ownerDaemon,
        account,
        choices,
        killPayload: terminalRpcPayload(agent, seat),
        sendDaemonDurable,
        rpcOptions: wakeRpcOptions(),
        appendControlTrace: (event) => controlPlaneTraces.append(event),
        getAgentDaemonRoute: (id) => fleetStore.getAgentDaemonRoute(id),
        insertWakeLifecycleEvent: async () => {
          await fleetStore.insertEventRecord({
            type: 'lifecycle',
            timestamp: new Date().toISOString(),
            from: agent.id,
            to: agent.id,
            text: `Moved to account ${account}`,
            unread: false,
          }, { notify: false })
        },
        broadcastState,
      })
      reply(moved)
    } catch (e) { error(e.message) }
    return
  }

  // ---- interrupt ----
  if (type === 'interrupt') {
    const { agent: agentQuery } = msg
    const agent = await fleetStore.findAgent(agentQuery)
    if (!agent) { error('agent not found'); return }
    const route = resolveRpc('interrupt', agent)
    if (route.via === 'none') { error(route.error); return }
    try {
      const result = await sendDaemonDurable(route.machine_id, 'interrupt', { agent_id: agent.id })
      if (result?.stopped) {
        const interruptEvent = { type: 'interrupt', from: SERVER_OWNER_ID, to: agent.id, text: `Interrupted ${agent.friendly_name || agent.id}` }
        await fleetStore.share(interruptEvent)
      }
      broadcastState(agent)
      reply({ ok: true, agent: agent.friendly_name || agent.id, ...result })
    } catch (e) { error(e.message) }
    return
  }

  // ---- soft-interrupt ----
  if (type === 'soft-interrupt') {
    const { agent: agentQuery } = msg
    const agent = await fleetStore.findAgent(agentQuery)
    if (!agent) { error('agent not found'); return }
    const route = resolveRpc('soft-interrupt', agent)
    if (route.via === 'none') { error(route.error); return }
    try {
      const result = await sendDaemonDurable(route.machine_id, 'soft-interrupt', { agent_id: agent.id })
      reply({ ok: true, agent: agent.friendly_name || agent.id, ...result })
    } catch (e) { error(e.message) }
    return
  }

  // (The authoritative `spawn` handler is above — it runs through
  // performAuthorizedSpawn / authorizeSpawn and returns for every spawn message.
  // A second, older `if (type === 'spawn')` block used to live here that sent the
  // daemon RPC WITHOUT permission authorization or a permissionGrant; it was dead
  // (unreachable after the first handler's return) and a latent self-escalation
  // bypass, so it was removed. Do not reintroduce an unauthorized spawn path.)

  // ---- send-key ----
  if (type === 'send-key') {
    const { agent: agentQuery, key } = msg
    const agent = await fleetStore.findAgent(agentQuery)
    if (!agent) { error('agent not found'); return }
    const route = resolveRpc('send-key', agent)
    if (route.via === 'none') { error(route.error); return }
    try {
      const result = await sendDaemonDurable(route.machine_id, 'send-key', { agent_id: agent.id, key })
      reply(result)
    } catch (e) { error(e.message) }
    return
  }

  // ---- send-text ----
  if (type === 'send-text') {
    const { agent: agentQuery, text, enter } = msg
    const agent = await fleetStore.findAgent(agentQuery)
    if (!agent) { error('agent not found'); return }
    const route = resolveRpc('send-text', agent)
    if (route.via === 'none') { error(route.error); return }
    try {
      const result = await sendDaemonDurable(route.machine_id, 'send-text', { agent_id: agent.id, text, enter: enter !== false })
      reply(result)
    } catch (e) { error(e.message) }
    return
  }

  // ---- capture-pane ----
  if (type === 'capture-pane') {
    const { agent: agentQuery, lines } = msg
    const agent = await fleetStore.findAgent(agentQuery)
    if (!agent) { error('agent not found'); return }
    const route = resolveRpc('capture-pane', agent)
    if (route.via === 'none') { error(route.error); return }
    try {
      const result = await sendDaemonEphemeral(route.machine_id, 'capture-pane', { agent_id: agent.id, lines: lines || 50 }, { timeoutMs: CAPTURE_PANE_RPC_TIMEOUT_MS })
      reply(result)
    } catch (e) { error(e.message) }
    return
  }

  // ---- check-alive ----
  if (type === 'check-alive') {
    const { agent: agentQuery } = msg
    const agent = await fleetStore.findAgent(agentQuery)
    if (!agent) { error('agent not found'); return }
    const { seat, error: seatError } = await agentRouteOrError(agent)
    if (!seat) { error(seatError); return }
    try {
      const result = await sendDaemonEphemeral(seat.daemon_key, 'check-alive', { agent_id: agent.id })
      const liveness = livenessFromCheckAliveResult(agent.id, result)
      recordExplicitCheckAliveLiveness(liveness)
      reply(liveness)
    } catch (e) { error(e.message) }
    return
  }

  // ---- plan-mode-respond ----
  if (type === 'plan-mode-respond') {
    const { agent: agentQuery, response } = msg
    const agent = await fleetStore.findAgent(agentQuery)
    if (!agent) { error('agent not found'); return }
    if (!isPlanModeResponse(response)) { error('response must be approve, supervised, or reject'); return }
    const { seat, error: seatError } = await agentRouteOrError(agent)
    if (!seat) { error(seatError); return }
    try {
      let result = await sendDaemonDurable(seat.daemon_key, 'send-text', terminalRpcPayload(agent, seat, { text: planModeResponseKey(response), enter: false }))
      await fleetStore.updateAgentMeta?.(agent.id, { permission_mode: null, inPlanMode: false, planModeType: null })
      // Persist response on the plan_approval event
      const pending = pendingPlanApprovals.get(agent.id)
      if (pending?.eventId) {
        const now = new Date().toISOString()
        const patch = response === 'reject' ? { rejectedAt: now } : { approvedAt: now, mode: response }
        try {
          await fleetStore.updateEventMetadata(pending.eventId, patch)
          broadcastEvent('event-update', { id: pending.eventId, metadata_patch: patch })
        } catch {}
        pendingPlanApprovals.delete(agent.id)
      }
      broadcastState(agent.id)
      reply(result)
    } catch (e) { error(e.message) }
    return
  }

  // ---- plan-mode-toggle ----
  if (type === 'plan-mode-toggle') {
    const { agent: agentQuery } = msg
    const agent = await fleetStore.findAgent(agentQuery)
    if (!agent) { error('agent not found'); return }
    const { seat, error: seatError } = await agentRouteOrError(agent)
    if (!seat) { error(seatError); return }
    try {
      const cap1 = await sendDaemonEphemeral(seat.daemon_key, 'capture-pane', terminalRpcPayload(agent, seat, { lines: 5 }))
      const currentMode = parsePermissionMode(cap1?.pane)
      const btabs = permissionModeKeypresses(currentMode)
      for (let i = 0; i < btabs; i++) {
        await sendDaemonEphemeral(seat.daemon_key, 'send-key', terminalRpcPayload(agent, seat, { key: 'BTab' }))
        if (i < btabs - 1) await new Promise(r => setTimeout(r, 150))
      }
      if (btabs > 0) await new Promise(r => setTimeout(r, 300))
      const cap2 = await sendDaemonEphemeral(seat.daemon_key, 'capture-pane', terminalRpcPayload(agent, seat, { lines: 5 }))
      const finalMode = parsePermissionMode(cap2?.pane)
      await fleetStore.updateAgentMeta?.(agent.id, { permission_mode: finalMode === 'default' ? null : finalMode })
      broadcastState(agent.id)
      reply({ ok: true, mode: finalMode, was: currentMode })
    } catch (e) { error(e.message) }
    return
  }

  // ---- mark-event-read ----
  if (type === 'mark-event-read') {
    const { event_id, agent: rawAgent } = msg
    if (!event_id || !rawAgent) { error('event_id and agent required'); return }
    const agent = await fleetStore.findAgent(rawAgent)
    const agentId = agent?.id || rawAgent
    const changed = await fleetStore.markEventRead?.(parseInt(event_id, 10), agentId)
    if (changed) broadcastEvent('read-receipt', { event_ids: [parseInt(event_id, 10)], agent: agentId })
    reply({ ok: true, changed: !!changed })
    return
  }

  // ---- prompt-respond ----
  if (type === 'prompt-respond') {
    const { eventId, response } = msg
    if (!eventId) { error('Missing eventId'); return }
    try {
      if (!await recordLegacyResponse(fleetStore, eventId, response, broadcastEvent)) {
        error('Use the reviewed action decision'); return
      }
      reply({ ok: true })
    } catch (e) { error(e.message) }
    return
  }

  // ---- terminal-card ----
  if (type === 'terminal-card') {
    const { from: rawFrom, reason } = msg
    if (!rawFrom) { error('missing from'); return }
    const agent = await fleetStore.findAgent(rawFrom)
    if (!agent) { error(`Agent not found: "${rawFrom}"`); return }
    const route = resolveRpc('resolve-agent-route', agent)
    if (route.via === 'none') { error(route.error); return }
    try {
      await sendDaemonEphemeral(route.machine_id, 'resolve-agent-route', { agent_id: agent.id })
    } catch (e) {
      error(e.message)
      return
    }
    const label = agent.friendly_name || agent.id.slice(0, 12)
    const text = reason ? `${label}: ${reason}` : `${label}: terminal requested`
    const event = await fleetStore.share?.({
      type: 'terminal_card', from: agent.id, to: SERVER_OWNER_ID, text,
      metadata: JSON.stringify({ reason: reason || null, agentId: agent.id, agentLabel: label }),
    })
    reply({ ok: true, event_id: event?.id })
    return
  }

  // ---- subscription rows ----
  if (type === 'subscribe') {
    const { caller: callerQuery, target: targetQuery, query, notification_policy: policy } = msg
    if (!callerQuery || !query || !policy) { error('missing caller, query, or notification_policy'); return }
    const caller = await fleetStore.findAgent?.(callerQuery)
    const target = await fleetStore.findAgent?.(targetQuery || callerQuery)
    if (!caller || !target) { error('caller or target not found'); return }
    // No authorization gate here. The fence lives in the MCP layer, which is where
    // agents act — see the authorization gate section in AGENTS.md. The checks
    // below are input validation, not authorization, and they stay.
    if (policy !== 'immediate' && policy !== 'hold' && !/^batch\(.+\)$/.test(policy)) {
      error('notification_policy must be immediate, hold, or batch(spec)'); return
    }
    const bareBatchNumber = batchUnitMissing(policy)
    if (bareBatchNumber) {
      error(`${bareBatchNumber} what? A batch window needs a unit — batch(${bareBatchNumber}s), batch(${bareBatchNumber}m), or batch(${bareBatchNumber}h).`); return
    }
    if (/^batch\(.+\)$/.test(policy) && !decideSubscriptionDelivery({ policy })) {
      error('unsupported batch notification_policy; use a duration like batch(5m), batch(30s), or batch(1h)'); return
    }
    const docMatch = query.match(/^doc:([^\s]+)$/i)
    if (!docMatch && (/\b(doc|event|type|since|after|before|agent):/i.test(query) || /\bto:me\b/i.test(query))) {
      error('unsupported subscription query term: stage-1 supports directional fleet labels or a single doc:<name> query'); return
    }
    if (!docMatch) {
      try { parseFilter(query) } catch (e) { error(`bad subscription query: ${e.message}`); return }
    }
    // No second row under the old name: the subscription's own `query` is the
    // filter, and the resolver reads it directly.
    const adapter = docMatch ? 'document_monitor' : 'subscription'
    const adapterId = null
    const subscription = await fleetStore.addSubscription({ owner: target.id, query, notificationPolicy: policy, createdBy: caller.id, adapter, adapterId })
    // Arm after the row exists — the subscriber set is read from the table.
    if (docMatch) tldaFeedback.arm(docMatch[1])
    // The owner's subscriptions are part of its agent row now, so the panel
    // learns about this one the same way it learns about any other change.
    broadcastState(target.id)
    reply(subscription)
    return
  }

  if (type === 'subscriptions') {
    // Reads are deliberately not gated. The authorization fence is a small
    // coordination friction in the MCP layer, not a security boundary — see the
    // authorization gate section in AGENTS.md. This read was previously limited to
    // self-or-delegator, which made it unusable from Skip's own browser. Do not
    // reintroduce a gate here.
    const { caller: callerQuery, target: targetQuery } = msg
    if (!callerQuery) { error('missing caller'); return }
    const target = await fleetStore.findAgent?.(targetQuery || callerQuery)
    if (!target) { error('target not found'); return }
    // The same list the panel gets, from the same composition: floor and granted
    // first, then held rows. Answering with stored rows alone told an agent it had
    // "No subscriptions" while the floor was delivering to it perfectly well —
    // which is the precise lie this feature exists to remove, just on the agent's
    // surface rather than Skip's. One question, one answer, both surfaces.
    const held = (await fleetStore.getSubscriptionsByOwner(target.id)) || []
    reply(agentWithSubscriptions(target, { [target.id]: held }).subscriptions)
    return
  }

  // Change a subscription's notification policy. This is the third verb the
  // subscription surface always implied and never had: you could add a row and
  // delete a row, and a mandatory row can be neither — the delete trigger says
  // "set its policy to hold instead" and there was nothing that set a policy.
  // Skip asked to stop being notified about everyone else's mail; `to:me` is
  // mandatory, so until now the answer was that it could not be done.
  if (type === 'subscription-policy') {
    const { caller: callerQuery, subscription_id: subscriptionId, notification_policy: policy } = msg
    if (!callerQuery || !subscriptionId || !policy) { error('missing caller, subscription_id, or notification_policy'); return }
    const caller = await fleetStore.findAgent?.(callerQuery)
    const subscription = await fleetStore.getSubscription(subscriptionId)
    if (!caller || !subscription) { error('caller or subscription not found'); return }
    // Input validation, not authorization — the same three shapes `subscribe`
    // accepts, checked by the same code, so the two verbs cannot drift apart.
    if (policy !== 'immediate' && policy !== 'hold' && !/^batch\(.+\)$/.test(policy)) {
      error('notification_policy must be immediate, hold, or batch(spec)'); return
    }
    const bareBatchNumber = batchUnitMissing(policy)
    if (bareBatchNumber) {
      error(`${bareBatchNumber} what? A batch window needs a unit — batch(${bareBatchNumber}s), batch(${bareBatchNumber}m), or batch(${bareBatchNumber}h).`); return
    }
    if (/^batch\(.+\)$/.test(policy) && !decideSubscriptionDelivery({ policy })) {
      error('unsupported batch notification_policy; use a duration like batch(5m), batch(30s), or batch(1h)'); return
    }
    const updated = await fleetStore.setSubscriptionPolicy(subscription.subscription_id, policy)
    if (!updated) { error(`subscription ${subscription.subscription_id} not found`); return }
    broadcastState(subscription.owner)
    reply(updated)
    return
  }

  if (type === 'unsubscribe') {
    const { caller: callerQuery, subscription_id: subscriptionId } = msg
    if (!callerQuery || !subscriptionId) { error('missing caller or subscription_id'); return }
    const caller = await fleetStore.findAgent?.(callerQuery)
    const subscription = await fleetStore.getSubscription(subscriptionId)
    if (!caller || !subscription) { error('caller or subscription not found'); return }
    // No authorization gate here. The fence lives in the MCP layer, which is where
    // agents act — see the authorization gate section in AGENTS.md.
    if (subscription.adapter === 'wiretap' && subscription.adapter_id) await fleetStore.endWiretap(subscription.adapter_id)
    await fleetStore.endSubscription(subscription.subscription_id)
    // Release after the row is marked — the remaining-subscriber check reads the
    // table, and that read is live-only.
    if (subscription.adapter === 'document_monitor') {
      const docMatch = String(subscription.query || '').match(/^doc:([^\s]+)$/i)
      if (docMatch) await tldaFeedback.releaseIfUnsubscribed(docMatch[1])
    }
    broadcastState(subscription.owner)
    reply({ ok: true, subscription_id: subscription.subscription_id })
    return
  }

  // ---- retract ----
  if (type === 'retract') {
    const { agent: rawAgent, task_id } = msg
    if (!rawAgent) { error('missing agent'); return }
    const agentId = (await fleetStore.findAgent(rawAgent))?.id || rawAgent
    const task = task_id ? await fleetStore.getTask?.(task_id) : await fleetStore.getTaskByAgent?.(agentId)
    if (!task) { error('no active task'); return }
    const result = await fleetStore.retractTask?.(task, {
      recipientExposed: hasOpenFleetSocketForAgent(task.agent, ws),
      retractedBy: msg.from || null,
    }) || { task_id: task.id, mode: 'removed_task_only' }
    broadcastState()
    reply({ ok: true, ...result })
    return
  }

  // ---- shared-docs-set ----
  if (type === 'shared-docs-set') {
    const { doc, path: docPath, title, agent, ephemeral } = msg
    if (!doc) { error('missing doc'); return }
    await fleetStore.upsertSharedDoc({ doc, path: docPath, title, agent, ephemeral })
    reply({ ok: true })
    return
  }

  // ---- shared-docs-get ----
  if (type === 'shared-docs-get') {
    reply(await fleetStore.getSharedDocs())
    return
  }

  // ---- filter subscriptions ----
  //
  // A panel says "here is my filter and how much I can show". Subscribing gets
  // it the live stream; `window` also gets it the matching history, decided by
  // the SAME predicate, so the panel needs no global client-side buffer to
  // replay. Without this the subscription only ever carried live events, so a
  // panel had to be fed from the browser's event store — which is the thing
  // being deleted, and which was the bug: it resolved names against a paged
  // roster the server does not have to guess at.
  if (type === 'subscribe-filter') {
    try {
      const { subId, filter } = msg
      if (!subId) return error('subscribe-filter requires subId')
      const humanId = msg.humanId || ws._tldaAgentId || null
      const humanName = msg.humanName || null
      filterSubscriptions.subscribe(ws, subId, filter || null, {
        humanId,
        humanName,
        eventTypes: msg.eventTypes,
      })
      reply({ ok: true, ...filterSubscriptions.stats() })

      const window = Math.min(Math.max(parseInt(msg.window) || 0, 0), 500)
      if (window > 0) {
        // Which tab, whose panel and which kind of read, on every log line the
        // pool writes for it, so a burst of history reads names its source.
        const historyContext = page => ({
          requestId: `subscribe:${randomUUID()}`, caller: humanId, surface: 'subscribe-filter',
          connection: ws._wsSessionId || null, subId, window, page,
        })
        const readHistory = ({ after = null, page }) => {
          const _requestContext = historyContext(page)
          const startedAt = performance.now()
          return filterSubscriptions.history(filter || null, {
            humanId, humanName, limit: window, before: msg.before || null, beforeId: msg.beforeId, after,
            // history() walks newest-first and cuts at `limit`, so it asks for
            // newest-first — from SQL, not by reversing an array afterwards.
            // Blocks carry their own exact agent list per time range, so the
            // query is that disjunction. `agentIds` remains for the callers that
            // still hand a flat set.
            queryPage: ({ before, beforeId, blocks, agentIds, limit }) =>
              blocks?.length
                ? fleetSearchStore.queryChatHistoryBlocks({ blocks, before, beforeId, limit, order: 'desc', continuation: true, _requestContext })
                : fleetSearchStore.queryChatHistory({ before, agents: agentIds || [], limit, order: 'desc', _requestContext }),
          }).then(result => {
            // One line per slow subscription read, beside its per-pass request
            // lines: how many passes and rows it took to keep `window` rows.
            const ms = performance.now() - startedAt
            if (ms >= Number(process.env.TLDA_SEARCH_REQUEST_LOG_MS || 1000)) {
              appendSlowQueryLine({
                ts: new Date().toISOString(), kind: 'subscribe-history', ms: Math.round(ms),
                passes: result.reads, rowsExamined: result.rowsExamined, pageSize: result.pageSize,
                kept: result.events.length, truncated: result.truncated, context: _requestContext,
              }, 'subscribe-history')
            }
            return result
          })
        }
        // CATCH-UP AFTER A RESTART. On reconnect a panel names its newest row
        // (`after`) and the boot it last heard from (`afterBootId`). Only when
        // this server process is a different boot does it read just the rows
        // since then: nothing could change while no server was running, so
        // what the panel holds is still what a full window would return. Any
        // other reconnect -- the socket dropped while this process kept
        // serving -- refetches the full window as before, because read
        // receipts, reviewed actions and timer updates change held rows in
        // place and reach a panel only as live pushes it may have missed.
        //
        // Known hole: an in-place update written between this tab's socket
        // closing and the old process exiting is not repaired by a catch-up.
        // That window is the shutdown itself.
        //
        // If the rows since then fill the window, the reply is the full window,
        // read exactly as a first subscribe reads it. The catch-up starts
        // CATCH_UP_OVERLAP_MS before the anchor: a live push still being
        // resolved when the socket closed can be older than a row the tab did
        // receive, and the client merges the overlap by id.
        const afterBootId = Number(msg.afterBootId)
        const catchUpFrom = !msg.before && typeof msg.after === 'string' && Number.isFinite(afterBootId)
          && afterBootId !== SERVER_BOOT_ID && Number.isFinite(Date.parse(msg.after))
          ? new Date(Date.parse(msg.after) - CATCH_UP_OVERLAP_MS).toISOString()
          : null
        const historyRead = catchUpFrom
          ? readHistory({ after: catchUpFrom, page: 'catch-up' }).then(page =>
            !page.hasMore && !page.truncated && page.events.length < window
              ? { ...page, catchUp: true }
              : readHistory({ page: 'catch-up-overflow' }))
          : readHistory({ page: msg.before ? 'older' : 'window' })
        // Deliberately after reply(): the subscription is live from the moment
        // subscribe() returns, so an event arriving during this query is pushed
        // rather than lost, and the client dedupes by id. The reverse order
        // would open a window where an event is in neither stream.
        historyRead.then(async page => {
          if (ws.readyState !== 1) return
          // Chronological for the panel, which renders oldest at the top. This
          // is the one place the page is turned around, and it is turning around
          // a list the walker built, not undoing a sort the database did.
          // Read state is per recipient, so history has to be resolved for the
          // agent who is looking — otherwise a group message reads as "read" for
          // everyone the moment a single recipient opens it.
          const events = await fleetStore.resolveChatRows(page.events.slice().reverse(), {
            serverOwnerId: SERVER_OWNER_ID, serverOwnerName: SERVER_OWNER_NAME,
            readerId: humanId || SERVER_OWNER_ID,
          })
          // Name-at-send for every participant. HISTORY only: a live push's
          // name-at-send IS the current name, so the renderer's fallback is
          // already right there, and stamping it would be work per event for no
          // difference. Without this the panel had no stamps at all and every
          // historical line resolved its participants against the CURRENT
          // roster — dynamic scope, so the same line read differently depending
          // on when it was opened, and a participant since gone from the roster
          // rendered as a bare `fleet:` address.
          //
          // Cost is per DISTINCT PARTICIPANT in the page, not per row and not
          // per agent in the fleet: `nameSpansFor` chunks the ids and runs two
          // index-driven queries — `idx_name_history_fleet` on
          // (fleet_id, from_ts), and the `agents` primary key.
          await stampNames(events)
          sendFleetPush(ws, { event: 'filter-events', data: {
            subId, events, reason: 'history',
            requestBefore: msg.before || null, requestBeforeId: msg.beforeId ?? null,
            nextCursorId: page.nextCursorId, hasMore: page.hasMore, nextCursor: page.nextCursor, truncated: page.truncated,
            bootId: SERVER_BOOT_ID, ...(page.catchUp ? { catchUp: true } : {}),
          } })
        }).catch(e => {
          // A panel that silently gets no history is the failure being removed,
          // so this is reported to the client rather than only logged here.
          console.warn('[filter-subs] history failed:', e.message)
          try {
            sendFleetPush(ws, { event: 'filter-events', data: {
              subId, events: [], reason: 'history', requestBefore: msg.before || null, error: e.message,
            } })
          } catch { /* socket already gone */ }
        })
      }
    } catch (e) { error(e.message) }
    return
  }

  if (type === 'unsubscribe-filter') {
    try {
      if (!msg.subId) return error('unsubscribe-filter requires subId')
      filterSubscriptions.unsubscribe(ws, msg.subId)
      reply({ ok: true, ...filterSubscriptions.stats() })
    } catch (e) { error(e.message) }
    return
  }

  // Unknown message type — don't error, just ignore (forward compatibility)
  if (id) reply({ ok: false, error: `unknown type: ${type}` })
}

// Bounds ONLY the caller's wait for the correlated chat reply frame. The
// insert behind that frame is not cancelled and no dedup state is touched:
// if this deadline fires, the message may already be stored, and a retry
// with the same _tempId recovers the original result. The chat handler's
// pre-reply chain (recipient resolution plus one event insert) normally
// completes in milliseconds, so 30s is a wide margin. One precise limit:
// a synchronous event-loop stall inside the insert cannot be interrupted
// by this timer — it fires only when the loop next yields.
const INTERNAL_CHAT_REPLY_DEADLINE_MS = 30_000

async function dispatchInternalChat(payload, { type = 'chat', authorizeRecipients, hostedDocumentCompletionOwner = null } = {}) {
  const id = `internal-email-${randomUUID()}`
  // Chat dispatch queues insertion and returns before its reply. Wait for the
  // correlated result, including when a retry joins an in-flight insertion.
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(
        `internal chat reply not confirmed within ${INTERNAL_CHAT_REPLY_DEADLINE_MS}ms `
        + `(id=${id}, _tempId=${payload?._tempId || 'none'}, to=${payload?.to || 'none'}): `
        + 'outcome unconfirmed — the insert may have completed; '
        + 'retry with the same _tempId to recover the original result',
      ))
    }, INTERNAL_CHAT_REPLY_DEADLINE_MS)
    const settleResolve = (value) => { clearTimeout(timer); resolve(value) }
    const settleReject = (error) => { clearTimeout(timer); reject(error) }
    const ws = {
      readyState: 1,
      _authorizeFleetRecipients: authorizeRecipients,
      _hostedDocumentCompletionOwner: hostedDocumentCompletionOwner,
      send(raw) {
        try {
          const frame = JSON.parse(String(raw))
          if (frame.id !== id) return
          if (frame.error) settleReject(Object.assign(new Error(frame.error?.message || String(frame.error)), typeof frame.error === 'object' ? frame.error : {}))
          else settleResolve(frame.result)
        } catch (error) { settleReject(error) }
      },
    }
    handleFleetWsMessage(ws, { id, type, ...payload }).catch(settleReject)
  })
}

// ---------- Skill qualification checking (server-side) ----------
//
// Rules live in ~/.claude/qualifications.json. Two rule types:
//   { "edit": "*.tex", "requires": ["writing-core"] }         — file extension trigger
//   { "tool": "playwright/*", "requires": ["testing-apps"] }  — tool call trigger
//
// Checked both reactively (daemon activity events) and preventively
// (PreToolUse hook calls /api/education/check with tool+file info).
// When an agent hasn't read a required skill, posts to pendingEducation
// which the hook returns as a blocking response.

// Rule sources, in strict order (loadQualifications):
//   1. TLDA_QUALIFICATIONS_FILE, JSON { rules } — used by integration tests to
//      exercise rules without touching the live config;
//   2. the synced dot-claude project's surface-manifest.yml, gates.rules — the
//      guidance source itself, kept current by tlda's source sync;
//   3. ~/.claude/qualifications.json, JSON { rules };
//   4. none: 0 rules, and the skill gate fails open.
// A source that is absent or carries no rules array falls through to the next.
const QUALIFICATIONS_OVERRIDE_FILE = process.env.TLDA_QUALIFICATIONS_FILE || ''
const QUALIFICATIONS_MANIFEST_FILE = path.join(PROJECTS_DIR, GUIDANCE_PROJECT, 'source', 'surface-manifest.yml')
const HOME_QUALIFICATIONS_FILE = path.join(os.homedir(), '.claude', 'qualifications.json')
let _qualRules = []
const _qualAgentReads = new Map()     // agentId → Set of skill keys + file paths
const _qualAgentPartialSkillReads = new Map()
const _qualAgentDismissed = new Map() // agentId → Map<dismissKey, {skill, reason, scope, trigger, ts}> (dismissKey = skillName | skillName@filepath)
const _qualAgentOwed = new Map()      // agentId → Map<skillName, {scope, trigger, triggerShort}> — latest context per owed skill, for dismiss lookup

// Dismiss scope: dispositional skills (the `*` rule) and tool-triggered skills
// are session-scoped (one dismissal sticks for the session). Edit-specific
// skills are file-scoped (re-prompt on the next file).
function qualDismissKey(skillName, scope, trigger) {
  return scope === 'file' ? `${skillName}@${trigger}` : skillName
}

function readQualificationSource() {
  const sources = QUALIFICATIONS_OVERRIDE_FILE
    ? [{ file: QUALIFICATIONS_OVERRIDE_FILE, rules: raw => JSON.parse(raw)?.rules }]
    : [
        { file: QUALIFICATIONS_MANIFEST_FILE, rules: raw => parseYaml(raw)?.gates?.rules },
        { file: HOME_QUALIFICATIONS_FILE, rules: raw => JSON.parse(raw)?.rules },
      ]
  const skipped = []
  for (const source of sources) {
    if (!fs.existsSync(source.file)) { skipped.push(`${source.file} absent`); continue }
    const rules = source.rules(fs.readFileSync(source.file, 'utf8'))
    if (!Array.isArray(rules)) { skipped.push(`${source.file} has no rules array`); continue }
    return { file: source.file, rules, skipped }
  }
  return { file: null, rules: [], skipped }
}

function loadQualifications() {
  try {
    const { file: qualPath, rules, skipped } = readQualificationSource()
    if (!qualPath) {
      _qualRules = []
      console.log(`[qualification] no rules source (${skipped.join('; ')}); loaded 0 rules — the skill gate fails open`)
      return
    }
    _qualRules = rules.map(r => {
      const rule = { requires: r.requires || [] }
      if (r.edit) {
        rule.type = 'edit'
        rule.pattern = r.edit
        rule.re = qualGlobToRegex(r.edit)
      } else if (r.tool) {
        rule.type = 'tool'
        rule.pattern = r.tool
        rule.re = qualGlobToRegex(r.tool)
      }
      if (r.condition) rule.condition = r.condition
      if (Array.isArray(r.surfaces)) rule.surfaces = r.surfaces
      return rule
    }).filter(r => r.type)
    console.log(`[qualification] loaded ${_qualRules.length} rules from ${qualPath}${skipped.length ? ` (skipped: ${skipped.join('; ')})` : ''}`)
  } catch (e) {
    console.error(`[qualification] failed to load: ${e.message}`)
  }
}

function qualGlobToRegex(glob) {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '<<<GLOBSTAR>>>')
    .replace(/\*/g, '[^/]*')
    .replace(/<<<GLOBSTAR>>>/g, '.*')
    .replace(/\?/g, '[^/]')
  const withAlts = escaped.replace(/\\\{([^}]+)\\\}/g, (_, inner) =>
    '(' + inner.split(',').join('|') + ')')
  return new RegExp('^' + withAlts + '$')
}

async function qualTrackRead(agentId, key) {
  if (!key) return
  if (!_qualAgentReads.has(agentId)) _qualAgentReads.set(agentId, new Set())
  _qualAgentReads.get(agentId).add(key)
  if (key.startsWith('skill:')) {
    // Reading the skill clears it from the owed set — the block lifts.
    const owed = _qualAgentOwed.get(agentId)
    if (owed) owed.delete(key.slice('skill:'.length))
    if (fleetStore) {
      try { await fleetStore.addSkillRead(agentId, key) } catch (e) {
        // Memory state already lifted this gate; persistence failure should be
        // visible without re-blocking the action that read the skill.
        console.warn(`[education] failed to persist skill read for ${agentId}: ${e?.message || e}`)
      }
    }
  }
}

async function qualTrackPartialSkillReads(agentId, command, ranges) {
  const completed = recordPartialSkillReads(_qualAgentPartialSkillReads, agentId, command, null, { ranges })
  for (const rec of completed) {
    await qualTrackRead(rec.agentId, rec.filePath)
    await qualTrackRead(rec.agentId, rec.skillKey)
  }
}

async function qualLoadReadsFromDb() {
  if (!fleetStore) return
  try {
    const readsByAgent = (await fleetStore.getAllSkillReadsByAgent()) || new Map()
    for (const [agentId, reads] of readsByAgent) {
      if (reads.size > 0) _qualAgentReads.set(agentId, reads)
    }
  } catch {}
}

async function getLatexProjectDirs() {
  try {
    const projects = await listProjects()
    return projects
      .filter(p => owningFormat(p) === 'svg' && p.sourceDir)
      .map(p => p.sourceDir.endsWith('/') ? p.sourceDir : p.sourceDir + '/')
  } catch {
    return []
  }
}

async function isInLatexProject(filePath) {
  const dirs = await getLatexProjectDirs()
  return dirs.some(d => filePath.startsWith(d))
}

// "Math-heavy" chat detection for the content-conditioned `chat` gate. We want
// to catch a message that leans on rendered math — a display equation, or
// several inline bits — while NOT firing on prose that mentions a lone `$x$` or
// a dollar amount. Conservative on purpose: the gate blocks AGENTS (not Skip),
// and the recourse is trivial (read the skill once, dismiss, or drop the math),
// so a missed catch is cheaper than a false block.
function isMathHeavy(text) {
  if (!text || typeof text !== 'string') return false
  const hasDisplay =
    /\$\$[\s\S]+?\$\$/.test(text) ||            // $$ … $$
    /\\\[[\s\S]+?\\\]/.test(text) ||            // \[ … \]
    /\\begin\{(?:equation|align|gather|multline|eqnarray)\*?\}/.test(text)
  if (hasDisplay) return true
  // Count inline $…$ after removing any $$ display blocks so they aren't
  // double-counted. Require ≥2 so a single inline term doesn't trip it.
  const noDisplay = text.replace(/\$\$[\s\S]+?\$\$/g, '')
  const inline = noDisplay.match(/\$[^$\n]+?\$/g) || []
  return inline.length >= 2
}

// Evaluate a tool-rule `condition`. Returns true when the rule applies.
function qualToolConditionMet(condition, input) {
  if (condition === 'math-heavy') return isMathHeavy(input?.content)
  // Unknown condition → don't apply the rule (fail safe: never gate on a
  // condition the server doesn't understand).
  return false
}

// A rule with a non-empty `surfaces` list is enforced only for an agent whose
// surface is known and listed; a rule without one applies to every agent.
function qualRuleAppliesToSurface(rule, surface) {
  if (!Array.isArray(rule.surfaces) || rule.surfaces.length === 0) return true
  return !!surface && rule.surfaces.includes(surface)
}

async function checkQualifications(agentId, tool, arg, input, readRanges, surface = null) {
  if (_qualRules.length === 0 || !fleetStore) return

  const reads = _qualAgentReads.get(agentId) || new Set()
  const dismissed = _qualAgentDismissed.get(agentId) || new Map()

  const matchingRules = []

  // Normalize the tool name to its base so every form is recognized: Read,
  // read_file, mcp__tlda__read_file, tlda/read_file, summon/load, load.
  const toolReadNorm = String(tool || '').replace(/^mcp__/, '').replace(/__/g, '/')
  const toolBase = toolReadNorm.split('/').pop()
  const isFileRead = tool === 'Read' || toolBase === 'read_file'
  const summonSource = input?.source || input?.skill || input?.name || ''
  const isSummonLoad = (toolReadNorm.includes('summon') || toolBase === 'load') && toolBase !== 'read_file' && summonSource
  const ranges = Array.isArray(readRanges) ? readRanges.filter(r =>
    r && typeof r.filePath === 'string' && /^skill:[\w][\w.:-]*$/.test(r.skillKey)
      && [r.start, r.end, r.totalLines].every(Number.isInteger)
      && r.start > 0 && r.totalLines >= 0 && r.end >= 0 && r.end <= r.totalLines) : skillReadRanges(tool, input || {})
  if (ranges.length) await qualTrackPartialSkillReads(agentId, input?.command || tool, ranges)
  if ((isFileRead || tool === 'Skill') && input) {
    if (isFileRead) {
      const fp = input.file_path || input.path || arg || ''
      if (fp) {
        await qualTrackRead(agentId, fp)
        // A read whose path is …/skills/<name>/SKILL.md credits skill:<name> —
        // this is what lets native (Claude/codex) and MCP-read_file (goose)
        // reads register with the education gate in place of skill().
        const skillMatch = fp.match(/[/\\]skills[/\\]([^/\\]+)[/\\]SKILL\.md$/)
        if (skillMatch) await qualTrackRead(agentId, 'skill:' + skillMatch[1])
      }
    }
    if (tool === 'Skill') {
      const skill = input.skill || ''
      if (skill) await qualTrackRead(agentId, 'skill:' + skill)
    }
    return
  }
  if (isSummonLoad) {
    await qualTrackRead(agentId, 'skill:' + String(summonSource))
    return
  }

  if (tool === 'Edit' || tool === 'Write') {
    const fp = input?.file_path || input?.path || arg || ''
    if (!fp) return
    const basename = fp.split('/').pop()
    const inLatex = await isInLatexProject(fp)
    for (const rule of _qualRules) {
      if (rule.type !== 'edit') continue
      if (!qualRuleAppliesToSurface(rule, surface)) continue
      if (rule.condition === 'latex-project' && !inLatex) continue
      if (rule.re.test(basename) || rule.re.test(fp)) {
        matchingRules.push({ rule, trigger: fp, triggerShort: basename })
      }
    }
  }

  // Normalize MCP tool names to the rule format. The hook sends raw CC names
  // (`mcp__tlda__report`); the daemon activity stream sends the already-
  // normalized `tlda/report`. Tool rules are written in the `namespace/tool`
  // form, so collapse the raw form to match either source.
  const toolNorm = tool && tool.startsWith('mcp__') ? tool.slice(5).replace(/__/g, '/') : tool
  for (const rule of _qualRules) {
    if (rule.type !== 'tool') continue
    if (!qualRuleAppliesToSurface(rule, surface)) continue
    // Content-conditioned tool rules (e.g. gate `chat` only when the message is
    // math-heavy). A condition that isn't met means the rule doesn't apply.
    if (rule.condition && !qualToolConditionMet(rule.condition, input)) continue
    if (rule.re.test(toolNorm)) {
      matchingRules.push({ rule, trigger: toolNorm, triggerShort: toolNorm })
    }
  }

  // Owed = required-by-a-matching-rule, not yet read, not dismissed. Computed
  // fresh every call (no warn-once suppression) so the block is STICKY: it
  // re-fires on every retry of the same action until the agent reads the skill
  // or explicitly dismisses it via dismiss_skill.
  const owedNow = []
  let owedDetail = _qualAgentOwed.get(agentId)
  for (const { rule, trigger, triggerShort } of matchingRules) {
    const scope = (rule.type === 'tool' || rule.pattern === '*') ? 'session' : 'file'
    for (const skillName of rule.requires) {
      if (reads.has('skill:' + skillName)) continue
      if (dismissed.has(qualDismissKey(skillName, scope, trigger))) continue
      if (!owedDetail) { owedDetail = new Map(); _qualAgentOwed.set(agentId, owedDetail) }
      if (!owedDetail.has(skillName)) {
        console.log(`[qualification] ${agentId} owes ${skillName} (triggered by ${triggerShort})`)
      }
      owedDetail.set(skillName, { scope, trigger, triggerShort })
      owedNow.push(skillName)
    }
  }
  if (owedNow.length > 0) {
    const skills = [...new Set(owedNow)]
    const partial = partialSkillReadSummaries(_qualAgentPartialSkillReads, agentId)
      .filter(p => skills.includes(p.skill) && !reads.has(p.skillKey))
    pendingEducation.set(agentId, { skill: skills[0], skills, partial, ts: Date.now() })
  }
}

loadQualifications()
// Not awaited: this warms the _qualAgentReads cache, which starts empty and
// whose readers already tolerate a miss. Top-level await here would delay
// evaluation of the entire server module for a cache warm. Reported rather
// than dropped so a store that cannot answer is visible.
qualLoadReadsFromDb().catch(e => console.error(`[qualification] initial skill-read load failed: ${e?.message || e}`))
for (const qualFile of QUALIFICATIONS_OVERRIDE_FILE ? [QUALIFICATIONS_OVERRIDE_FILE] : [QUALIFICATIONS_MANIFEST_FILE, HOME_QUALIFICATIONS_FILE]) {
  fs.watchFile(qualFile, { interval: 5000 }, () => {
    console.log(`[qualification] ${qualFile} changed; reloading rules`)
    loadQualifications()
  })
}

// ---------- Fleet daemon WS message handler ----------
//
// Messages from fleet-daemon.mjs over `/ws/fleet-daemon`. The daemon owns
// JSONL watching, terminal chat extraction, and document source watching
// on its local machine; the server is the hub that stores events and
// broadcasts to browsers.
//
// Phase 1 message types (daemon → server):
//   - daemon-hello       initial identification
//   - activity-event     tool_use / text block extracted from JSONL
//   - terminal-chat      user-typed line in an agent's terminal
//
// Phase 1 message types (server → daemon):
//   - daemon-welcome     agents + projects to watch
//   - daemon-evict       another daemon claimed your machine_id
//   - agents-updated     agent list changed
//
// Phase 2 will add `rpc` (server → daemon) and `rpc-reply` (daemon →
// server) for tmux operations.



// Daemon message types seen with no handler, so the warning fires once each
// rather than per message.
const _unknownDaemonMessageTypes = new Set()

// Frames from a daemon over the broker (server/lib/daemon-broker-link.mjs).
// Binding updates keep their own queue, and source proposals per-project queues:
// an admission can take two minutes and must not hold up the rest of the
// daemon's frames. Everything else goes straight to the handler.
const daemonBindingChains = new Map()
const daemonProposalDispatchers = new Map()
function dispatchDaemonMessage(connection, msg) {
  const daemonKey = connection._daemonKey
  if (msg.type === 'source-bindings-set') {
    const chain = (daemonBindingChains.get(daemonKey) || Promise.resolve())
      .then(() => handleDaemonWsMessage(connection, msg))
      .catch(e => console.error(`[daemon-link] source-bindings-set from ${daemonKey}: ${e?.message || e}`))
    daemonBindingChains.set(daemonKey, chain)
    return chain
  }
  if (msg.type === 'source-proposal-admit') {
    let enqueue = daemonProposalDispatchers.get(daemonKey)
    if (!enqueue) {
      enqueue = createSourceProposalAdmissionConnectionDispatcher({
        ws: connection,
        handleEnvelope: (handlerWs, handlerMsg, handler) => handler(handlerWs, handlerMsg),
        handler: sourceProposalAdmissionHandler,
        onHandlerError: e => console.error(`[daemon-link] source-proposal-admit from ${daemonKey}: ${e?.message || e}`),
        onDispatchError: e => console.error(`[daemon-link] source-proposal dispatch for ${daemonKey}: ${e?.message || e}`),
      })
      daemonProposalDispatchers.set(daemonKey, enqueue)
    }
    enqueue(msg, { receivedAt: performance.now() })
    return
  }
  return handleDaemonWsMessage(connection, msg)
}

// A daemon stopped being heard from (missed heartbeats) or said goodbye.
function handleDaemonGone(connection, reason) {
  const daemonKey = connection._daemonKey
  if (daemonConnections.get(daemonKey) !== connection) return
  traceGate1('registry-removed', {
    daemon_key: daemonKey,
    boot_id: connection._bootId,
    connection_attempt_id: connection._connectionAttemptId,
    ws_session_id: connection._wsSessionId,
    via: reason,
  })
  daemonConnections.delete(daemonKey)
  daemonActivityDeliverySnapshots.delete(daemonKey)
  // Gone is transient. Preserve the daemon's last explicit process
  // observations; silence is not a hibernation report.
  refreshRuntimeRoutesForDaemon(daemonKey)
    .catch(e => console.error(`[runtime-routes] refresh failed for ${daemonKey}: ${e?.message || e}`))
  failPendingRpcsForDaemon(connection._machineId, connection._envName, `daemon gone (${reason})`)
  daemonTransport.record(daemonKey, {
    state: ACTIVITY_HEALTH_UNAVAILABLE,
    boundary: ACTIVITY_HEALTH_BOUNDARIES.TRANSPORT_DISCONNECTED,
    reason: `daemon gone (${reason})`,
    ts: new Date().toISOString(),
  })
  noteDaemonCapabilitiesChanged({ routes: true })
  broadcastState()
  console.log(`[fleet-daemon] gone: daemon=${daemonKey} (${reason})`)
}

async function handleDaemonWsMessage(ws, msg, context = {}) {
  const { type } = msg

  if (type === 'activity-delivery-metrics') {
    const daemonKey = ws._daemonKey || (
      msg.machine_id && msg.env_name ? daemonAddress(msg.machine_id, msg.env_name) : null
    )
    if (!daemonKey) return
    daemonActivityDeliverySnapshots.set(daemonKey, {
      ts: new Date().toISOString(),
      reason: msg.reason || null,
      machine_id: msg.machine_id || ws._machineId || null,
      env_name: msg.env_name || ws._envName || null,
      boot_id: msg.boot_id || ws._bootId || null,
      metrics: msg.metrics || null,
    })
    return
  }

  if (type === 'daemon-hello') {
    const helloDelayMs = process.env.TLDA_DEV_SERVER === '1'
      ? Number(process.env.TLDA_TEST_DAEMON_HELLO_DELAY_MS || 0)
      : 0
    if (helloDelayMs > 0) await new Promise(resolve => setTimeout(resolve, helloDelayMs))
    const { machine_id, env_name, user, hostname, version, boot_id, install_path, runtime_sha, connection_attempt_id, capabilities, source_bindings } = msg
    if (!machine_id || !env_name) return
    const daemonKey = daemonAddress(machine_id, env_name)
    // §4b backstop: a daemon address is owned by ONE daemon install. If another
    // daemon already holds it live, only the SAME install restarting may take
    // over (newer boot wins); a DIFFERENT install (e.g. a worktree/dev-rig
    // daemon) is refused — it can never evict the real live daemon. This is the
    // hard stop for the "two daemons fighting over `air`" leak, independent of
    // how the rogue daemon was misconfigured.
    const existing = daemonConnections.get(daemonKey)
    if (existing && existing !== ws) {
      const decision = daemonHelloDecision({
        existing: { open: existing.readyState === 1, bootId: existing._bootId || 0, installPath: existing._installPath },
        incoming: { bootId: boot_id || 0, installPath: install_path },
      })
      if (decision === 'refuse') {
        const sameInstall = existing._installPath && install_path && existing._installPath === install_path
        const reason = sameInstall
          ? 'a newer daemon already holds this daemon address'
          : `daemon address ${daemonKey} is already held live by a different daemon install (${existing._installPath || 'unknown'}); refusing this one (${install_path || 'unknown'})`
        console.warn(`[fleet-daemon] REFUSED daemon-hello: ${reason}`)
        traceGate1('hello-refused', { daemon_key: daemonKey, boot_id, connection_attempt_id, ws_session_id: ws._wsSessionId })
        try {
          ws.send(JSON.stringify({ type: 'daemon-evict', reason, held_by_boot_id: existing._bootId || 0 }))
        } catch {}
        try { ws.close() } catch {}
        return
      }
      // A same-boot reconnect replaces only the socket. Sending it a process
      // eviction makes the old socket tell this same daemon to exit.
      if (boot_id !== existing._bootId) {
        try {
          existing.send(JSON.stringify({
            type: 'daemon-evict',
            reason: 'same install restarted with a newer boot_id',
            replaced_by_boot_id: boot_id || 0,
          }))
        } catch (e) {
          console.warn(`[fleet-daemon] replacement notice failed for ${daemonKey}: ${e.message}; terminating obsolete socket`)
          existing.terminate()
        }
      }
      try { existing.close() } catch {}
      daemonConnections.delete(daemonKey)
    }
    // On the broker every daemon on an address shares one connection, so every
    // later hello on it is the same contest as a second socket above, decided
    // the same way: the registered daemon holds the address while it is still
    // heard. Including a hello naming the registered boot: from the same
    // install it is that daemon reconnecting, from another it is refused, and
    // either way it decides before anything about the address is overwritten.
    if (existing === ws && ws._bootId != null) {
      const decision = daemonHelloDecision({
        existing: { open: typeof ws.heardBoot === 'function' ? ws.heardBoot(ws._bootId) : ws.readyState === 1, bootId: ws._bootId || 0, installPath: ws._installPath },
        incoming: { bootId: boot_id || 0, installPath: install_path },
      })
      if (decision === 'refuse') {
        const sameInstall = ws._installPath && install_path && ws._installPath === install_path
        const reason = sameInstall
          ? `a newer daemon (boot ${ws._bootId}) already holds ${daemonKey}`
          : `daemon address ${daemonKey} is already held live by a different daemon install (${ws._installPath || 'unknown'}); refusing this one (${install_path || 'unknown'})`
        console.warn(`[fleet-daemon] REFUSED daemon-hello: ${reason}`)
        traceGate1('hello-refused', { daemon_key: daemonKey, boot_id, connection_attempt_id, ws_session_id: ws._wsSessionId })
        // Every daemon on the address reads this; it names the install as well
        // as the boot, so a refused hello that copied the owner's boot does
        // not send the owner away.
        ws.send(JSON.stringify({ type: 'daemon-evict', reason, held_by_boot_id: ws._bootId || 0, refused_boot_id: boot_id || 0, refused_install_path: install_path || null }))
        return
      }
    }
    // One connection per daemon address, so a restart arrives on the same one.
    // A newer boot tells any older process still on the address to exit; the
    // notice names the new boot, which ignores it.
    if (existing === ws && ws._bootId && boot_id && Number(boot_id) > Number(ws._bootId)) {
      ws.send(JSON.stringify({ type: 'daemon-evict', reason: 'same install restarted with a newer boot_id', replaced_by_boot_id: boot_id }))
    }
    traceGate1('hello-accepted', { daemon_key: daemonKey, boot_id, connection_attempt_id, ws_session_id: ws._wsSessionId })
    ws._machineId = machine_id
    ws._envName = env_name
    ws._daemonKey = daemonKey
    ws._bootId = boot_id
    ws._installPath = install_path
    // The release the daemon runs. Its install path names the declared runtime
    // root, which a later deploy re-points; an older daemon sends none.
    ws._runtimeSha = typeof runtime_sha === 'string' && /^[0-9a-f]{40}$/.test(runtime_sha) ? runtime_sha : null
    ws._user = user
    ws._hostname = hostname
    ws._version = version
    ws._connectionAttemptId = connection_attempt_id || null
    ws._capabilities = {
      terminalInputAllowed: capabilities?.terminalInputAllowed === true,
    }
    daemonConnections.set(daemonKey, ws)
    recordDaemonSourceBindings(daemonKey, source_bindings)
    traceGate1('registry-set', {
      daemon_key: daemonKey,
      boot_id,
      connection_attempt_id,
      ws_session_id: ws._wsSessionId,
      readback_ok: daemonConnections.get(daemonKey) === ws,
    })
    // Complete the transport handshake before any roster-wide bookkeeping.
    // Worker-backed fleet queries can take seconds under load and none of them
    // is authority for whether this daemon connection is usable.
    try {
      ws.send(JSON.stringify({
        type: 'daemon-welcome',
        server_boot_id: SERVER_BOOT_ID,
        connection_attempt_id: ws._connectionAttemptId || null,
        server_ws_session_id: ws._wsSessionId || null,
      }))
      traceGate1('welcome-sent', { daemon_key: daemonKey, boot_id, connection_attempt_id: ws._connectionAttemptId, ws_session_id: ws._wsSessionId, ok: true })
    } catch (e) {
      console.error(`[fleet-daemon] welcome send failed: ${e.message}`)
      traceGate1('welcome-sent', { daemon_key: daemonKey, boot_id, connection_attempt_id: ws._connectionAttemptId, ws_session_id: ws._wsSessionId, ok: false, error: e.message })
      return
    }
    const helloPhaseContext = { daemon_key: daemonKey, boot_id, connection_attempt_id: ws._connectionAttemptId, ws_session_id: ws._wsSessionId }
    const projectHeadsStartedAt = performance.now()
    const projectHeadTrace = { ...helloPhaseContext, phase: 'project-heads', operationTimings: [] }
    const projectListTimer = startHelloOperationTiming(projectHeadTrace, 'listProjects', {
      phase: 'project-heads',
      step: 'list-projects',
    })
    let projectRows
    try {
      projectRows = await listProjects()
    } finally {
      projectListTimer?.({ project_count: projectRows?.length ?? null })
    }
    await sendDaemonHelloProjectHeads({
      ws, daemonKey, daemonConnections, projectRows,
      sourceBindings: source_bindings,
      projectsDir: getProjectsDir(),
      startTiming: (project, projectIndex) => startHelloOperationTiming(projectHeadTrace, 'git.head', {
        phase: 'project-heads',
        project,
        project_index: projectIndex,
        project_count: projectRows.length,
      }),
    })
    if (ws.readyState !== 1 || daemonConnections.get(daemonKey) !== ws) return
    traceGate1('hello-project-heads-complete', {
      ...helloPhaseContext,
      elapsed_ms: performance.now() - projectHeadsStartedAt,
      project_count: projectRows.length,
      operation_count: projectHeadTrace.operationTimings.length,
      operation_timings: projectHeadTrace.operationTimings,
    })
    const runtimeRoutesStartedAt = performance.now()
    await refreshRuntimeRoutesForDaemon(daemonKey)
    traceGate1('hello-runtime-routes-complete', { ...helloPhaseContext, elapsed_ms: performance.now() - runtimeRoutesStartedAt })
    notifyDaemonReady(daemonKey) // wake any control-op RPCs waiting to retry across this reconnect
    daemonWelcomeSeenAt.set(daemonKey, Date.now())
    if (daemonConnections.get(daemonKey) !== ws) {
      console.error(`[fleet-daemon] routability invariant failed after welcome setup: daemon=${daemonKey}`)
    }
    const transportHealthStartedAt = performance.now()
    daemonTransport.record(daemonKey, {
      state: ACTIVITY_HEALTH_OK,
      boundary: ACTIVITY_HEALTH_BOUNDARIES.TRANSPORT_CONNECTED,
      reason: 'daemon connected',
      ts: new Date().toISOString(),
    })
    noteDaemonCapabilitiesChanged({ routes: true })
    // Rows sent during the outage showed it instead of the agent's own health;
    // forget their keys so the broadcast sends them again, now projected up.
    const resend = _outageRows.takeForHello(daemonKey)
    for (const id of resend) _lastAgentJson.delete(id)
    if (resend.length) broadcastState(resend)
    broadcastState()
    traceGate1('hello-transport-health-complete', {
      ...helloPhaseContext,
      elapsed_ms: performance.now() - transportHealthStartedAt,
    })
    console.log(`[fleet-daemon] connected: daemon=${daemonKey} user=${user}@${hostname} v=${version} boot_id=${boot_id}`)

    // Resume any active terminal watches for agents on this machine.
    // The browser-side watcher set is server-held; the daemon comes back
    // empty after a restart so we re-fire start-terminal-watch.
    const watchResumeStartedAt = performance.now()
    if (fleetStore) {
      const watchedAgentIds = [...terminalWatchers.keys()]
      for (const { agent: a, seat } of await agentsForTerminalWatchResume({
        watchedAgentIds,
        getAgentsByIds: ids => fleetStore.getAgentsByIds(ids),
        getAgentDaemonRoute: id => fleetStore.getAgentDaemonRoute(id),
        daemonKey,
      })) {
        sendDaemonEphemeral(daemonKey, 'start-terminal-watch', {
          agent_id: a.id,
          poll_ms: 500,
        }).catch(e => console.warn(`[server] terminal-watch resume failed for ${a.id}: ${e.message}`))
      }
      const modeRows = await fleetStore.interactionModesForDaemon(daemonKey)
      if (Array.isArray(modeRows) && modeRows.length > 0) {
        sendDaemonEphemeral(daemonKey, 'sync-agent-interaction-modes', {
          rows: modeRows,
        }, { timeoutMs: 10_000 }).catch(e => console.warn(`[server] interaction-mode sync failed for ${daemonKey}: ${e.message}`))
      }
      scheduleCourseLockSync(daemonKey, 0)
    }

    traceGate1('hello-watch-resume-complete', { ...helloPhaseContext, elapsed_ms: performance.now() - watchResumeStartedAt })

    return
  }

  // From here on, the daemon must be identified.
  if (!ws._machineId) return

  if (type === 'source-bindings-set') {
    recordDaemonSourceBindings(ws._daemonKey, msg.source_bindings)
    scheduleCourseLockSync()
    if (msg.id) ws.send(JSON.stringify({ id: msg.id, result: { ok: true } }))
    return
  }

  if (type === 'source-proposal-admit') {
    await sourceProposalAdmissionHandler(ws, msg, context)
    return
  }

  if (type === 'subagent-observed' || type === 'native-subagent-provenance' || type === 'native-subagent-notification-ack') {
    await handleFleetWsMessage(ws, msg)
    return
  }

  if (type === 'agent-activity') {
    const { agent_id, jsonl_offset, ts } = msg
    if (!agent_id || typeof jsonl_offset !== 'number') return
    spawnLibrarian.observeActivity({ type, agent_id, jsonl_offset, ts })
    transcribeDaemonActivity(agent_id, Date.parse(ts) || Date.now())
    markDaemonPipeTouch()
    if (fleetStore?.updateHeartbeat) {
      await fleetStore.updateHeartbeat(agent_id)
      broadcastState()
    }
    return
  }

  // ---- heartbeat ----
  // Observed production from the daemon's JSONL watch: heads-down work with
  // no chats still counts for the stale-heartbeat check. Ownership-verified
  // like never-joined — the claiming daemon must own the agent or the beat
  // is dropped, so one daemon can never hold another daemon's agents alive.
  // Closed over the connection key: a beat that does not name its daemon is
  // attributed to the connection it arrived on. Deliberately not
  // agent-activity: a beat stamps liveness and wakes no detector.
  if (type === 'heartbeat') {
    if (!fleetStore) return
    try {
      const outcome = await admitDaemonHeartbeat({
        store: fleetStore,
        // Admitted beats feed the map, so they move the pipe canary; refused
        // ones never reach here and honestly leave it still.
        recordBeat: (id, atMs) => { transcribeDaemonActivity(id, atMs); markDaemonPipeTouch() },
        log: console,
      }, { ...msg, daemon_key: msg.daemon_key || ws._daemonKey || null })
      if (outcome?.changed && outcome?.agentId) broadcastState([outcome.agentId])
    } catch (e) {
      await reportDaemonEventFailure(msg, 'heartbeat-write', e)
      throw e
    }
    return
  }

  if (type === 'activity-health') {
    const { agent_id } = msg
    if (!agent_id) return
    await updateAgentActivityHealth(agent_id, {
      state: msg.state,
      boundary: msg.boundary,
      reason: msg.reason,
      ts: msg.ts,
      lastKnownGoodAt: msg.last_known_good_at || null,
      lastActivityAt: msg.last_activity_at || null,
    })
    return
  }

  if (type === 'agent-status') {
    if (!fleetStore) return
    const agentId = msg.agent_id || msg.agentId
    const activity = msg.activity || msg.state
    if (!agentId || !['thinking', 'compacting', 'idle', 'unknown'].includes(activity)) return
    const activityAtMs = Date.parse(msg.ts) || Date.now()
    const idleSinceMs = activity === 'idle' ? Date.parse(msg.idle_since) : NaN
    const previous = runtimeStatusStore.evidenceFor(agentId)
    const admitted = runtimeStatusStore.updateActivity(agentId, activity, {
      tool: msg.tool || null,
      atMs: activityAtMs,
      ...(Number.isFinite(idleSinceMs) && idleSinceMs <= activityAtMs ? { idleSinceMs } : {}),
    })
    // updateActivity returns the previous evidence when it rejects a delayed report.
    if (admitted !== previous) {
      broadcastEvent('agent-status', { agent: agentId, activity, tool: msg.tool || null, ts: msg.ts || new Date(activityAtMs).toISOString() })
    }
    if (activity === 'thinking' || activity === 'compacting') {
      transcribeDaemonActivity(agentId, activityAtMs)
      markDaemonPipeTouch()
    }
    return
  }

  if (type === 'activity-event') {
    if (!fleetStore) return
    const serverReceivedAtMs = Date.now()
    const { agent_id, tool, arg, input } = msg
    if (!agent_id) return
    const historical = msg.historical === true
    const sourceEditActivity = historical ? false : recordSourceEditActivity(msg)
    serverActivityDeliveryCounters.record(ACTIVITY_DELIVERY_STAGES.SERVER_ACCEPTED, msg, 1, {
      type: 'activity-event',
      agent: agent_id,
      tool,
    })
    const activityAtMs = Date.parse(msg.ts) || serverReceivedAtMs
    const currentActivity = runtimeStatusStore.evidenceFor(agent_id)?.activity
    if (!historical && tool && !String(tool).startsWith('_') && (currentActivity === 'thinking' || currentActivity === 'compacting')) {
      runtimeStatusStore.updateActivity(agent_id, currentActivity, {
        tool,
        atMs: runtimeStatusStore.evidenceFor(agent_id)?.activity_at_ms || activityAtMs,
      })
      broadcastEvent('agent-status', { agent: agent_id, activity: currentActivity, tool, ts: msg.ts || new Date(activityAtMs).toISOString() })
    }
    if (!historical) {
      transcribeDaemonActivity(agent_id, activityAtMs)
      markDaemonPipeTouch()
    }
    if (sourceEditActivity && (msg.status === 'completed' || msg.status === 'error')) return
    if (!shouldStoreDaemonActivity(msg)) return
    if (msg.operation_id && await fleetStore.activityOperationDuplicateExists(msg.operation_id)) return
    try {
      const serverBroadcastQueuedAtMs = Date.now()
      let preambleRef = null
      if (['Edit', 'Write', 'MultiEdit'].includes(tool)) {
        preambleRef = configuredAgentPreambleRef(await fleetStore.getAgent(agent_id))
      }
      let resolvedMessage = msg
      let attachmentError = null
      try {
        resolvedMessage = await resolveActivityFileLinks(msg, params => sendDaemonDurable(ws._daemonKey, 'rechat', params, {
          attemptTimeoutMs: 60_000, totalDeadlineMs: 180_000,
        }))
      } catch (error) {
        attachmentError = error
      }
      const activity = buildDaemonActivityRecord(
        preambleRef ? { ...resolvedMessage, preambleRef } : resolvedMessage,
        { serverReceivedAtMs, serverBroadcastQueuedAtMs },
      )
      await measureHotOp('daemon-ws activity event insert', `agent=${agent_id} tool=${tool || ''}`, () => fleetStore.share(activity))
      if (attachmentError) await reportDaemonEventFailure(msg, 'activity-file-upload', attachmentError)
    } catch (e) {
      await reportDaemonEventFailure(msg, 'activity-write', e)
      throw e
    }
    if (!historical) await checkQualifications(agent_id, tool, arg, input, msg.skill_reads)
    return
  }

  if (type === 'native-task-event') {
    const { changed } = await applyNativeTaskEvents(fleetStore, msg)
    if (changed) broadcastState()
    return
  }

  if (type === 'native-subagent-event') {
    const { taskChanged } = await fleetStore.recordNativeSubagentEvent(msg, ws._daemonKey)
    if (taskChanged) broadcastState()
    return
  }

  if (type === 'jsonl-index') {
    if (!fleetStore) return
    const entries = msg.entries || []
    // Ack immediately (accept-on-queue), then index in the background — see the
    // fleet-ws jsonl-index handler for the rationale: decouple search FTS work
    // from the daemon's request health to stop the WS flap. Search is best-effort,
    // this reply advances no offset/liveness cursor, and background failures are
    // loudly counted (recordJsonlIndexBgFailure) so a search gap stays detectable.
    if (msg.id) ws.send(JSON.stringify({ id: msg.id, result: { ok: true } }))
    measureHotOp('daemon-ws jsonl-index', `entries=${entries.length}`, () => fleetStore.insertSessionEntries(entries))
      .catch(e => recordJsonlIndexBgFailure('daemon-ws', entries, e))
    return
  }

  if (type === 'terminal-chat') {
    const { agent_id, from, text: rawText, ts } = msg
    if (!agent_id || !rawText || !ts) return
    const text = rawText.length > 2000 ? rawText.slice(0, 2000) : rawText
    try {
      const duplicate = await fleetStore.terminalChatDuplicateExists(ts, from || SERVER_OWNER_ID, agent_id, text.slice(0, 500))
      if (duplicate) return // duplicate, swallow silently
      await fleetStore.share({
        type: 'chat',
        from: from || SERVER_OWNER_ID,
        to: agent_id,
        text,
        metadata: { via: 'terminal' },
        unread: false,
        timestamp: ts,
      })
    } catch (e) {
      await reportDaemonEventFailure(msg, 'terminal-chat-write', e)
      throw e
    }
    return
  }

  if (type === 'terminal-size') {
    if (msg.agent_id && msg.cols && msg.rows) fanOutTerminalSize(msg.agent_id, msg.cols, msg.rows)
    return
  }

  if (type === 'terminal-data') {
    if (msg.agent_id && msg.data) fanOutTerminalData(msg.agent_id, msg.data)
    return
  }

  if (type === 'terminal-dead') {
    if (msg.agent_id) {
      fanOutTerminalDead(msg.agent_id)
      markAgentNotAlive(msg.agent_id, { source: 'terminal-dead', reason: 'terminal watch ended dead' })
      broadcastState()
    }
    return
  }

  // Every agent launch announces where it landed: agent-launch/agent-launch.mjs
  // calls bindAgentRoute and emits { agent_id, daemon_key } over this socket,
  // durable-FIFO. The consumer for it was deleted on 2026-07-28 in "Remove server
  // agent route surface", so since then the server has recorded a route in
  // exactly one place — at mint — and dropped every re-announcement on the floor,
  // logging `no handler for daemon message type "agent-route" ... dropping`.
  //
  // That is what made a lost route unrecoverable: reanimate used to report that
  // a route was written only at mint and was never re-established.
  // Re-establishment is what this message IS, and the daemon never stopped
  // sending it.
  //
  // Recording it here does not restore server-owned route authority, which is
  // what that commit set out to remove. The daemon still decides where the agent
  // is; the server is told, and writes down what it is told.
  if (type === 'agent-route') {
    if (!fleetStore) return
    const routeAgentId = msg.agent_id
    const routeDaemonKey = ws._daemonKey || msg.daemon_key
    if (!routeAgentId || !routeDaemonKey) return
    try {
      await fleetStore.setAgentDaemonRoute(routeAgentId, routeDaemonKey)
      scheduleCourseLockSync(routeDaemonKey)
      if (msg.launch_metadata) {
        const currentRow = await fleetStore.getAgent?.(routeAgentId)
        const launchPatch = currentRow ? launchMetadataDiffPatch(currentRow.metadata, msg.launch_metadata) : null
        if (launchPatch) await fleetStore.updateAgentMeta(routeAgentId, launchPatch)
      }
      noteDaemonCapabilitiesChanged({ routes: true })
      broadcastState([routeAgentId])
    } catch (e) {
      await reportDaemonEventFailure(msg, 'agent-route-write', e)
      throw e
    }
    return
  }

  // ---- process-liveness ----
  // The daemon decides; the server writes down. `alive` means the daemon
  // confirmed a process for this binding; `false` means it confirmed none.
  // The daemon never sends what it could not tell, and only sends verdicts
  // that change what the roster shows, so every message here is applied.
  // Named apart from the internal `agent-liveness` objects: those carry a
  // `state`, this wire verdict carries a boolean, and the two must never be
  // mistaken for each other.
  if (type === 'process-liveness') {
    if (!fleetStore) return
    const { agent_id, alive } = msg
    if (!agent_id || typeof alive !== 'boolean') return
    try {
      if (alive) {
        if (msg.launch_metadata) {
          const currentRow = await fleetStore.getAgent?.(agent_id)
          const launchPatch = currentRow ? launchMetadataDiffPatch(currentRow.metadata, msg.launch_metadata) : null
          if (launchPatch) await fleetStore.updateAgentMeta(agent_id, launchPatch)
        }
        markAgentAlive(agent_id, Date.now(), { source: msg.source || 'daemon-liveness' })
      }
      else await markAgentNotAlive(agent_id, { source: msg.source || 'daemon-liveness', reason: 'daemon reports no process' })
      broadcastState([agent_id])
    } catch (e) {
      await reportDaemonEventFailure(msg, 'process-liveness-write', e)
      throw e
    }
    return
  }

  // ---- channel-unreachable ----
  // The daemon's sustained-gap signal: consecutive no-channel/channel-closed
  // symptoms for an agent whose process is alive. Same contract as
  // process-liveness — the daemon counted, the server writes down what it is
  // told — except there is no roster verdict to flip (the agent IS awake;
  // that is the point), so this is broadcast as observed and traced. The
  // server keeps no memory of its own: repeats and reminders are the
  // daemon's counting, relayed verbatim.
  if (type === 'channel-unreachable') {
    if (!fleetStore) return
    const { agent_id } = msg
    if (!agent_id || typeof agent_id !== 'string') return
    try {
      const unreachableTraceId = msg.trace_id || createTraceId('unreach')
      const detail = {
        agent: agent_id,
        symptom: msg.symptom || null,
        consecutive: msg.consecutive ?? null,
        since: msg.since || null,
        daemon: ws._daemonKey || msg.daemon_key || null,
      }
      controlPlaneTraces.append({
        trace_id: unreachableTraceId,
        component: 'server',
        operation: 'channel.unreachable',
        status: 'reported',
        detail,
      })
      broadcastEvent('channel-unreachable', { ...detail, observed_at: msg.observed_at || null, trace_id: unreachableTraceId })
    } catch (e) {
      await reportDaemonEventFailure(msg, 'channel-unreachable-write', e)
      throw e
    }
    return
  }

  // ---- never-joined ----
  // P1: the daemon's process-grounded verdict for a mint that never joined.
  // Same contract as process-liveness — the daemon decides, the server
  // verifies ownership, dedupes on (mint_id, verdict), and writes down what
  // it is told. Closed over the connection key: a verdict that does not name
  // its daemon is attributed to the connection it arrived on.
  if (type === 'never-joined') {
    if (!fleetStore) return
    try {
      const outcome = await admitNeverJoinedVerdict({
        store: fleetStore,
        retireConsumers: agentId => fleetBroker?.deleteAgentConsumers(agentId),
        mailbox: mailboxLibrarian,
        chat: (...args) => fleetStore.chat(...args),
        completeMailbox: (entry, status, detail) => deliverSpawnMailboxCompletion(entry, status, detail),
        log: console,
      }, { ...msg, daemon_key: msg.daemon_key || ws._daemonKey || null })
      if (outcome?.changed && outcome?.agentId) broadcastState([outcome.agentId])
    } catch (e) {
      await reportDaemonEventFailure(msg, 'never-joined-write', e)
      throw e
    }
    return
  }

  // The daemon resumed a session from a base other than the configured one.
  // Same contract as never-joined: the daemon decides from box evidence, the
  // server verifies ownership, dedupes on the session, and writes down what
  // it is told (row record + announcement parked for login).
  if (type === 'wake-base-resolved') {
    if (!fleetStore) return
    try {
      const outcome = await admitWakeBaseResolved({
        store: fleetStore,
        log: console,
      }, { ...msg, daemon_key: msg.daemon_key || ws._daemonKey || null })
      if (outcome?.changed && outcome?.agentId) broadcastState([outcome.agentId])
    } catch (e) {
      await reportDaemonEventFailure(msg, 'wake-base-resolved-write', e)
      throw e
    }
    return
  }

  if (type === 'spawn-startup-failed') {
    if (!fleetStore) return
    const { agent_id, agent_name, harness, model, respawn, code, reason, snippet } = msg
    if (!agent_id) return
    const agent = await fleetStore.getAgent?.(agent_id)
    const label = agent?.friendly_name || agent_name || agent_id.slice(0, 12)
    const text = `Mint startup failed for ${label}: ${reason || code || 'startup error'}`
    const metadata = {
      type: 'spawn_startup_failed',
      agentId: agent_id,
      agentLabel: label,
      harness: harness || agent?.metadata?.kind || null,
      model: model || agent?.metadata?.model || null,
      respawn: !!respawn,
      code: code || null,
      reason: reason || null,
      snippet: snippet || null,
    }
    try {
      markAgentNotAlive(agent_id, { source: 'spawn-startup-failed', reason: reason || code || 'startup failed' })
      // A shell that never booted (never claimed) must be marked dead so it
      // leaves the not-dead registry — otherwise the reserved identity
      // lingers as a phantom addressable agent that will never inhabit.
      if (agent?.metadata?.shell) {
        await markAgentDeadAndRetire(agent_id, reason || code || 'spawn-startup-failed')
      }
      await fleetStore.updateAgentMeta?.(agent_id, {
        startupFailure: {
          ts: new Date().toISOString(),
          code: metadata.code,
          reason: metadata.reason,
          harness: metadata.harness,
          model: metadata.model,
        },
      })
      const task = await fleetStore.getTaskByAgent?.(agent_id)
      if (task) {
        task.status = 'failed'
        task.last_checked = new Date().toISOString()
        task.metadata = { ...(task.metadata || {}), startupFailure: metadata }
        await fleetStore.upsertTask(task)
        await fleetStore.taskUpdate?.(agent_id, task.id, 'failed', metadata)
      } else {
        await fleetStore.share?.({
          type: 'lifecycle',
          from: agent_id,
          to: SERVER_OWNER_ID,
          agentId: agent_id,
          text,
          metadata,
          unread: false,
        })
      }
      const recipients = new Set([SERVER_OWNER_ID])
      if (task?.delegated_by) recipients.add(task.delegated_by)
      for (const to of recipients) {
        await fleetStore.share?.({
          type: 'chat',
          from: 'fleet:tlda',
          to,
          text: `**Mint startup failed** for \`${label}\`\n\n${reason || 'The harness printed a fatal startup error before the agent logged in.'}`,
          metadata,
          unread: true,
        })
      }
      broadcastEvent('spawn-startup-failed', metadata)
      broadcastState()
    } catch (e) {
      console.error(`[fleet-daemon] spawn startup failure write: ${e.message}`)
    }
    return
  }

  if (type === 'agent-context') {
    if (msg.agentId != null && msg.contextPercent != null) {
      _contextState.set(msg.agentId, { percent: msg.contextPercent, inputTokens: msg.inputTokens || 0 })
      broadcastEvent('agent-context', { agent: msg.agentId, percent: msg.contextPercent, inputTokens: msg.inputTokens || 0 })
    }
    return
  }

  if (type === 'reaper-status') {
    _lastReaperStatus = {
      ...(msg.data || msg),
      daemon_key: ws._daemonKey || msg.daemon_key || msg.data?.daemon_key || null,
    }
    broadcastEvent('reaper-status', _lastReaperStatus)
    return
  }

  if (type === 'plan-mode-prompt') {
    if (!fleetStore) return
    const { agent_id, plan_text } = msg
    if (!agent_id || !plan_text) return
    try {
      const event = await fleetStore.share({
        type: 'plan_approval',
        from: agent_id,
        to: SERVER_OWNER_ID,
        text: plan_text,
        metadata: { daemon_key: ws._daemonKey || null },
        unread: true,
        timestamp: new Date().toISOString(),
      })
      pendingPlanApprovals.set(agent_id, {
        agent_id,
        eventId: event?.id,
      })
      const existing = await fleetStore.getAgent(agent_id)
      const planModeType = existing?.metadata?.planModeType || 'plan'
      await fleetStore.updateAgentMeta?.(agent_id, { inPlanMode: true, planModeType })
      broadcastState(agent_id)
    } catch (e) {
      console.error(`[fleet-daemon] plan-mode-prompt write: ${e.message}`)
    }
    return
  }

  if (type === 'terminal_attention') {
    if (!fleetStore) return
    const { agent_id, text, reason, snippet } = msg
    if (!agent_id) return
    const dedupKey = `${agent_id}:${reason || text}`
    const now = Date.now()
    if (!globalThis._termAttentionDedup) globalThis._termAttentionDedup = new Map()
    const lastTs = globalThis._termAttentionDedup.get(dedupKey)
    if (lastTs && now - lastTs < 30_000) return
    globalThis._termAttentionDedup.set(dedupKey, now)
    const agent = await fleetStore.getAgent(agent_id)
    const label = agent?.friendly_name || agent_id.slice(0, 12)
    await fleetStore.share({
      type: 'terminal_attention',
      from: agent_id,
      to: SERVER_OWNER_ID,
      text: text || `${label}: needs attention`,
      metadata: { agentId: agent_id, agentLabel: label, reason: reason || null, snippet: snippet || null },
    })
    return
  }

  // The other half of the same detection branch as terminal_attention above.
  // `detectPrompt` in daemon/terminal-rpc.mjs classifies a prompt as either
  // 'surface' -- tell a human, which becomes the terminal_attention mail above --
  // or 'auto-accept', where the daemon presses the key ITSELF on the agent's
  // behalf and reports that it did (daemon/terminal-rpc.mjs:292,442 and
  // daemon/prompt-plan.mjs:212).
  //
  // That report had no handler here from 2026-05-19, when the sender was added
  // in 1b3c977ad, until this case. So no server ever recorded that a permission
  // prompt was answered by the machine: the one branch that acts WITHOUT a human
  // was the one branch that left no trace, while the branch that only asks was
  // durably recorded. `afba89d78` moved the three send sites between files and
  // did not remove a handler -- there was never one to remove.
  //
  // Worse than an ordinary dropped type, because e5bb5d5f6 put it in
  // DURABLE_TYPES (daemon/delivery-policy.mjs:18): the daemon persists it,
  // retries it, holds it across reconnects, and receives a POSITIVE ack from a
  // dispatcher that had no case for it -- see docs/current-main-architecture.md
  // §"A daemon message is acknowledged when the dispatcher returns".
  //
  // Deliberately NOT the terminal_attention shape. Auto-accept exists so that
  // nobody is interrupted, so chatting it would invert the feature. This uses
  // the reanimate-lifecycle shape instead (`insertEventRecord` with
  // `notify: false`, `unread: false`, addressed agent-to-agent): the fact enters
  // the record and is searchable in the agent's own thread, and notifies no one.
  if (type === 'prompt-auto-accepted') {
    if (!fleetStore) return
    const { agent_id, reason, ts } = msg
    if (!agent_id) return
    const agent = await fleetStore.getAgent(agent_id)
    const label = agent?.friendly_name || agent_id.slice(0, 12)
    await fleetStore.insertEventRecord({
      type: 'prompt-auto-accepted',
      timestamp: ts || new Date().toISOString(),
      from: agent_id,
      to: agent_id,
      text: reason ? `auto-accepted prompt: ${reason}` : 'auto-accepted prompt',
      unread: false,
      metadata: { agentId: agent_id, agentLabel: label, reason: reason || null },
    }, { notify: false })
    return
  }

  if (type === 'rpc-reply') {
    const entry = pendingRpcs.get(msg.id)
    if (!entry) {
      // Still acked by the envelope below, but nobody was waiting: the caller
      // timed out or never existed. Said out loud because a reply for a dead
      // caller is otherwise indistinguishable from one for a live caller, which
      // is how a wedged control lane goes unnoticed for days.
      console.log(`[fleet-daemon] rpc-reply ${msg.id} acked with no caller waiting (unknown or already timed out)`)
      return
    }
    if (msg.error) entry.reject(rpcReplyError(msg))
    else entry.resolve(msg.result)
    return
  }

  if (type === 'daemon-warning') {
    const { project, message, severity, actor } = msg
    const baseText = project
      ? msg.warning === 'document-not-in-revision'
        ? `⚠️ **${project}** document revision excludes files: ${message}`
        : `⚠️ daemon sync error on **${project}**: ${message}`
      : `⚠️ daemon warning: ${message}`

    // A refused save is not stored as a mark: readers compute whether saves
    // reached the project (lib/source-sync-state.mjs) and are told to ask again.
    const refused = project && severity === 'critical' && String(msg.warning || '').startsWith('sync-refused:')
    if (refused) emitGlobalEvent('sync-changed', { name: project })

    // A checkout parked off its work branch is a standing condition, said
    // once per state (the daemon's own signature: status, head, reason, actor).
    const standing = msg.warning === 'sync-refused:not-on-work-branch' ? `${baseText}\n${actor || ''}` : null
    await publishSyncWarningEvent({
      project, baseText, metadataType: 'daemon_warning', severity: severity || 'warning',
      actor: actor || null, standing, ...daemonWarningSlot(msg.warning, msg.message),
    }, () => {
      // A refused save builds nothing. Report it where build results appear
      // once the same standing check as its warning has admitted this notice.
      if (refused) emitGlobalEvent('build-card', { name: project, hash: null, summary: null, syncRefused: true, buildFailed: `nothing was built, because the save did not reach the project: ${message}` })
    })
    return
  }

  if (type === 'daemon-sync-ok') {
    // A notice with no state: this checkout's sync state may have changed.
    // Readers compute it, so they are told to ask again.
    const { project } = msg
    if (project) {
      for (const key of syncWarningNotices.slots.keys()) {
        if (key === project || key.startsWith(`${project}|warning|`) || key.startsWith(`${project}|actor:`)) syncWarningNotices.slots.delete(key)
      }
      await syncWarningNotices.clearStanding(project)
      emitGlobalEvent('sync-changed', { name: project })
    }
    return
  }

  // History bytes arrive first through the authenticated Git HTTP repository.
  // This control message carries only the immutable ref and commit to promote
  // into the shadow repo. The reply remains the link gate: delivery of the ref
  // is not proof that the shadow history was installed.
  if (type === 'adopt-shadow-history-ref') {
    const { project, ref, head } = msg
    try {
      await requireTeachingOperation('relink', { ...(msg.teaching || {}), target: project })
      const parsed = parseHistorySeedRef(ref, ws._daemonKey)
      if (!parsed || parsed.revision !== head) throw new Error(`invalid history seed ref for ${ws._daemonKey || 'unknown daemon'}`)
      const git = await (await sourceLifecycleStore(project)).gitRepository()
      await adoptShadowHistoryRef({ name: project, gitDir: git.gitDir, ref, head })
      const { listVersions } = await import('./lib/shadow-repo.mjs')
      const versions = await listVersions(project, { limit: 500 })
      console.log(`[shadow] adopted ${project}@${String(head || '').slice(0, 7)} — ${versions.length} version(s)`)
      if (msg.id) ws.send(JSON.stringify({ id: msg.id, result: { ok: true, project, versions: versions.length } }))
    } catch (e) {
      // Answer the daemon rather than letting its request time out: it is
      // holding a link open and the person ran a command. Reported, not
      // rethrown — rethrowing marks the envelope failed and redelivers a bundle
      // whose link has already been failed, and the operator's next move is to
      // run `tlda project link` again, not to have the server retry silently.
      console.error(`[shadow] adopt failed for ${project}: ${e.message}`)
      if (msg.id) ws.send(JSON.stringify({ id: msg.id, error: e.message }))
    }
    return
  }

  // An unhandled type is a message someone is still sending and nobody is
  // receiving. Ignoring it silently is how 'agent-route' spent eleven days being
  // announced by the daemon on every reconnect, durably and in order, into a
  // server that had dropped its handler in 38f49a8b6 — with green tests either
  // side asserting the daemon still sent it. Nothing anywhere said so, and an
  // agent Skip needed could not be reanimated because of it.
  //
  // Once per type per process: enough to see it, never enough to flood.
  if (!_unknownDaemonMessageTypes.has(type)) {
    _unknownDaemonMessageTypes.add(type)
    console.warn(`[fleet-daemon] no handler for daemon message type "${type}" (from ${ws._daemonKey || 'unknown daemon'}) — dropping. Every further one of this type is silent.`)
  }
}

// ---------- Manifest generation ----------

async function generateManifest() {
  const documents = {}

  // Read from project.json files in server/projects/
  if (existsSync(PROJECTS_DIR)) {
    for (const name of readdirSync(PROJECTS_DIR)) {
      const projectJsonPath = join(PROJECTS_DIR, name, 'project.json')
      if (existsSync(projectJsonPath)) {
        try {
          const project = JSON.parse(readFileSync(projectJsonPath, 'utf8'))
          if (project.archived) continue
          const durableStatus = projectRevisionStatus((await sourceLifecycleStore(name)).listRevisionLifecycles(name))
          const displayTitle = project.titleEdited
            ? project.title
            : (servedMemberTitle(name) || project.title || project.name || name)
          documents[name] = {
            name: displayTitle,
            pages: project.pages || 0,
            format: owningFormat(project) || 'svg',
            ...(durableStatus.status !== 'success' && { buildStatus: durableStatus.status }),
            ...(project.session && { session: project.session, sessionAt: project.sessionAt }),
            ...(project.createdAt && { createdAt: project.createdAt }),
            ...(project.lastBuild && { lastBuild: project.lastBuild }),
            ...(project.starred && { starred: true }),
            autoSync: project.autoSync !== false,
          }
        } catch (e) {
          console.error(`[manifest] Failed to read ${projectJsonPath}:`, e.message)
        }
      }
    }
  }

  return { documents }
}


// ---------- Graceful shutdown ----------

let shuttingDown = false
function shutdown() {
  stopMemorySampler()
  dataDiskHealth.stop()
  if (shuttingDown) return // prevent double-shutdown
  shuttingDown = true
  recordServerPerfEvent('server-stopping', { pid: process.pid })
  console.log('\nShutting down...')

  // 1. Kill all active build child processes (latexmk, dvisvgm, etc.)
  killAllBuilds()
  killAllDispatchedBuilds() // builds now run in forked workers — kill those too

  // 3. Flush and close @tldraw/sync rooms
  closeAllRooms()

  // 4. Close HTTP server, wait for in-flight requests (up to 5s)
  server.close(async () => {
    try {
      await continuousProfiler.cut()
      await continuousProfiler.stop()
    } catch (error) {
      recordServerPerfEvent('profiler-stop-failed', { error: error.message })
    }
    await serverPerfHistory.flush()
    console.log('Server closed cleanly.')
    process.exit(0)
  })

  // Safety net: force exit after 5s if server.close() hangs
  setTimeout(() => {
    console.error('Shutdown timed out, forcing exit.')
    process.exit(1)
  }, 5000).unref()
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)

// ---------- Global error handlers ----------
// Don't crash on stray errors — log and keep running

// Losing stdout or stderr is not a stray error. It happens whenever the session
// that spawned this server exits: the stdio socketpair's other end closes, and
// every write from then on fails with EPIPE. Node delivers that as a stream
// error; with no listener it becomes an uncaught exception, and the handler
// below responds by logging — which writes to the same dead stream, which
// throws again.
//
// Handling it here keeps the failure out of the uncaught-exception handler, so
// the loop cannot form. And exiting is the right answer rather than lingering
// quietly: a server that cannot write to its log can no longer report what it
// is doing or why it stopped, which makes it invisible to everyone — the same
// policy already applied to EADDRINUSE and EACCES below.
for (const [name, stream] of [['stdout', process.stdout], ['stderr', process.stderr]]) {
  stream.on('error', (err) => {
    if (err?.code !== 'EPIPE' && err?.code !== 'EBADF' && err?.code !== 'ERR_STREAM_DESTROYED') {
      // Not the orphan case. Surface it exactly as it surfaced before there
      // was a listener here.
      throw err
    }
    // Best effort only: when a dying parent takes the whole socketpair, fd 2
    // is gone too and this write throws, so the exit is silent — there is no
    // channel left to announce it on. It does reach the log in the mixed case,
    // where one stream is a file and the other is the closed pipe.
    // Synchronous, so it cannot recurse the way console.error did.
    try {
      fs.writeSync(2, `[server] ${name} closed (${err.code}) — the process that started this server is gone, so nothing can read its log. Exiting instead of running unreported.\n`)
    } catch {
      // fd 2 is the stream that just died, so this write fails too. There is no
      // channel left to report on and the exit is the report.
    }
    process.exit(1)
  })
}

process.on('uncaughtException', (err) => {
  console.error('[server] Uncaught exception:', err.message)
  console.error(err.stack)
  // Fatal errors that mean we can't serve — exit instead of zombieing
  if (err.code === 'EADDRINUSE' || err.code === 'EACCES') {
    process.exit(1)
  }
})

process.on('unhandledRejection', (err) => {
  console.error('[server] Unhandled rejection:', err?.message || err)
})

// ---------- Start ----------

// Fail loud on a bad config rather than booting into unpredictable behavior:
// resolve the active config once at startup. A missing config or field throws
// here and the server refuses to start, with a clear message.
{
  const cfg = traceStartupPhaseSync('resolve-config', () => resolveConfig())
  console.log(`[config] active="${cfg.name}" database=${cfg.database.http} store=${cfg.store.http} license=${cfg.licenseKey ? 'set' : 'none'}`)
}

// Before anything reads a parts manifest: parts written before the root moved out
// of `source/` are still under it, where nothing looks. See migrate-project-parts.
traceStartupPhaseSync('migrate-project-parts', () => migrateAllProjectParts(PROJECTS_DIR))

await traceStartupPhase('recover-build-publications', () => recoverBuildPublications())

markStartupPhase('listen', 'start')
server.listen(PORT, HOST, () => {
  // Start the broker only after module initialization and the serving port.
  // Its callbacks may run immediately against an already-running broker.
  if (serverRuntimeConfig.broker) {
    createFleetBroker(serverRuntimeConfig.broker, { environment: brokerPasswordEnvironment }).then(
      async broker => {
        fleetBroker = broker
        broker.onReconnect(() => { void releaseHeldNotifications('reconnect') })
        void releaseHeldNotifications('connected')
        daemonBrokerLink = await startDaemonBrokerLink({
          ...broker.transport,
          handle: (connection, msg) => dispatchDaemonMessage(connection, msg),
          onGone: (connection, reason) => handleDaemonGone(connection, reason),
          // Heard from, but not registered: this server started after the daemon
          // last said hello. A daemon that reached the broker through this
          // server's /nats reconnects and says hello on its own, so wait for that
          // first, and ask only if it does not come.
          onHeard: connection => {
            setTimeout(() => {
              if (connection.readyState === 1 && daemonConnections.get(connection._daemonKey) !== connection) connection.send({ type: 'daemon-hello-please' })
            }, 3000).unref?.()
          },
          config: serverRuntimeConfig.broker,
        })
        console.log('[broker] daemon link started')
      },
      error => console.error(`[broker] not started (${serverRuntimeConfig.broker.url}): ${error?.message || error}`),
    )
  } else {
    console.warn('[broker] server.yaml has no broker: key, so no agent will be notified of mail (it stays readable with inbox()) and no daemon can connect.')
  }

  recordServerPerfEvent('server-started', { pid: process.pid, build: profileBuild.ok ? profileBuild.buildInfo.gitSha : null })
  dataDiskHealth.start()
  markStartupPhase('listen', 'callback')
  // The routes need to ask the app what it serves — the mount touches the
  // bytes (solutions variants, metadata aliases, 404 semantics), so reading
  // this process's disk answers about a surface nobody watches. Hand them the
  // base URL here, not at route mount: PORT and useTls are settled by now,
  // and under TLS loopback needs the cert-valid name rather than a guess.
  app.locals.selfBaseUrl = localServerBaseUrl()
  const proto = useTls ? 'https' : 'http'
  console.log(`Unified server running on ${proto}://${HOST}:${PORT}`)
  // Fill old versions even when no build occurs after boot. Each commit runs
  // on the existing search child and gives the queue a turn before the next.
  // The same per-project chain keeps live build feeds behind its backfill.
  ;(async () => {
    const { shadowRepoDir } = await import('./lib/shadow-repo.mjs')
    const { feedVersionCommitted } = await import('./lib/doc-history-index.mjs')
    for (const project of await listProjects()) {
      const repoDir = shadowRepoDir(project.name)
      try { await fs.promises.access(join(repoDir, '.git')) } catch (error) {
        if (error.code === 'ENOENT') continue
        throw error
      }
      try {
        await feedVersionCommitted({ project: project.name, repoDir }, async job => {
          let result
          do { result = await fleetSearchStore.backfillDocHistory(job) } while (result.more)
          return result
        })
      } catch (error) {
        // Its durable prefix resumes on the next boot; keep filling the other projects.
        console.error(`[doc-history] backfill of ${project.name} failed: ${error?.message || error}`)
      }
    }
  })().catch(error => console.error(`[doc-history] startup backfill failed: ${error?.message || error}`))
  if (useTls) console.log(`  TLS: ${TLS_CERT}`)
  console.log(`  Projects: ${PROJECTS_DIR}`)
  if (existsSync(distDir)) {
    console.log(`  Viewer SPA: ${distDir}`)
  } else {
    console.log(`  Viewer SPA: not built (run: npm run build)`)
  }

  // Out-of-band index build. Spawned AFTER the port is open, in its own process
  // so it neither delays boot nor occupies the single FleetStore worker queue —
  // on a 10.6 GB fleet.db this takes tens of seconds. It exits in milliseconds
  // once the index exists, so every subsequent boot pays a sqlite_master read.
  // See bin/build-session-history-index.mjs for the crash and locking argument.
  try {
    const builder = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'build-session-history-index.mjs')
    // dbPath mirrors TLDA_FLEET_DB, which is often unset; the builder then
    // resolves the same default FleetStore does rather than being handed
    // `undefined` as an argument.
    const builderArgs = fleetStore.dbPath ? [builder, fleetStore.dbPath] : [builder]
    const child = cpSpawn(process.execPath, builderArgs, {
      detached: true,
      stdio: ['ignore', 'inherit', 'inherit'],
    })
    child.unref()
    child.on('error', err => console.error('[session-history-index] spawn failed:', err.message))
  } catch (err) {
    // Reported, not rethrown: this is a query-speed optimisation running after
    // the port is already open. If it cannot be spawned the server is fully
    // functional and global session history is merely as slow as it was
    // before, so failing the boot over it would trade a slow query for an
    // outage.
    console.error('[session-history-index] spawn failed:', err.message)
  }

  // Recovered builds may be compute-intensive. They must not delay the
  // serving port during startup; the queue can resume them after HTTP is up.
  recoverProposalBuilds().catch(err => {
    console.error('[build-recovery] failed:', err?.message || err)
  })
})
