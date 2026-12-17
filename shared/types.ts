// Pure domain types and repository ports for Fog Mode.
// Must remain free of Node-only and AWS SDK imports so both backend and frontend can share it.

export type Provenance = 'observed' | 'predicted' | 'derived' | 'scheduled';
export type DataLabel = 'LIVE' | 'RECORDED' | 'SIMULATED';
export type RiskLevel = 'SAFE' | 'WATCH' | 'AT_RISK' | 'CRITICAL' | 'MISSED' | 'UNKNOWN';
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
  | 'RESOLVED_MISSED'
  | 'RESOLVED_MADE';

export interface AlertState {
  confirmedLevel: RiskLevel;
  pendingLevel?: RiskLevel;
  pendingCount: number;
  lastFreshKey: string; // `${A.sourceUpdatedAt}|${B.sourceUpdatedAt}`
  lastNotifiedLevel?: RiskLevel;
  lastNotifiedAt?: string;
  ackedLevel?: RiskLevel;
  ackedAt?: string;
  reminders: number;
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
  transferState?: TransferState;
  etaA?: TimePoint;
  etdB?: TimePoint;
  scheduledArrivalA?: string;
  scheduledDepartureB?: string;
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
  ageMinutesA?: number;
  ageMinutesB?: number;
  stale: boolean;
}

export type PolicyAction =
  | 'NONE'
  | 'NOTIFY'
  | 'NOTIFY_STALE'
  | 'REMIND_CRITICAL'
  | 'NOTIFY_RECOVERY'
  | 'CLOSE_BY_DATA';

export interface PolicyDecision {
  action: PolicyAction;
  shouldNotify: boolean;
  notifyLevel?: RiskLevel;
  episodeKey?: string;
  reason: string;
  nextState: AlertState;
  closeStatus?: JourneyStatus;
}

export type NotificationIntentStatus =
  | 'NONE'
  | 'PERSISTED_CLAIMED'
  | 'ALREADY_EXISTS'
  | 'FAILED';

export interface RiskHistoryEntry {
  journeyId: string;
  evaluatedAt: string;
  tickId?: string;
  tickScheduledAt?: string;
  evaluation: RiskEvaluation;
  decisionReason: string;
  alertDecision?: 'NONE' | 'INTENT_TRIGGERED';
  notificationIntentRequested?: boolean;
  notificationIntentStatus?: NotificationIntentStatus;
  /** External delivery status (deferred to Phase 4 Telegram delivery; always false in Phase 3.x) */
  delivered?: boolean;
  /** True ONLY when an external notification delivery is confirmed sent (always false in Phase 3.x) */
  notified: boolean;
}

export interface NotificationRecord {
  journeyId: string;
  level: RiskLevel;
  episode: string;
  status: 'CLAIMED' | 'SENT' | 'FAILED' | 'ACKED';
  channel: 'TELEGRAM' | 'DASHBOARD';
  messageText: string;
  createdAt: string;
  sentAt?: string;
  ackedAt?: string;
  retryCount: number;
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
}

export interface CommitTickEvaluationResult {
  committed: boolean;
  reason?: 'LEASE_LOST_OR_EXPIRED' | 'DUPLICATE_TICK';
  notificationClaimed: boolean;
  notificationAlreadyExists: boolean;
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

export interface RiskRepo {
  append(entry: RiskHistoryEntry, ttlEpochSeconds: number): Promise<void>;
  listByJourney(
    journeyId: string,
    limit?: number,
    nowEpochSeconds?: number
  ): Promise<RiskHistoryEntry[]>;
}

export interface NotificationRepo {
  claim(record: NotificationRecord): Promise<boolean>;
  markSent(journeyId: string, level: RiskLevel, episode: string, sentAtIso: string): Promise<void>;
  markFailed(journeyId: string, level: RiskLevel, episode: string, retryCount: number): Promise<void>;
  markAcked(journeyId: string, level: RiskLevel, episode: string, ackedAtIso: string): Promise<void>;
  listByJourney(journeyId: string): Promise<NotificationRecord[]>;
}

export interface BudgetRepo {
  get(cycleKey: string, limit?: number, reserveFloor?: number): Promise<BudgetState>;
  tryConsume(
    cycleKey: string,
    limit: number,
    reserveFloor: number,
    options?: { requireSynced?: boolean }
  ): Promise<{
    allowed: boolean;
    state: BudgetState;
  }>;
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
