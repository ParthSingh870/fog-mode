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
  reportedDelayMinutes?: number;
  cancelled?: boolean;
  terminated?: boolean;
}

export interface TrainSnapshot {
  trainNumber: string;
  trainName?: string;
  startDate: string; // YYYY-MM-DD
  calls: StationCall[];
  sourceUpdatedAt: string; // ISO-8601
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
  telegramChatId?: string;
  status: JourneyStatus;
  nextCheckAt: string; // ISO-8601
  leaseOwner?: string;
  leaseToken?: string;
  leaseExpiresAt?: string;
  alertState: AlertState;
  lastRisk?: RiskEvaluation;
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
  | 'API_BUDGET_PROTECTED';

export interface RiskEvaluation {
  level: RiskLevel;
  etaA?: TimePoint;
  etdB?: TimePoint;
  scheduledArrivalA?: string;
  scheduledDepartureB?: string;
  availableMinutes?: number;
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

export interface RiskHistoryEntry {
  journeyId: string;
  evaluatedAt: string;
  evaluation: RiskEvaluation;
  decisionReason: string;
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

export interface BudgetState {
  cycleKey: string; // e.g. 2026-12-14 (provider billing/reset cycle start)
  used: number;
  limit: number;
  reserveFloor: number;
  effectiveLimit: number;
  remaining: number;
}

export interface HealthStatus {
  ok: boolean;
  profile: 'demo' | 'aws-local';
  tickLastProcessedAt?: string;
  monitorStalled: boolean;
  queueDepth?: number;
  apiBudgetUsed: number;
  apiBudgetLimit: number;
  apiBudgetRemaining: number;
}

// --- Repository Ports (implemented by InMemoryRepo and DynamoRepo) ---

export interface JourneyRepo {
  create(journey: Journey): Promise<void>;
  getById(journeyId: string): Promise<Journey | null>;
  listDue(nowIso: string, limit?: number): Promise<Journey[]>;
  claimLease(
    journeyId: string,
    owner: string,
    nowIso: string,
    leaseUntilIso: string
  ): Promise<string | null>;
  updateAfterEvaluation(
    journeyId: string,
    updates: {
      leaseToken: string;
      nowIso: string;
      alertState: AlertState;
      lastRisk: RiskEvaluation;
      nextCheckAt: string;
      status?: JourneyStatus;
      updatedAt: string;
    }
  ): Promise<boolean>;
  acknowledge(journeyId: string, level: RiskLevel, ackedAtIso: string): Promise<Journey | null>;
  stop(journeyId: string, stoppedAtIso: string): Promise<Journey | null>;
  bindTelegram(journeyId: string, chatId: string, updatedAtIso: string): Promise<Journey | null>;
}

export interface SnapshotRepo {
  get(
    trainNumber: string,
    startDate: string,
    label?: DataLabel,
    nowEpochSeconds?: number
  ): Promise<TrainSnapshot | null>;
  put(snapshot: TrainSnapshot, ttlEpochSeconds: number): Promise<boolean>;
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
  tryConsume(cycleKey: string, limit: number, reserveFloor: number): Promise<{
    allowed: boolean;
    state: BudgetState;
  }>;
}
