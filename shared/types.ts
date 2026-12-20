// Pure domain types and repository ports for Fog Mode.
// Must remain free of Node-only and AWS SDK imports so both backend and frontend can share it.

export type Provenance = 'observed' | 'predicted' | 'derived' | 'scheduled';
export type DataLabel = 'LIVE' | 'RECORDED' | 'SIMULATED';
export type RiskLevel = 'SAFE' | 'WATCH' | 'AT_RISK' | 'CRITICAL' | 'MISSED' | 'UNKNOWN';
export type MissedCertainty = 'CONFIRMED' | 'ESTIMATED';
export type LanguageCode = 'en' | 'hinglish';

export type ProfilePreset =
  | 'normal'
  | 'luggage'
  | 'family'
  | 'senior'
  | 'extra_mobility'
  | 'custom';

export const PROFILE_MINUTES: Record<Exclude<ProfilePreset, 'custom'>, number> = {
  normal: 15,
  luggage: 25,
  family: 30,
  senior: 35,
  extra_mobility: 45,
};

export interface TimePoint {
  /** Full ISO-8601 timestamp with +05:30 offset */
  at: string;
  provenance: Provenance;
}

export interface StationCall {
  stationCode: string;
  stationName?: string;
  dayOffset?: number;
  scheduledArrival?: string;
  scheduledDeparture?: string;
  arrival?: TimePoint;
  departure?: TimePoint;
  platform?: string;
  scheduledPlatform?: string;
  reportedArrivalDelayMinutes?: number;
  reportedDepartureDelayMinutes?: number;
  /** @deprecated Prefer reportedArrivalDelayMinutes / reportedDepartureDelayMinutes */
  reportedDelayMinutes?: number;
  cancelled?: boolean;
  terminated?: boolean;
}

export interface TrainSnapshot {
  trainNumber: string;
  trainName?: string;
  startDate: string; // YYYY-MM-DD
  calls: StationCall[];
  sourceUpdatedAt?: string; // ISO-8601; undefined when upstream freshness is missing/invalid
  fetchedAt: string; // ISO-8601
  label: DataLabel;
  source: 'railradar' | 'recorded' | 'simulated';
}

export type JourneyStatus =
  | 'ACTIVE'
  | 'STOPPED'
  | 'STOPPED_BY_USER'
  | 'RESOLVED_MISSED'
  | 'RESOLVED_MISSED_CONFIRMED'
  | 'COMPLETED_OUTCOME_UNKNOWN'
  | 'RESOLVED_MADE';

export interface AlertState {
  confirmedLevel: RiskLevel;
  pendingLevel?: RiskLevel;
  pendingCount: number;
  /** Separate escalation counters so WATCH never counts toward AT_RISK */
  pendingWatchCount?: number;
  pendingAtRiskCount?: number;
  /** Downward confirmation tracking (requires 2 consecutive fresh evaluations) */
  pendingRecoveryLevel?: RiskLevel;
  pendingRecoveryCount?: number;
  lastFreshKey: string; // `${A.sourceUpdatedAt}|${B.sourceUpdatedAt}`
  lastSourceUpdatedAtA?: string;
  lastSourceUpdatedAtB?: string;
  /** Durable episode state surviving worker restarts */
  episodeId?: string;
  episodeSeq?: number;
  episodeActive?: boolean;
  /** Sequential counter per escalation transition inside an episode so re-escalation gets a new key */
  escalationSeq?: number;
  lastNotifiedLevel?: RiskLevel;
  lastNotifiedAt?: string;
  lastCooldownByLevel?: Partial<Record<RiskLevel, string>>;
  /** True once a non-UNKNOWN alert in the active episode was delivered on channel */
  channelNotifiedInEpisode?: boolean;
  /** True once a CRITICAL or AT_RISK actionable warning was emitted in the active episode */
  actionableWarningNotifiedInEpisode?: boolean;
  /** Monotonic count of actionable AT_RISK/CRITICAL notifications emitted in the active episode */
  actionableWarningSeq?: number;
  /** Actionable warning sequence already satisfied by an emitted WATCH improvement notification */
  lastImprovementActionableSeq?: number;
  /** Escalation sequence at the time of the latest emitted WATCH improvement notification */
  lastImprovementEscalationSeq?: number;
  /** Timestamp of the latest emitted WATCH improvement notification */
  lastImprovementAt?: string;
  /** Monotonic counter for confirmed WATCH improvement notifications in the active episode */
  improvementSeq?: number;
  missedEstimatedNotifiedInEpisode?: boolean;
  missedConfirmedNotifiedInEpisode?: boolean;
  unknownNoticeSeq?: number;
  unknownNoticeActive?: boolean;
  /** True once a departure-outcome UNKNOWN notice has been emitted for observed B departure >= A arrival. */
  departureOutcomeUnknownNotified?: boolean;
  /** Timestamp (ISO-8601) of last emitted UNKNOWN_NOTICE; survives temporary fresh/SAFE recoveries. */
  lastUnknownNotifiedAt?: string;
  /** Legacy mirror; authoritative ACK lives at PK=JOURNEY#<id>, SK=ACK */
  ackedLevel?: RiskLevel;
  ackedAt?: string;
  reminders: number;
  lastReminderAt?: string;
  staleNotified?: boolean;
}

export interface Journey {
  journeyId: string;
  tokenHash: string;
  trainANumber: string;
  trainADate: string; // YYYY-MM-DD
  trainBNumber: string;
  trainBDate: string; // YYYY-MM-DD
  interchangeStation: string;
  destinationStation?: string;
  requiredTransferMinutes: number;
  profilePreset: ProfilePreset;
  language: LanguageCode;
  dataMode?: DataLabel;
  telegramChatId?: string;
  status: JourneyStatus;
  nextCheckAt: string; // ISO-8601
  leaseOwner?: string;
  leaseToken?: string;
  leaseExpiresAt?: string;
  alertState: AlertState;
  lastRisk?: RiskEvaluation;
  previousRisk?: RiskEvaluation;
  lastCheckedAt?: string;
  closedAt?: string;
  lastProcessedTickId?: string;
  lastTickScheduledAt?: string;
  createdAt: string;
  updatedAt: string;
}

export type ReasonCode =
  | 'SAFE_MARGIN'
  | 'WATCH_BUFFER_TIGHT'
  | 'AT_RISK_MARGIN_TIGHT'
  | 'CRITICAL_MARGIN_NEGATIVE'
  | 'MISSED_OBSERVED'
  | 'MISSED_CONFIRMED'
  | 'MISSED_ESTIMATED'
  | 'MISSED_ESTIMATED_CLEARED'
  | 'NOT_TRACKED_YET'
  | 'STALE_DATA'
  | 'MISSING_ARRIVAL_A'
  | 'MISSING_DEPARTURE_B'
  | 'TRAIN_A_CANCELLED'
  | 'TRAIN_B_CANCELLED'
  | 'INVALID_TRANSFER_MINUTES'
  | 'DELAY_FIELD_MISMATCH'
  | 'PLATFORM_CHANGED'
  | 'BOTH_TRAINS_DELAYED'
  | 'TRAIN_A_LATE'
  | 'TRAIN_B_LATE'
  | 'TRAIN_A_EARLY'
  | 'B_DEPARTED_OUTCOME_UNKNOWN'
  | 'EXPIRED_PREDICTION'
  | 'DEPARTURE_DUE_UNCONFIRMED'
  | 'TRANSFER_PROGRESS_UNKNOWN'
  | 'API_BUDGET_PROTECTED'
  | 'MISSING_SOURCE_FRESHNESS'
  | 'FUTURE_SOURCE_TIMESTAMP'
  | 'INVALID_FUTURE_OBSERVED_EVENT'
  | 'MIXED_DATA_LABELS'
  | 'DATA_MODE_MISMATCH';

export type TransferState =
  | 'BEFORE_ARRIVAL'
  | 'ARRIVED_PROGRESS_UNKNOWN'
  | 'TRANSFER_CONFIRMED'
  | 'CONNECTING_DEPARTED';

export interface RiskEvaluation {
  level: RiskLevel;
  missedCertainty?: MissedCertainty;
  transferState?: TransferState;
  etaA?: TimePoint;
  etdB?: TimePoint;
  scheduledArrivalA?: string;
  scheduledDepartureB?: string;
  sourceUpdatedAtA?: string;
  sourceUpdatedAtB?: string;
  /** Total connection gap (etdB - etaA) in minutes; kept equal to availableMinutes for compatibility */
  connectionGapMinutes?: number;
  availableMinutes?: number;
  /** Remaining time from evaluation time `now` until etdB (etdB - now) in minutes */
  timeUntilDepartureMinutes?: number;
  /** Elapsed time since Train A's observed arrival (now - etaA) in minutes */
  elapsedSinceArrivalMinutes?: number;
  marginMinutes?: number;
  tierBufferMinutes?: number;
  horizonBufferMinutes?: number;
  totalBufferMinutes?: number;
  pessimisticMarginMinutes?: number;
  naiveAvailableMinutes?: number;
  naiveLevel?: RiskLevel;
  reasons: ReasonCode[];
  dataLabel: DataLabel;
  evaluatedAt: string;
  /** Read-time clock (ISO-8601) when projected from a stored accepted assessment, distinct from accepted `evaluatedAt`. */
  projectedAt?: string;
  ageMinutesA?: number;
  ageMinutesB?: number;
  /** Original evidence age (minutes) at accepted `evaluatedAt`, preserved when read-time `ageMinutesA/B` advances. */
  assessmentAgeMinutesA?: number;
  assessmentAgeMinutesB?: number;
  stale: boolean;
}

export type PolicyAction =
  | 'NONE'
  | 'NOTIFY'
  | 'NOTIFY_STALE'
  | 'REMIND_CRITICAL'
  | 'NOTIFY_RECOVERY'
  | 'CLOSE_BY_DATA';

export type AlertKind =
  | 'ESCALATION'
  | 'REMINDER'
  | 'RECOVERY'
  | 'UNKNOWN_NOTICE'
  | 'MISSED_ESTIMATED'
  | 'MISSED_CONFIRMED'
  | 'ESTIMATED_MISSED_CLEARED';

export interface PolicyDecision {
  action: PolicyAction;
  shouldNotify: boolean;
  alertKind?: AlertKind;
  notifyLevel?: RiskLevel;
  episodeKey?: string;
  notificationKey?: string;
  reminderNumber?: number;
  reason: string;
  isFreshUpdate: boolean;
  nextState: AlertState;
  closeStatus?: JourneyStatus;
}

export type NotificationIntentStatus =
  | 'NONE'
  | 'PERSISTED_CLAIMED'
  | 'ALREADY_EXISTS'
  | 'FAILED';

export type AssessmentDisposition = 'ACCEPTED' | 'REJECTED';

export interface RiskHistoryEntry {
  journeyId: string;
  evaluatedAt: string;
  tickId?: string;
  tickScheduledAt?: string;
  evaluation: RiskEvaluation;
  decisionReason: string;
  /** Distinguishes authoritative accepted assessments from rejected/preserved-baseline checks. */
  assessmentDisposition?: AssessmentDisposition;
  alertDecision?: 'NONE' | 'INTENT_TRIGGERED';
  notificationIntentRequested?: boolean;
  notificationIntentStatus?: NotificationIntentStatus;
  /** External delivery status (deferred to Phase 4 Telegram delivery; always false in Phase 3.x) */
  delivered?: boolean;
  /** True ONLY when an external notification delivery is confirmed sent (always false in Phase 3.x) */
  notified: boolean;
}

export type NotificationOutboxStatus =
  | 'PENDING'
  | 'CLAIMED'
  | 'SENT'
  | 'FAILED'
  | 'SUPPRESSED'
  | 'PERMANENT_FAILED';

export interface NotificationRecord {
  journeyId: string;
  level: RiskLevel;
  episode: string;
  /** Deterministic outbox key distinguishing episode, kind, severity, reminder# and certainty */
  notificationKey?: string;
  /** Schema marker: 2 for Phase 4A outbox records; absent/1 for legacy Phase 3 records */
  schemaVersion?: 1 | 2;
  alertKind?: AlertKind;
  reminderNumber?: number;
  missedCertainty?: MissedCertainty;
  status: NotificationOutboxStatus | 'ACKED';
  channel: 'TELEGRAM' | 'DASHBOARD';
  messageText: string;
  createdAt: string;
  nextAttemptAt?: string;
  claimToken?: string;
  claimExpiresAt?: string;
  sentAt?: string;
  deliveredAt?: string;
  telegramMessageId?: number;
  callbackData?: string;
  suppressedAt?: string;
  suppressedReason?: string;
  ackedAt?: string;
  retryCount: number;
  maxAttempts?: number;
  lastError?: string;
}

export interface AckRecord {
  journeyId: string;
  ackedLevel: RiskLevel;
  ackedEpisodeId?: string;
  ackedNotificationKey?: string;
  ackedAt: string;
  ackVersion: number;
  updatedAt: string;
}

export interface DashboardNotificationRecord {
  journeyId: string;
  notificationKey: string;
  episode: string;
  level: RiskLevel;
  alertKind?: AlertKind;
  missedCertainty?: MissedCertainty;
  messageText: string;
  availableAt: string;
  channel: 'DASHBOARD';
  externalDeliveryStatus: 'NOT_APPLICABLE_PHASE_4A';
}

export interface WeatherContext {
  stationCode: string;
  targetHourIso: string;
  visibilityMeters?: number;
  humidityPercent?: number;
  temperatureC?: number;
  dewPointC?: number;
  weatherCode?: number;
  lowVisibility: boolean;
  source: 'open-meteo';
  provenance: 'archived-model' | 'forecast-model';
  fetchedAt: string;
  disclaimer: string;
}

export interface AlternativeOption {
  trainNumber: string;
  trainName?: string;
  departureAt: string;
  arrivalAtDestination?: string;
  provenance: Provenance;
  marginMinutes: number;
  marginTier: 'SAFE' | 'WATCH' | 'AT_RISK';
  dataLabel: DataLabel;
  seatDisclaimer: string;
}

export interface ReplayFrame {
  at: string;
  label: DataLabel;
  naiveLevel: RiskLevel;
  naiveMarginMinutes?: number;
  fogMode: RiskEvaluation;
  policyDecision: PolicyDecision;
  alertText?: {
    en: string;
    hinglish: string;
  };
}

export const DEFAULT_BUDGET_LIMIT = 500;
export const DEFAULT_RESERVE_FLOOR = 150;

export interface BudgetState {
  cycleKey: string; // e.g. 2026-12-14 (provider billing/reset cycle start)
  used: number;
  limit: number;
  providerLimit: number;
  internalUsed: number;
  reserveFloor: number;
  effectiveLimit: number;
  remaining: number;
  usableRemaining: number;
  lastSyncedAt?: string;
  isSynced: boolean;
}

export type WatchdogDiagnosticStatus =
  | 'healthy_active'
  | 'healthy_idle'
  | 'scheduler_stopped'
  | 'worker_unavailable'
  | 'worker_failing';

export interface WatchdogState {
  lastTickReceivedAt?: string;
  lastWorkerHeartbeatAt?: string;
  lastSuccessfulProcessAt?: string;
  lastError?: string;
  lastErrorAt?: string;
  consecutiveErrors: number;
  activeDueCount: number;
}

export interface WatchdogHealthSummary {
  status: WatchdogDiagnosticStatus;
  stalled: boolean;
  ageSeconds?: number;
  queueDepth?: number;
  lastTickReceivedAt?: string;
  lastWorkerHeartbeatAt?: string;
  lastSuccessfulProcessAt?: string;
  lastError?: string;
  lastErrorAt?: string;
}

export interface HealthStatus {
  ok: boolean;
  profile: 'demo' | 'aws-local' | 'prod';
  storageMode?: 'in-memory' | 'dynamodb';
  tickLastProcessedAt?: string;
  monitorStalled: boolean;
  watchdog?: WatchdogHealthSummary;
  queueDepth?: number;
  apiBudgetCycleKey?: string;
  providerLimit?: number;
  internalUsed?: number;
  reserveFloor?: number;
  usableRemaining?: number;
  lastSyncedAt?: string;
  budgetIsSynced?: boolean;
  apiBudgetUsed: number;
  apiBudgetLimit: number;
  apiBudgetRemaining: number;
}

export interface CommitTickEvaluationParams {
  journeyId: string;
  leaseToken: string;
  commitNowIso: string;
  /** Optional injectable wall-clock callback invoked immediately before each transaction attempt & retry */
  resolveCommitNowIso?: () => string;
  /** Optional optimistic guard against concurrent ACK changes (`0` means SK=ACK must not exist) */
  expectedAckVersion?: number;
  updates: {
    alertState: AlertState;
    lastRisk: RiskEvaluation;
    previousRisk?: RiskEvaluation;
    lastCheckedAt: string;
    lastProcessedTickId: string;
    lastTickScheduledAt: string;
    nextCheckAt: string;
    status?: JourneyStatus;
    updatedAt: string;
  };
  riskEntry: RiskHistoryEntry;
  riskTtlEpochSeconds: number;
  tickId: string;
  tickScheduledAtIso: string;
  tickTtlEpochSeconds: number;
  notificationIntent?: NotificationRecord;
  notificationIntents?: NotificationRecord[];
}

export interface CommitTickEvaluationResult {
  committed: boolean;
  reason?: 'LEASE_LOST_OR_EXPIRED' | 'DUPLICATE_TICK' | 'ACK_VERSION_CONFLICT';
  notificationClaimed: boolean;
  notificationAlreadyExists: boolean;
  claimedCount?: number;
}

// --- Repository Ports (implemented by InMemoryRepo and DynamoRepo) ---

export interface JourneyRepo {
  create(journey: Journey): Promise<void>;
  getById(journeyId: string): Promise<Journey | null>;
  listDue(nowIso: string, limit?: number): Promise<Journey[]>;
  listDuePage(
    nowIso: string,
    limit?: number,
    cursor?: string
  ): Promise<{ items: Journey[]; nextCursor?: string }>;
  claimLease(
    journeyId: string,
    owner: string,
    nowIso: string,
    leaseUntilIso: string
  ): Promise<string | null>;
  releaseLease(journeyId: string, leaseToken: string): Promise<boolean>;
  updateAfterEvaluation(
    journeyId: string,
    updates: {
      leaseToken: string;
      nowIso: string;
      alertState: AlertState;
      lastRisk: RiskEvaluation;
      previousRisk?: RiskEvaluation;
      lastCheckedAt?: string;
      lastProcessedTickId?: string;
      lastTickScheduledAt?: string;
      nextCheckAt: string;
      status?: JourneyStatus;
      updatedAt: string;
    }
  ): Promise<boolean>;
  commitTickEvaluation(params: CommitTickEvaluationParams): Promise<CommitTickEvaluationResult>;
  acknowledge(journeyId: string, level: RiskLevel, ackedAtIso: string): Promise<Journey | null>;
  stop(journeyId: string, stoppedAtIso: string): Promise<Journey | null>;
  bindTelegram(journeyId: string, chatId: string, updatedAtIso: string): Promise<Journey | null>;
}

export interface SnapshotRepo {
  get(
    trainNumber: string,
    startDate: string,
    label?: DataLabel,
    nowEpochSeconds?: number,
    options?: { consistentRead?: boolean }
  ): Promise<TrainSnapshot | null>;
  put(
    snapshot: TrainSnapshot,
    ttlEpochSeconds: number,
    nowEpochSeconds?: number
  ): Promise<boolean>;
}

export interface RiskHistoryPage {
  items: RiskHistoryEntry[];
  nextCursor?: string;
  scannedCount: number;
  truncated: boolean;
}

export interface RiskRepo {
  append(entry: RiskHistoryEntry, ttlEpochSeconds: number): Promise<void>;
  listByJourney(
    journeyId: string,
    limit?: number,
    nowEpochSeconds?: number
  ): Promise<RiskHistoryEntry[]>;
  listAcceptedByJourneyPage?(
    journeyId: string,
    options: {
      limit: number;
      nowEpochSeconds?: number;
      cursor?: string;
      maxRawPages?: number;
      pageSize?: number;
    }
  ): Promise<RiskHistoryPage>;
}

export interface AckRepo {
  get(journeyId: string): Promise<AckRecord | null>;
  putAck(params: {
    journeyId: string;
    ackedLevel: RiskLevel;
    ackedEpisodeId?: string;
    ackedNotificationKey?: string;
    ackedAtIso: string;
  }): Promise<{ ack: AckRecord; updated: boolean; reason?: string }>;
}

export interface NotificationRepo {
  claim(record: NotificationRecord): Promise<boolean>;
  markSent(journeyId: string, level: RiskLevel, episode: string, sentAtIso: string): Promise<void>;
  markFailed(journeyId: string, level: RiskLevel, episode: string, retryCount: number): Promise<void>;
  markAcked(journeyId: string, level: RiskLevel, episode: string, ackedAtIso: string): Promise<void>;
  listByJourney(journeyId: string): Promise<NotificationRecord[]>;
  listPageByJourney(
    journeyId: string,
    limit?: number,
    cursor?: string
  ): Promise<{ items: NotificationRecord[]; nextCursor?: string }>;
  listPendingOutboxPage(
    nowUtcIso: string,
    limit?: number,
    cursor?: string
  ): Promise<{ items: NotificationRecord[]; nextCursor?: string }>;
  claimOutboxForDelivery(params: {
    journeyId: string;
    outboxKey: string;
    claimToken: string;
    nowUtcIso: string;
    claimExpiresAtUtc: string;
  }): Promise<boolean>;
  completeOutboxDelivery(params: {
    journeyId: string;
    outboxKey: string;
    claimToken: string;
    nowUtcIso: string;
    outcome: 'SENT' | 'SUPPRESSED';
    suppressedReason?: string;
    telegramMessageId?: number;
  }): Promise<boolean>;
  failOutboxDelivery(params: {
    journeyId: string;
    outboxKey: string;
    claimToken: string;
    nowUtcIso: string;
    nextAttemptAtUtc: string;
    retryCount: number;
    maxAttempts: number;
    errorMessage: string;
  }): Promise<'FAILED' | 'PERMANENT_FAILED' | 'CLAIM_LOST'>;
  saveDashboardNotification(record: DashboardNotificationRecord): Promise<boolean>;
  listDashboardNotifications(
    journeyId: string,
    limit?: number,
    cursor?: string
  ): Promise<{ items: DashboardNotificationRecord[]; nextCursor?: string }>;
}

export interface BudgetRepo {
  get(cycleKey: string, limit?: number, reserveFloor?: number): Promise<BudgetState>;
  tryConsume(
    cycleKey: string,
    limit: number,
    reserveFloor: number,
    options?: {
      requireSynced?: boolean;
      rejectIfProofCampaignOpen?: boolean;
      campaignKey?: string;
    }
  ): Promise<{
    allowed: boolean;
    reason?: string;
    state: BudgetState;
  }>;
  isProofCampaignOpen?(campaignKey?: string): Promise<boolean>;
  syncFromProvider(params: {
    cycleKey: string;
    used: number;
    limit: number;
    reserveFloor?: number;
    syncedAtIso: string;
  }): Promise<{
    updated: boolean;
    reason?: string;
    state: BudgetState;
  }>;
}

export interface WatchdogRepo {
  getState(): Promise<WatchdogState>;
  recordTickReceived(atIso: string): Promise<void>;
  recordWorkerHeartbeat(atIso: string, activeDueCount?: number): Promise<void>;
  recordTickSuccess(atIso: string, activeDueCount?: number): Promise<void>;
  recordTickError(atIso: string, errorMessage: string): Promise<void>;
}

export interface TickDedupeRepo {
  hasProcessedTick(journeyId: string, tickId: string): Promise<boolean>;
  markTickProcessed(
    journeyId: string,
    tickId: string,
    scheduledAtIso: string,
    ttlEpochSeconds: number
  ): Promise<boolean>;
}

export interface TelegramBindingRecord {
  codeHash: string;
  journeyId: string;
  status: 'ACTIVE' | 'CONSUMED' | 'REVOKED';
  createdAt: string;
  expiresAt: string;
  consumedAt?: string;
  revokedAt?: string;
}

export type TelegramBindingConsumeResult =
  | {
      status: 'BOUND';
      journeyId: string;
      journey?: Journey;
      alreadyBoundToSameChat?: boolean;
    }
  | {
      status:
        | 'INVALID'
        | 'EXPIRED'
        | 'ALREADY_USED'
        | 'REVOKED'
        | 'CONCURRENT_CONFLICT'
        | 'JOURNEY_NOT_FOUND'
        | 'JOURNEY_ALREADY_BOUND'
        | 'JOURNEY_NOT_ACTIVE';
    };

export type TelegramUpdateStatus =
  | 'PROCESSING'
  | 'PENDING_CONFIRMATION'
  | 'DONE'
  | 'FAILED_RETRYABLE'
  | 'FAILED_TERMINAL';

export type TelegramUpdateClaimResult =
  | {
      status: 'CLAIMED';
      attempts: number;
      maxAttempts: number;
      pendingConfirmationCount?: number;
      pendingSinceUtc?: string;
      resumedFromPendingConfirmation?: boolean;
    }
  | { status: 'ALREADY_DONE' | 'ALREADY_TERMINAL' | 'CONTENDED' };

export interface TelegramPollerLease {
  ownerId: string;
  claimToken: string;
  acquiredAt: string;
  leaseExpiresAt: string;
  updatedAt: string;
}

export interface TelegramPollerFencing {
  ownerId: string;
  claimToken: string;
  nowUtcIso: string;
}

export interface TelegramRepo {
  createBindingCode(params: {
    codeHash: string;
    journeyId: string;
    createdAtIso: string;
    expiresAtIso: string;
    ttlEpochSeconds: number;
  }): Promise<void>;
  bindChatWithCode(params: {
    codeHash: string;
    chatId: string;
    nowUtcIso: string;
  }): Promise<TelegramBindingConsumeResult>;
  consumeBindingCode(params: {
    codeHash: string;
    nowUtcIso: string;
  }): Promise<TelegramBindingConsumeResult>;
  invalidateBindingCode(codeHash: string, revokedAtIso: string): Promise<boolean>;
  linkChatJourney(chatId: string, journeyId: string, linkedAtIso: string): Promise<void>;
  listJourneyIdsForChat(chatId: string): Promise<string[]>;
  getPollOffset(): Promise<number>;
  setPollOffset(
    nextOffset: number,
    updatedAtIso: string,
    fencing?: TelegramPollerFencing
  ): Promise<void>;
  claimUpdateDedupe(updateId: number, ttlEpochSeconds: number): Promise<boolean>;
  claimUpdateForProcessing(params: {
    updateId: number;
    claimToken: string;
    nowUtcIso: string;
    claimExpiresAtUtc: string;
    ttlEpochSeconds: number;
    maxAttempts?: number;
  }): Promise<TelegramUpdateClaimResult>;
  completeUpdateProcessing(params: {
    updateId: number;
    claimToken: string;
    nowUtcIso: string;
    outcome: 'DONE' | 'FAILED_RETRYABLE' | 'FAILED_TERMINAL' | 'PENDING_CONFIRMATION';
    ttlEpochSeconds?: number;
    nextAttemptAtUtc?: string;
    pendingSinceUtc?: string;
    errorMessage?: string;
    fencing?: TelegramPollerFencing;
  }): Promise<boolean>;
  getPollerLease(): Promise<TelegramPollerLease | null>;
  claimPollerLease(params: {
    ownerId: string;
    claimToken: string;
    nowUtcIso: string;
    leaseExpiresAtUtc: string;
  }): Promise<boolean>;
  renewPollerLease(params: {
    ownerId: string;
    claimToken: string;
    nowUtcIso: string;
    leaseExpiresAtUtc: string;
  }): Promise<boolean>;
  releasePollerLease(params: {
    ownerId: string;
    claimToken: string;
  }): Promise<boolean>;
}

// --- Phase B2a: Alternatives Core Types (Additive Only) ---

export type AlternativesAvailability =
  | 'OK'
  | 'NO_DESTINATION'
  | 'NOT_ELIGIBLE'
  | 'NO_TRAINS_FOUND'
  | 'NO_FEASIBLE_OPTIONS'
  | 'BUDGET_PROTECTED'
  | 'UPSTREAM_UNAVAILABLE';

export type AlternativeReasonCode =
  | 'MARGIN_SAFE'
  | 'MARGIN_WATCH'
  | 'MARGIN_TIGHT'
  | 'MARGIN_ONLY_WITHOUT_BUFFER'
  | 'DEPARTURE_PREDICTED'
  | 'DEPARTURE_DERIVED'
  | 'DEPARTURE_SCHEDULE_ONLY'
  | 'DEPARTURE_OBSERVED'
  | 'ARRIVAL_AT_DESTINATION_UNKNOWN'
  | 'RETROSPECTIVE_RECORDED';

export interface AlternativeCandidate {
  trainNumber: string;
  trainName?: string;
  departureAt: string; // ISO-8601 with +05:30, departure from interchange
  departureProvenance: Provenance;
  arrivalAtDestination?: string; // ISO-8601 with +05:30
  arrivalProvenance?: Provenance;
  fromStation: string;
  toStation: string;
  boardingDate: string; // actual interchange departure day in IST (YYYY-MM-DD)
  dataLabel: DataLabel;
  departed?: boolean;
  cancelled?: boolean;
}

export interface RankedAlternative extends AlternativeOption {
  rank: number; // 1-based
  arrivalProvenance?: Provenance;
  bufferMinutes: number; // total uncertainty buffer used
  pessimisticMarginMinutes: number;
  reasons: AlternativeReasonCode[];
  explanation: { en: string; hinglish: string };
}

export type AlternativesBasisWarning = 'TRAIN_A_ARRIVAL_UNKNOWN' | 'TRAIN_A_ALREADY_ARRIVED';

export interface AlternativesBasis {
  fromStation: string;
  toStation: string;
  boardingDate: string; // IST YYYY-MM-DD of anchorAt
  anchor: 'ETA_A' | 'NOW';
  anchorAt: string; // max(now, etaA) or now
  anchorProvenance: Provenance | null;
  requiredTransferMinutes: number;
  anchorBufferMinutes: number;
  horizonBufferMinutes: number;
  earliestFeasibleDepartureAt: string; // anchorAt + requiredTransferMinutes
  horizonUntil: string;
  warnings: AlternativesBasisWarning[];
}

export interface AlternativesCounts {
  candidates: number;
  listed: number;
  truncated?: number;
  departedOrCancelled: number;
  infeasible: number;
  invalid: number;
  excluded: number;
}

export interface AlternativesResponse {
  journeyId: string;
  availability: AlternativesAvailability;
  reasonCode: string | null;
  message: { en: string; hinglish: string };
  dataLabel: DataLabel | null;
  retrospective: boolean;
  evaluatedAt: string; // injected "now" used (ISO +05:30)
  fetchedAt: string | null;
  cachedAt: string | null; // backward-compatible alias of fetchedAt
  cacheAgeSeconds: number | null;
  partialCoverage?: boolean;
  unsearchedDates?: string[];
  refreshCooldownActive?: boolean;
  basis: AlternativesBasis | null;
  counts: AlternativesCounts | null;
  alternatives: RankedAlternative[];
  seatDisclaimer: string;
}

export interface AlternativesCacheStats {
  rawTrainCount: number;
  notRunningCount: number;
  unknownStatusCount: number;
  timingUnavailableCount: number;
}

export interface AlternativesCacheEntry {
  cacheKey: string;
  dataLabel: DataLabel;
  fromStation: string;
  toStation: string;
  boardingDate: string;
  variant: string;
  candidates: AlternativeCandidate[];
  stats?: AlternativesCacheStats;
  fetchedAt: string; // IST ISO-8601
  expiresAtEpochSeconds: number;
  ttlEpochSeconds: number;
  partialCoverage?: boolean;
  unsearchedDates?: string[];
}

export interface AlternativesCooldownClaimResult {
  acquired: boolean;
  reason: 'ACQUIRED' | 'COOLDOWN_ACTIVE' | 'IN_FLIGHT_CONFLICT';
  nextAllowedRefreshAt?: string;
}

export interface AlternativesCacheRepo {
  get(
    cacheKey: string,
    nowEpochSeconds?: number
  ): Promise<AlternativesCacheEntry | null>;
  put(
    entry: AlternativesCacheEntry,
    nowEpochSeconds?: number
  ): Promise<boolean>;
  tryClaimRefresh(params: {
    claimKey: string;
    claimToken: string;
    nowUtcIso: string;
    claimExpiresAtUtc: string;
    minCooldownSeconds: number;
  }): Promise<AlternativesCooldownClaimResult>;
  completeRefreshClaim(params: {
    claimKey: string;
    claimToken: string;
    nowUtcIso: string;
    nextAllowedRefreshAtUtc: string;
    ttlEpochSeconds: number;
  }): Promise<boolean>;
  releaseRefreshClaim(params: {
    claimKey: string;
    claimToken: string;
  }): Promise<boolean>;
}

export const B4_PROOF_MAX_CAP = 40;

export type ProofCampaignStatus = 'OPEN' | 'CLOSED';
export type ProofRequestCategory = 'monitoring' | 'alternatives' | 'preflight' | 'other';

export interface ProofCampaignRecord {
  campaignKey: string;
  runId: string;
  status: ProofCampaignStatus;
  cap: number;
  usedAttempts: number;
  cycleKey: string;
  baselineMonthlyUsed: number;
  budgetLimit: number;
  reserveFloor: number;
  byPath: Partial<Record<ProofRequestCategory, number>>;
  lastCategory?: ProofRequestCategory;
  startedAtUtc: string;
  endedAtUtc?: string;
  updatedAtUtc: string;
  endReason?: string;
}

export interface ProofCampaignMetadataFile {
  campaignKey: string;
  runId: string;
  status: ProofCampaignStatus;
  cap: number;
  cycleKey: string;
  baselineMonthlyUsed: number;
  tableName: string;
  startedAtUtc: string;
  endedAtUtc?: string;
  endReason?: string;
}

export interface ProofCampaignRepo {
  get(campaignKey?: string): Promise<ProofCampaignRecord | null>;
  begin(params: {
    campaignKey?: string;
    runId: string;
    cap: number;
    cycleKey: string;
    budgetLimit: number;
    reserveFloor: number;
    nowUtcIso: string;
  }): Promise<{ campaign: ProofCampaignRecord; budgetState: BudgetState }>;
  end(params: {
    campaignKey?: string;
    runId?: string;
    nowUtcIso: string;
    endReason?: string;
  }): Promise<ProofCampaignRecord | null>;
  tryConsumeWithBudget(params: {
    campaignKey?: string;
    expectedRunId?: string;
    cycleKey: string;
    limit: number;
    reserveFloor: number;
    category: ProofRequestCategory;
    nowUtcIso: string;
  }): Promise<{
    allowed: boolean;
    reason?: string;
    budgetState: BudgetState;
    campaign: ProofCampaignRecord | null;
  }>;
}
