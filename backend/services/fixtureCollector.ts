import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  addDaysYmdUtc,
  formatIstIsoFromMs,
  parseStrictIso,
} from '../../shared/engine';
import { ENGINE_CONFIG } from '../../shared/engine/config';
import {
  DEFAULT_BUDGET_LIMIT,
  DEFAULT_RESERVE_FLOOR,
  type BudgetRepo,
  type BudgetState,
  type ProofCampaignRepo,
  type TrainSnapshot,
} from '../../shared/types';
import { resolveBudgetCycleKey } from '../repositories/timeUtils';
import { resolveIstDate } from './liveSmoke';
import { normaliseRailRadarResponse, toIstIso } from './normaliser';
import { DEFAULT_B4_CAMPAIGN_KEY, readProofMetadataFile } from './proofCampaign';
import { isValidNonPlaceholderApiKey } from './providerFactory';

export const ABSOLUTE_MAX_COLLECTOR_REQUESTS = 40;
export const DEFAULT_COLLECTOR_TARGET_PAIRS = 20;
export const DEFAULT_COLLECTOR_LOOKBACK_DAYS = 28;
export const DEFAULT_MIN_REQUEST_INTERVAL_MS = 2200; // <= 27 req/min, safely under RailRadar 30/min limit

const DATE_YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
const TRAIN_NUM_RE = /^\d{3,10}$/;
const STATION_CODE_RE = /^[A-Z0-9]{2,10}$/;

export function isValidCalendarYmd(ymd: string): boolean {
  if (!DATE_YMD_RE.test(ymd)) return false;
  const [y, m, d] = ymd.split('-').map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

export const CollectorOptionsSchema = z.object({
  trainANumber: z.string().trim().regex(TRAIN_NUM_RE, 'Invalid trainA').default('12367'),
  trainBNumber: z.string().trim().regex(TRAIN_NUM_RE, 'Invalid trainB').default('20801'),
  interchangeStation: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9]{2,10}$/, 'Invalid interchange station')
    .transform((s) => s.toUpperCase())
    .default('PNBE'),
  trainADayOffset: z.number().int().min(0).max(5).default(0),
  trainBDayOffset: z.number().int().min(0).max(5).default(0),
  trainAOperatingDays: z.array(z.number().int().min(0).max(6)).optional(),
  trainBOperatingDays: z.array(z.number().int().min(0).max(6)).optional(),
  targetPairs: z.number().int().min(1).max(25).default(DEFAULT_COLLECTOR_TARGET_PAIRS),
  maxRequests: z
    .number()
    .int()
    .min(1, 'max-requests must be >= 1')
    .max(
      ABSOLUTE_MAX_COLLECTOR_REQUESTS,
      `max-requests cannot exceed ${ABSOLUTE_MAX_COLLECTOR_REQUESTS}`
    )
    .default(2),
  campaignCap: z
    .number()
    .int()
    .min(1)
    .max(ABSOLUTE_MAX_COLLECTOR_REQUESTS)
    .default(ABSOLUTE_MAX_COLLECTOR_REQUESTS),
  dates: z.array(z.string().trim().refine(isValidCalendarYmd, 'Invalid date')).optional(),
  lookbackDays: z.number().int().min(1).max(45).default(DEFAULT_COLLECTOR_LOOKBACK_DAYS),
  confirm: z.boolean().default(false),
  minIntervalMs: z.number().int().min(0).max(15000).default(DEFAULT_MIN_REQUEST_INTERVAL_MS),
  timeoutMs: z.number().int().min(100).max(30000).default(8000),
});

export type CollectorOptions = z.infer<typeof CollectorOptionsSchema>;

export class CollectorPreconditionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CollectorPreconditionError';
  }
}

export function parseCollectorArgs(argv: string[]): CollectorOptions {
  const raw: Record<string, unknown> = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--trainA' && next !== undefined) {
      raw.trainANumber = next.trim();
      i++;
    } else if (arg === '--trainB' && next !== undefined) {
      raw.trainBNumber = next.trim();
      i++;
    } else if (arg === '--station' && next !== undefined) {
      raw.interchangeStation = next.trim();
      i++;
    } else if (arg === '--day-offset-a' && next !== undefined) {
      raw.trainADayOffset = Number(next);
      i++;
    } else if (arg === '--day-offset-b' && next !== undefined) {
      raw.trainBDayOffset = Number(next);
      i++;
    } else if (arg === '--target-pairs' && next !== undefined) {
      raw.targetPairs = Number(next);
      i++;
    } else if (arg === '--max-requests' && next !== undefined) {
      raw.maxRequests = Number(next);
      i++;
    } else if (arg === '--campaign-cap' && next !== undefined) {
      raw.campaignCap = Number(next);
      i++;
    } else if (arg === '--lookback-days' && next !== undefined) {
      raw.lookbackDays = Number(next);
      i++;
    } else if (arg === '--dates' && next !== undefined) {
      raw.dates = next
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      i++;
    } else if (arg === '--min-interval-ms' && next !== undefined) {
      raw.minIntervalMs = Number(next);
      i++;
    } else if (arg === '--confirm') {
      raw.confirm = true;
    }
  }

  return CollectorOptionsSchema.parse(raw);
}

/**
 * Generates candidate completed IST calendar dates for interchange queries
 * from `yesterday` backwards (`lookbackDays` entries). Never includes today by default
 * so in-progress journeys are not treated as completed ground truth.
 */
export function buildDefaultCandidateDates(todayIstYmd: string, lookbackDays: number): string[] {
  const out: string[] = [];
  for (let offset = 1; offset <= lookbackDays; offset++) {
    out.push(addDaysYmdUtc(todayIstYmd, -offset));
  }
  return out;
}

export function getWeekdayUtcFromYmd(ymd: string): number {
  const [y, m, d] = ymd.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

export function resolveSafePrivateFixturePath(
  privateDir: string,
  trainNumber: string,
  startDate: string
): string {
  if (!TRAIN_NUM_RE.test(trainNumber) || !isValidCalendarYmd(startDate)) {
    throw new Error(`Invalid private fixture key: ${trainNumber}_${startDate}`);
  }
  const base = path.resolve(privateDir);
  const candidate = path.resolve(base, `${trainNumber}_${startDate}.json`);
  if (!candidate.startsWith(`${base}${path.sep}`)) {
    throw new Error('Private fixture path escaped directory boundary');
  }
  return candidate;
}

export interface TrainGroundTruthCheck {
  valid: boolean;
  reason?:
    | 'INVALID_SCHEMA_OR_IDENTITY'
    | 'MISSING_INTERCHANGE_STOP'
    | 'TRAIN_CANCELLED_OR_TERMINATED'
    | 'INTERCHANGE_DATE_MISMATCH'
    | 'MISSING_OBSERVED_TIMESTAMP'
    | 'INVALID_OBSERVED_TIMESTAMP'
    | 'FUTURE_OBSERVED_TIMESTAMP'
    | 'MISSING_SCHEDULED_TIMESTAMP';
  observedAt?: string;
  scheduledAt?: string;
  haltCount: number;
  observedStopsBeforeOrAtInterchange: number;
  replayReady: boolean;
}

/**
 * Validates that a normalized snapshot represents a completed historical run at `interchangeStation`
 * with confirmed `observed` timing, exact `(trainNumber, startDate)` identity, and aligned calendar date.
 * Never fabricates missing timestamps.
 */
export function validateCompletedHistoricalTrain(params: {
  snapshot: TrainSnapshot;
  expectedTrainNumber: string;
  expectedStartDate: string;
  expectedInterchangeDate: string;
  interchangeStation: string;
  role: 'A_ARRIVAL' | 'B_DEPARTURE';
  nowIso: string;
}): TrainGroundTruthCheck {
  const { snapshot, expectedTrainNumber, expectedStartDate, expectedInterchangeDate, role } = params;
  const station = params.interchangeStation.trim().toUpperCase();

  if (
    snapshot.trainNumber.trim() !== expectedTrainNumber.trim() ||
    snapshot.startDate.trim() !== expectedStartDate.trim() ||
    snapshot.calls.length === 0
  ) {
    return {
      valid: false,
      reason: 'INVALID_SCHEMA_OR_IDENTITY',
      haltCount: snapshot.calls.length,
      observedStopsBeforeOrAtInterchange: 0,
      replayReady: false,
    };
  }

  const idx = snapshot.calls.findIndex((c) => c.stationCode === station);
  if (idx === -1) {
    return {
      valid: false,
      reason: 'MISSING_INTERCHANGE_STOP',
      haltCount: snapshot.calls.length,
      observedStopsBeforeOrAtInterchange: 0,
      replayReady: false,
    };
  }

  const call = snapshot.calls[idx]!;
  if (call.cancelled || (role === 'B_DEPARTURE' && call.terminated)) {
    return {
      valid: false,
      reason: 'TRAIN_CANCELLED_OR_TERMINATED',
      haltCount: snapshot.calls.length,
      observedStopsBeforeOrAtInterchange: 0,
      replayReady: false,
    };
  }

  const scheduledRaw = role === 'A_ARRIVAL' ? call.scheduledArrival : call.scheduledDeparture;
  const parsedSched = scheduledRaw ? parseStrictIso(scheduledRaw) : null;
  if (!parsedSched) {
    return {
      valid: false,
      reason: 'MISSING_SCHEDULED_TIMESTAMP',
      haltCount: snapshot.calls.length,
      observedStopsBeforeOrAtInterchange: 0,
      replayReady: false,
    };
  }

  // Scheduled stop calendar date in IST must match the requested interchange calendar date!
  if (parsedSched.istDate !== expectedInterchangeDate) {
    return {
      valid: false,
      reason: 'INTERCHANGE_DATE_MISMATCH',
      scheduledAt: formatIstIsoFromMs(parsedSched.ms),
      haltCount: snapshot.calls.length,
      observedStopsBeforeOrAtInterchange: 0,
      replayReady: false,
    };
  }

  const timePoint = role === 'A_ARRIVAL' ? call.arrival : call.departure;
  if (!timePoint || timePoint.provenance !== 'observed') {
    return {
      valid: false,
      reason: 'MISSING_OBSERVED_TIMESTAMP',
      scheduledAt: formatIstIsoFromMs(parsedSched.ms),
      haltCount: snapshot.calls.length,
      observedStopsBeforeOrAtInterchange: 0,
      replayReady: false,
    };
  }

  const parsedObs = parseStrictIso(timePoint.at);
  const parsedNow = parseStrictIso(toIstIso(params.nowIso));
  if (!parsedObs || !parsedNow) {
    return {
      valid: false,
      reason: 'INVALID_OBSERVED_TIMESTAMP',
      scheduledAt: formatIstIsoFromMs(parsedSched.ms),
      haltCount: snapshot.calls.length,
      observedStopsBeforeOrAtInterchange: 0,
      replayReady: false,
    };
  }

  const maxSkewMs = ENGINE_CONFIG.maxFutureClockSkewMinutes * 60_000;
  if (parsedObs.ms > parsedNow.ms + maxSkewMs) {
    return {
      valid: false,
      reason: 'FUTURE_OBSERVED_TIMESTAMP',
      observedAt: formatIstIsoFromMs(parsedObs.ms),
      scheduledAt: formatIstIsoFromMs(parsedSched.ms),
      haltCount: snapshot.calls.length,
      observedStopsBeforeOrAtInterchange: 0,
      replayReady: false,
    };
  }

  let observedStops = 0;
  for (let i = 0; i <= idx; i++) {
    const c = snapshot.calls[i]!;
    if (c.arrival?.provenance === 'observed' || c.departure?.provenance === 'observed') {
      observedStops += 1;
    }
  }

  return {
    valid: true,
    observedAt: formatIstIsoFromMs(parsedObs.ms),
    scheduledAt: formatIstIsoFromMs(parsedSched.ms),
    haltCount: snapshot.calls.length,
    observedStopsBeforeOrAtInterchange: observedStops,
    replayReady: role === 'A_ARRIVAL' ? observedStops >= 2 : observedStops >= 1,
  };
}

export type ManifestPairStatus =
  | 'COMPLETE'
  | 'PARTIAL_A_ONLY'
  | 'EXCLUDED_INVALID'
  | 'EXCLUDED_INCOMPLETE'
  | 'EXCLUDED_OPERATING_DAY'
  | 'EXCLUDED_HTTP_ERROR'
  | 'ABORTED';

export interface ManifestPairEntry {
  pairKey: string; // e.g. 12367_20801_PNBE_2026-12-10
  interchangeDate: string;
  interchangeStation: string;
  trainANumber: string;
  trainAStartDate: string;
  trainAFile?: string;
  trainAValid?: boolean;
  trainAReason?: string;
  trainAObservedArrival?: string;
  trainAScheduledArrival?: string;
  trainBNumber: string;
  trainBStartDate: string;
  trainBFile?: string;
  trainBValid?: boolean;
  trainBReason?: string;
  trainBObservedDeparture?: string;
  trainBScheduledDeparture?: string;
  observedGapSeconds?: number;
  replayReady?: boolean;
  status: ManifestPairStatus;
  updatedAt: string;
}

export interface FixturesManifest {
  schemaVersion: 1;
  campaignKey: string;
  updatedAt: string;
  campaignHttpAttemptsUsed: number;
  campaignCap: number;
  failedTrainKeys: string[]; // `${trainNumber}#${startDate}` already queried and unusable/not-running
  pairs: Record<string, ManifestPairEntry>;
}

const ManifestSchema = z.object({
  schemaVersion: z.literal(1),
  campaignKey: z.string(),
  updatedAt: z.string(),
  campaignHttpAttemptsUsed: z.number().int().min(0),
  campaignCap: z.number().int().min(1),
  failedTrainKeys: z.array(z.string()).default([]),
  pairs: z.record(z.string(), z.unknown()).default({}),
});

export interface CaptureLedgerEvent {
  at: string;
  campaignKey: string;
  action: 'REUSE_FILE' | 'HTTP_ATTEMPT' | 'ABORT';
  trainNumber?: string;
  startDate?: string;
  interchangeDate?: string;
  outcome: string;
  httpStatus?: number;
  upstreamConsumed?: boolean;
}

function loadManifest(
  manifestPath: string,
  campaignKey: string,
  campaignCap: number,
  nowIso: string
): FixturesManifest {
  if (!existsSync(manifestPath)) {
    return {
      schemaVersion: 1,
      campaignKey,
      updatedAt: nowIso,
      campaignHttpAttemptsUsed: 0,
      campaignCap,
      failedTrainKeys: [],
      pairs: {},
    };
  }
  const raw = JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown;
  const parsed = ManifestSchema.parse(raw);
  return {
    schemaVersion: 1,
    campaignKey: parsed.campaignKey,
    updatedAt: parsed.updatedAt,
    campaignHttpAttemptsUsed: parsed.campaignHttpAttemptsUsed,
    campaignCap: Math.min(parsed.campaignCap, campaignCap),
    failedTrainKeys: parsed.failedTrainKeys,
    pairs: parsed.pairs as Record<string, ManifestPairEntry>,
  };
}

function atomicWriteJson(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  renameSync(tmpPath, filePath);
}

function tryInspectExistingTrainFile(params: {
  privateDir: string;
  trainNumber: string;
  startDate: string;
  expectedInterchangeDate: string;
  interchangeStation: string;
  role: 'A_ARRIVAL' | 'B_DEPARTURE';
  nowIso: string;
}): {
  exists: boolean;
  fileName: string;
  check?: TrainGroundTruthCheck;
  parseError?: boolean;
} {
  const filePath = resolveSafePrivateFixturePath(
    params.privateDir,
    params.trainNumber,
    params.startDate
  );
  const fileName = path.basename(filePath);
  if (!existsSync(filePath)) {
    return { exists: false, fileName };
  }
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
    const snap = normaliseRailRadarResponse(raw, {
      label: 'RECORDED',
      source: 'recorded',
      fetchedAt: params.nowIso,
    });
    const check = validateCompletedHistoricalTrain({
      snapshot: snap,
      expectedTrainNumber: params.trainNumber,
      expectedStartDate: params.startDate,
      expectedInterchangeDate: params.expectedInterchangeDate,
      interchangeStation: params.interchangeStation,
      role: params.role,
      nowIso: params.nowIso,
    });
    return { exists: true, fileName, check };
  } catch {
    return { exists: true, fileName, parseError: true };
  }
}

class CollectorCappedBudgetRepo implements BudgetRepo {
  public attemptsReserved = 0;

  constructor(
    private readonly inner: BudgetRepo,
    private readonly maxAttempts: number,
    private readonly proofCampaignRepo?: ProofCampaignRepo,
    private readonly proofMetadataPath?: string | null
  ) {}

  get(cycleKey: string, limit?: number, reserveFloor?: number): Promise<BudgetState> {
    return this.inner.get(cycleKey, limit, reserveFloor);
  }

  async tryConsume(
    cycleKey: string,
    limit: number,
    reserveFloor: number,
    options?: {
      requireSynced?: boolean;
      rejectIfProofCampaignOpen?: boolean;
      campaignKey?: string;
    }
  ): Promise<{ allowed: boolean; reason?: string; state: BudgetState }> {
    if (this.attemptsReserved >= this.maxAttempts) {
      const state = await this.inner.get(cycleKey, limit, reserveFloor);
      return { allowed: false, state };
    }
    if (this.proofCampaignRepo) {
      const campaign = await this.proofCampaignRepo.get(DEFAULT_B4_CAMPAIGN_KEY);
      if (campaign && campaign.status !== 'CLOSED') {
        const state = await this.inner.get(cycleKey, limit, reserveFloor);
        return { allowed: false, reason: 'PROOF_CAMPAIGN_ACTIVE', state };
      }
    }
    if (typeof this.proofMetadataPath === 'string' && this.proofMetadataPath.length > 0) {
      const meta = readProofMetadataFile(this.proofMetadataPath);
      if (
        meta.status === 'INVALID' ||
        (meta.status === 'VALID' && meta.metadata.status !== 'CLOSED')
      ) {
        const state = await this.inner.get(cycleKey, limit, reserveFloor);
        return { allowed: false, reason: 'PROOF_CAMPAIGN_ACTIVE', state };
      }
    }
    const res = await this.inner.tryConsume(cycleKey, limit, reserveFloor, {
      ...options,
      rejectIfProofCampaignOpen: true,
      campaignKey: DEFAULT_B4_CAMPAIGN_KEY,
    });
    if (res.allowed) {
      this.attemptsReserved += 1;
    }
    return res;
  }

  syncFromProvider(params: {
    cycleKey: string;
    used: number;
    limit: number;
    reserveFloor?: number;
    syncedAtIso: string;
  }) {
    return this.inner.syncFromProvider(params);
  }
}

export interface CollectorDeps {
  budgetRepo: BudgetRepo;
  proofCampaignRepo?: ProofCampaignRepo;
  proofMetadataPath?: string | null;
  privateDir?: string;
  apiKey?: string;
  baseUrl?: string;
  enableLiveRailRadar?: boolean;
  resetDayOfMonth?: number;
  now?: () => Date;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
}

export interface CollectorSummary {
  dryRun: boolean;
  interchangeStation: string;
  trainANumber: string;
  trainBNumber: string;
  targetPairs: number;
  candidateDatesCount: number;
  reusedValidPairsCount: number;
  newlyCompletedPairsCount: number;
  totalCompletePairsCount: number;
  incompleteOrExcludedCount: number;
  shortfallReason?: string;
  upstreamHttpAttemptsThisRun: number;
  maxRequestsAllowedThisRun: number;
  campaignHttpAttemptsUsed: number;
  campaignCap: number;
  stoppedReason:
    | 'DRY_RUN'
    | 'TARGET_PAIRS_REACHED'
    | 'CANDIDATE_DATES_EXHAUSTED'
    | 'RUN_REQUEST_CAP_REACHED'
    | 'CAMPAIGN_CAP_REACHED'
    | 'BUDGET_PROTECTED'
    | 'PROOF_CAMPAIGN_ACTIVE'
    | 'UPSTREAM_AUTH_FAILED'
    | 'UPSTREAM_RATE_LIMITED'
    | 'UPSTREAM_ERROR_STOPPED';
  manifestPath: string;
  ledgerPath: string;
  completePairDates: Array<{
    interchangeDate: string;
    trainAStartDate: string;
    trainBStartDate: string;
    observedGapSeconds: number;
    replayReady: boolean;
  }>;
  budgetBefore: BudgetState;
  budgetAfter: BudgetState;
}

function validateHttpsOrigin(rawOrigin: string): string {
  const trimmed = rawOrigin.trim().replace(/\/+$/, '');
  const parsed = new URL(trimmed);
  const isLoopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
  if (parsed.protocol !== 'https:' && !isLoopback) {
    throw new CollectorPreconditionError('RailRadar base URL must use HTTPS.');
  }
  return trimmed;
}

/**
 * Budget-capped, idempotent, resumable historical fixture collector (Task B3).
 * Never runs live HTTP calls or writes files unless `confirm: true` AND live opt-in are set.
 * Never fabricates timestamps and never overwrites existing valid private JSON files.
 */
export async function runFixtureCollection(
  rawOptions: Partial<CollectorOptions>,
  deps: CollectorDeps
): Promise<CollectorSummary> {
  const options = CollectorOptionsSchema.parse(rawOptions);
  if (!STATION_CODE_RE.test(options.interchangeStation)) {
    throw new CollectorPreconditionError('Invalid interchangeStation code.');
  }
  const privateDir = path.resolve(
    deps.privateDir ?? path.resolve(process.cwd(), 'backend/samples/private')
  );
  const manifestPath = path.join(privateDir, 'fixtures-manifest.json');
  const ledgerPath = path.join(privateDir, 'fixtures-ledger.jsonl');

  const nowDate = deps.now ? deps.now() : new Date();
  const nowIso = toIstIso(nowDate.toISOString());
  const todayIst = resolveIstDate(nowDate);
  const resetDay = deps.resetDayOfMonth ?? Number(process.env.RAILRADAR_RESET_DAY ?? 14);
  const cycleKey = resolveBudgetCycleKey(nowIso, resetDay);
  const budgetBefore = await deps.budgetRepo.get(
    cycleKey,
    DEFAULT_BUDGET_LIMIT,
    DEFAULT_RESERVE_FLOOR
  );

  const campaignKey = `${options.trainANumber}_${options.trainBNumber}_${options.interchangeStation}`;
  const manifest = loadManifest(manifestPath, campaignKey, options.campaignCap, nowIso);
  const failedSet = new Set<string>(manifest.failedTrainKeys);

  const candidateDates =
    options.dates && options.dates.length > 0
      ? [...new Set(options.dates)]
      : buildDefaultCandidateDates(todayIst, options.lookbackDays);

  for (const d of candidateDates) {
    if (d > todayIst) {
      throw new CollectorPreconditionError(
        `Historical collection cannot query future date "${d}" (today IST is ${todayIst}).`
      );
    }
  }

  // Scan local files & manifest without network writes first
  const completePairsMap = new Map<
    string,
    {
      interchangeDate: string;
      trainAStartDate: string;
      trainBStartDate: string;
      observedGapSeconds: number;
      replayReady: boolean;
      pairEntry: ManifestPairEntry;
    }
  >();

  let reusedValidPairsCount = 0;
  let dryRunPlannedHttpCalls = 0;
  let incompleteOrExcludedCount = 0;

  for (const interchangeDate of candidateDates) {
    const startA = addDaysYmdUtc(interchangeDate, -options.trainADayOffset);
    const startB = addDaysYmdUtc(interchangeDate, -options.trainBDayOffset);
    const pairKey = `${campaignKey}_${interchangeDate}`;

    if (options.trainAOperatingDays) {
      const wdA = getWeekdayUtcFromYmd(startA);
      if (!options.trainAOperatingDays.includes(wdA)) {
        incompleteOrExcludedCount += 1;
        continue;
      }
    }
    if (options.trainBOperatingDays) {
      const wdB = getWeekdayUtcFromYmd(startB);
      if (!options.trainBOperatingDays.includes(wdB)) {
        incompleteOrExcludedCount += 1;
        continue;
      }
    }

    const inspectA = tryInspectExistingTrainFile({
      privateDir,
      trainNumber: options.trainANumber,
      startDate: startA,
      expectedInterchangeDate: interchangeDate,
      interchangeStation: options.interchangeStation,
      role: 'A_ARRIVAL',
      nowIso,
    });
    const inspectB = tryInspectExistingTrainFile({
      privateDir,
      trainNumber: options.trainBNumber,
      startDate: startB,
      expectedInterchangeDate: interchangeDate,
      interchangeStation: options.interchangeStation,
      role: 'B_DEPARTURE',
      nowIso,
    });

    if (inspectA.exists && inspectA.check?.valid && inspectB.exists && inspectB.check?.valid) {
      const gapSeconds = Math.round(
        (Date.parse(inspectB.check.observedAt!) - Date.parse(inspectA.check.observedAt!)) / 1000
      );
      const entry: ManifestPairEntry = {
        pairKey,
        interchangeDate,
        interchangeStation: options.interchangeStation,
        trainANumber: options.trainANumber,
        trainAStartDate: startA,
        trainAFile: inspectA.fileName,
        trainAValid: true,
        trainAObservedArrival: inspectA.check.observedAt,
        trainAScheduledArrival: inspectA.check.scheduledAt,
        trainBNumber: options.trainBNumber,
        trainBStartDate: startB,
        trainBFile: inspectB.fileName,
        trainBValid: true,
        trainBObservedDeparture: inspectB.check.observedAt,
        trainBScheduledDeparture: inspectB.check.scheduledAt,
        observedGapSeconds: gapSeconds,
        replayReady: inspectA.check.replayReady && inspectB.check.replayReady,
        status: 'COMPLETE',
        updatedAt: nowIso,
      };
      completePairsMap.set(interchangeDate, {
        interchangeDate,
        trainAStartDate: startA,
        trainBStartDate: startB,
        observedGapSeconds: gapSeconds,
        replayReady: Boolean(entry.replayReady),
        pairEntry: entry,
      });
      reusedValidPairsCount += 1;
      continue;
    }

    const keyA = `${options.trainANumber}#${startA}`;
    const keyB = `${options.trainBNumber}#${startB}`;
    const prevBadA = (inspectA.exists && (!inspectA.check?.valid || inspectA.parseError)) || failedSet.has(keyA);
    const prevBadB = (inspectB.exists && (!inspectB.check?.valid || inspectB.parseError)) || failedSet.has(keyB);
    if (prevBadA || prevBadB) {
      incompleteOrExcludedCount += 1;
      continue;
    }

    if (completePairsMap.size + Math.floor(dryRunPlannedHttpCalls / 2) < options.targetPairs) {
      if (!inspectA.exists) dryRunPlannedHttpCalls += 1;
      if (!inspectB.exists) dryRunPlannedHttpCalls += 1;
    }
  }

  if (!options.confirm) {
    const completeList = [...completePairsMap.values()].map((p) => ({
      interchangeDate: p.interchangeDate,
      trainAStartDate: p.trainAStartDate,
      trainBStartDate: p.trainBStartDate,
      observedGapSeconds: p.observedGapSeconds,
      replayReady: p.replayReady,
    }));
    const shortfallReason =
      completeList.length < options.targetPairs
        ? `Dry-run found ${completeList.length}/${options.targetPairs} complete pairs locally; ${dryRunPlannedHttpCalls} HTTP calls would be needed across remaining candidate dates (respecting reserve >= ${DEFAULT_RESERVE_FLOOR} and campaign cap ${options.campaignCap}).`
        : undefined;

    return {
      dryRun: true,
      interchangeStation: options.interchangeStation,
      trainANumber: options.trainANumber,
      trainBNumber: options.trainBNumber,
      targetPairs: options.targetPairs,
      candidateDatesCount: candidateDates.length,
      reusedValidPairsCount,
      newlyCompletedPairsCount: 0,
      totalCompletePairsCount: completeList.length,
      incompleteOrExcludedCount,
      ...(shortfallReason ? { shortfallReason } : {}),
      upstreamHttpAttemptsThisRun: 0,
      maxRequestsAllowedThisRun: options.maxRequests,
      campaignHttpAttemptsUsed: manifest.campaignHttpAttemptsUsed,
      campaignCap: options.campaignCap,
      stoppedReason: 'DRY_RUN',
      manifestPath,
      ledgerPath,
      completePairDates: completeList,
      budgetBefore,
      budgetAfter: budgetBefore,
    };
  }

  // Confirm live opt-in & credentials & synced reserve budget before any network/write action
  const liveEnabled =
    deps.enableLiveRailRadar ??
    process.env.FOGMODE_ENABLE_LIVE_RAILRADAR === 'true';
  if (!liveEnabled) {
    throw new CollectorPreconditionError(
      'FOGMODE_ENABLE_LIVE_RAILRADAR is not set to true. Refusing live fixture collection.'
    );
  }
  const apiKey = (deps.apiKey ?? process.env.RAILRADAR_API_KEY ?? '').trim();
  if (!isValidNonPlaceholderApiKey(apiKey)) {
    throw new CollectorPreconditionError(
      'Missing or placeholder RAILRADAR_API_KEY in environment. Refusing live fixture collection.'
    );
  }
  if (!budgetBefore.isSynced) {
    throw new CollectorPreconditionError(
      `Budget for cycle ${cycleKey} is not synchronized. Run "npm run budget:sync -- --used <N> --limit <N>" first.`
    );
  }
  if (budgetBefore.reserveFloor < DEFAULT_RESERVE_FLOOR) {
    throw new CollectorPreconditionError(
      `Reserve floor (${budgetBefore.reserveFloor}) is below mandatory minimum ${DEFAULT_RESERVE_FLOOR}.`
    );
  }
  if (budgetBefore.usableRemaining <= 0) {
    throw new CollectorPreconditionError(
      `Usable budget remaining is ${budgetBefore.usableRemaining} (reserve floor ${budgetBefore.reserveFloor} protected).`
    );
  }

  if (deps.proofCampaignRepo) {
    const activeCampaign = await deps.proofCampaignRepo.get(DEFAULT_B4_CAMPAIGN_KEY);
    if (activeCampaign && activeCampaign.status !== 'CLOSED') {
      throw new CollectorPreconditionError(
        `Refusing historical fixture collection while B4 proof campaign "${activeCampaign.runId}" is ${activeCampaign.status}.`
      );
    }
  }
  if (deps.budgetRepo.isProofCampaignOpen) {
    const campaignOpen = await deps.budgetRepo.isProofCampaignOpen(DEFAULT_B4_CAMPAIGN_KEY);
    if (campaignOpen) {
      throw new CollectorPreconditionError(
        'Refusing historical fixture collection while B4 proof campaign is OPEN.'
      );
    }
  }
  if (typeof deps.proofMetadataPath === 'string' && deps.proofMetadataPath.length > 0) {
    const meta = readProofMetadataFile(deps.proofMetadataPath);
    if (meta.status === 'INVALID') {
      throw new CollectorPreconditionError(
        `Refusing historical fixture collection: local proof metadata is invalid (${meta.error}).`
      );
    }
    if (meta.status === 'VALID' && meta.metadata.status !== 'CLOSED') {
      throw new CollectorPreconditionError(
        `Refusing historical fixture collection while local proof metadata indicates B4 campaign "${meta.metadata.runId}" is ${meta.metadata.status}.`
      );
    }
  }

  const remainingCampaignRoom = Math.max(
    0,
    options.campaignCap - manifest.campaignHttpAttemptsUsed
  );
  if (remainingCampaignRoom <= 0) {
    const completeList = [...completePairsMap.values()].map((p) => ({
      interchangeDate: p.interchangeDate,
      trainAStartDate: p.trainAStartDate,
      trainBStartDate: p.trainBStartDate,
      observedGapSeconds: p.observedGapSeconds,
      replayReady: p.replayReady,
    }));
    return {
      dryRun: false,
      interchangeStation: options.interchangeStation,
      trainANumber: options.trainANumber,
      trainBNumber: options.trainBNumber,
      targetPairs: options.targetPairs,
      candidateDatesCount: candidateDates.length,
      reusedValidPairsCount,
      newlyCompletedPairsCount: 0,
      totalCompletePairsCount: completeList.length,
      incompleteOrExcludedCount,
      shortfallReason: `Campaign cap of ${options.campaignCap} total HTTP requests already reached.`,
      upstreamHttpAttemptsThisRun: 0,
      maxRequestsAllowedThisRun: options.maxRequests,
      campaignHttpAttemptsUsed: manifest.campaignHttpAttemptsUsed,
      campaignCap: options.campaignCap,
      stoppedReason: 'CAMPAIGN_CAP_REACHED',
      manifestPath,
      ledgerPath,
      completePairDates: completeList,
      budgetBefore,
      budgetAfter: budgetBefore,
    };
  }

  mkdirSync(privateDir, { recursive: true });
  const effectiveMaxForRun = Math.min(options.maxRequests, remainingCampaignRoom);
  const cappedBudget = new CollectorCappedBudgetRepo(
    deps.budgetRepo,
    effectiveMaxForRun,
    deps.proofCampaignRepo,
    deps.proofMetadataPath
  );
  const baseUrl = validateHttpsOrigin(
    deps.baseUrl ?? process.env.RAILRADAR_BASE_URL ?? 'https://api.railradar.in/v1'
  );
  const fetchImpl = deps.fetchImpl ?? fetch;
  const sleepImpl = deps.sleepImpl ?? ((ms) => new Promise((r) => setTimeout(r, ms)));

  let lastRequestTimestampMs = 0;
  let newlyCompletedPairsCount = 0;
  let stoppedReason: CollectorSummary['stoppedReason'] = 'CANDIDATE_DATES_EXHAUSTED';

  const appendLedger = (evt: CaptureLedgerEvent) => {
    appendFileSync(ledgerPath, `${JSON.stringify(evt)}\n`, 'utf8');
  };
  const saveManifest = () => {
    manifest.updatedAt = toIstIso((deps.now ? deps.now() : new Date()).toISOString());
    manifest.failedTrainKeys = [...failedSet].sort();
    atomicWriteJson(manifestPath, manifest);
  };

  for (const p of completePairsMap.values()) {
    manifest.pairs[p.pairEntry.pairKey] = p.pairEntry;
  }
  saveManifest();

  type SingleFetchOutcome =
    | { ok: true; check: TrainGroundTruthCheck; fileName: string; fromDisk: boolean }
    | {
        ok: false;
        fatalStop?:
          | 'BUDGET_PROTECTED'
          | 'PROOF_CAMPAIGN_ACTIVE'
          | 'UPSTREAM_AUTH_FAILED'
          | 'UPSTREAM_RATE_LIMITED'
          | 'UPSTREAM_ERROR_STOPPED'
          | 'RUN_REQUEST_CAP_REACHED'
          | 'CAMPAIGN_CAP_REACHED';
        reason: string;
        fileName: string;
      };

  const fetchAndPersistTrain = async (params: {
    trainNumber: string;
    startDate: string;
    interchangeDate: string;
    role: 'A_ARRIVAL' | 'B_DEPARTURE';
  }): Promise<SingleFetchOutcome> => {
    const trainKey = `${params.trainNumber}#${params.startDate}`;
    const inspect = tryInspectExistingTrainFile({
      privateDir,
      trainNumber: params.trainNumber,
      startDate: params.startDate,
      expectedInterchangeDate: params.interchangeDate,
      interchangeStation: options.interchangeStation,
      role: params.role,
      nowIso,
    });

    if (inspect.exists) {
      if (inspect.check?.valid) {
        appendLedger({
          at: toIstIso((deps.now ? deps.now() : new Date()).toISOString()),
          campaignKey,
          action: 'REUSE_FILE',
          trainNumber: params.trainNumber,
          startDate: params.startDate,
          interchangeDate: params.interchangeDate,
          outcome: 'VALID_EXISTING_REUSED',
          upstreamConsumed: false,
        });
        return { ok: true, check: inspect.check, fileName: inspect.fileName, fromDisk: true };
      }
      failedSet.add(trainKey);
      return {
        ok: false,
        reason: inspect.parseError
          ? 'EXISTING_FILE_PARSE_OR_SCHEMA_ERROR'
          : (inspect.check?.reason ?? 'EXISTING_FILE_INCOMPLETE'),
        fileName: inspect.fileName,
      };
    }

    if (failedSet.has(trainKey)) {
      return {
        ok: false,
        reason: 'PREVIOUSLY_EXCLUDED_IN_CAMPAIGN',
        fileName: inspect.fileName,
      };
    }

    if (manifest.campaignHttpAttemptsUsed >= options.campaignCap) {
      return {
        ok: false,
        fatalStop: 'CAMPAIGN_CAP_REACHED',
        reason: 'CAMPAIGN_CAP_REACHED',
        fileName: inspect.fileName,
      };
    }
    if (cappedBudget.attemptsReserved >= options.maxRequests) {
      return {
        ok: false,
        fatalStop: 'RUN_REQUEST_CAP_REACHED',
        reason: 'RUN_REQUEST_CAP_REACHED',
        fileName: inspect.fileName,
      };
    }

    // Reserve budget atomically BEFORE waiting/calling HTTP
    const attemptReserve = await cappedBudget.tryConsume(
      cycleKey,
      budgetBefore.providerLimit,
      budgetBefore.reserveFloor,
      {
        requireSynced: true,
        rejectIfProofCampaignOpen: true,
        campaignKey: DEFAULT_B4_CAMPAIGN_KEY,
      }
    );
    if (!attemptReserve.allowed) {
      const stopKind =
        attemptReserve.reason === 'PROOF_CAMPAIGN_ACTIVE'
          ? 'PROOF_CAMPAIGN_ACTIVE'
          : cappedBudget.attemptsReserved >= effectiveMaxForRun
            ? manifest.campaignHttpAttemptsUsed >= options.campaignCap
              ? 'CAMPAIGN_CAP_REACHED'
              : 'RUN_REQUEST_CAP_REACHED'
            : 'BUDGET_PROTECTED';
      return {
        ok: false,
        fatalStop: stopKind,
        reason: stopKind,
        fileName: inspect.fileName,
      };
    }

    // Conservative pacing under 30 req/min rate limit
    const clockMs = () => (deps.now ? deps.now().getTime() : Date.now());
    if (lastRequestTimestampMs > 0 && options.minIntervalMs > 0) {
      const elapsed = clockMs() - lastRequestTimestampMs;
      if (elapsed < options.minIntervalMs) {
        await sleepImpl(options.minIntervalMs - elapsed);
      }
    }

    manifest.campaignHttpAttemptsUsed += 1;
    lastRequestTimestampMs = clockMs();

    const url = `${baseUrl}/trains/${encodeURIComponent(params.trainNumber)}/live?date=${encodeURIComponent(params.startDate)}&haltsOnly=true&geometry=false`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs);

    try {
      const response = await fetchImpl(url, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: 'application/json',
        },
        signal: controller.signal,
      });

      const attemptAt = toIstIso((deps.now ? deps.now() : new Date()).toISOString());

      if (response.status === 401 || response.status === 403) {
        appendLedger({
          at: attemptAt,
          campaignKey,
          action: 'HTTP_ATTEMPT',
          trainNumber: params.trainNumber,
          startDate: params.startDate,
          interchangeDate: params.interchangeDate,
          outcome: 'UPSTREAM_AUTH_FAILED',
          httpStatus: response.status,
          upstreamConsumed: true,
        });
        saveManifest();
        return {
          ok: false,
          fatalStop: 'UPSTREAM_AUTH_FAILED',
          reason: `HTTP_${response.status}`,
          fileName: inspect.fileName,
        };
      }

      if (response.status === 429) {
        appendLedger({
          at: attemptAt,
          campaignKey,
          action: 'HTTP_ATTEMPT',
          trainNumber: params.trainNumber,
          startDate: params.startDate,
          interchangeDate: params.interchangeDate,
          outcome: 'UPSTREAM_RATE_LIMITED',
          httpStatus: 429,
          upstreamConsumed: true,
        });
        saveManifest();
        return {
          ok: false,
          fatalStop: 'UPSTREAM_RATE_LIMITED',
          reason: 'HTTP_429',
          fileName: inspect.fileName,
        };
      }

      if (response.status === 404 || response.status === 400 || response.status === 422) {
        failedSet.add(trainKey);
        appendLedger({
          at: attemptAt,
          campaignKey,
          action: 'HTTP_ATTEMPT',
          trainNumber: params.trainNumber,
          startDate: params.startDate,
          interchangeDate: params.interchangeDate,
          outcome: 'EXCLUDED_HTTP_NO_HISTORICAL_DATA',
          httpStatus: response.status,
          upstreamConsumed: true,
        });
        saveManifest();
        return {
          ok: false,
          reason: `HTTP_${response.status}`,
          fileName: inspect.fileName,
        };
      }

      if (!response.ok) {
        appendLedger({
          at: attemptAt,
          campaignKey,
          action: 'HTTP_ATTEMPT',
          trainNumber: params.trainNumber,
          startDate: params.startDate,
          interchangeDate: params.interchangeDate,
          outcome: 'UPSTREAM_ERROR_STOPPED',
          httpStatus: response.status,
          upstreamConsumed: true,
        });
        saveManifest();
        return {
          ok: false,
          fatalStop: 'UPSTREAM_ERROR_STOPPED',
          reason: `HTTP_${response.status}`,
          fileName: inspect.fileName,
        };
      }

      const rawText = await response.text();
      let rawJson: unknown;
      try {
        rawJson = JSON.parse(rawText) as unknown;
      } catch {
        failedSet.add(trainKey);
        appendLedger({
          at: attemptAt,
          campaignKey,
          action: 'HTTP_ATTEMPT',
          trainNumber: params.trainNumber,
          startDate: params.startDate,
          interchangeDate: params.interchangeDate,
          outcome: 'INVALID_JSON',
          httpStatus: response.status,
          upstreamConsumed: true,
        });
        saveManifest();
        return { ok: false, reason: 'INVALID_JSON', fileName: inspect.fileName };
      }

      let snap: TrainSnapshot;
      try {
        snap = normaliseRailRadarResponse(rawJson, {
          label: 'RECORDED',
          source: 'recorded',
          fetchedAt: attemptAt,
        });
      } catch {
        failedSet.add(trainKey);
        appendLedger({
          at: attemptAt,
          campaignKey,
          action: 'HTTP_ATTEMPT',
          trainNumber: params.trainNumber,
          startDate: params.startDate,
          interchangeDate: params.interchangeDate,
          outcome: 'INVALID_SCHEMA',
          httpStatus: response.status,
          upstreamConsumed: true,
        });
        saveManifest();
        return { ok: false, reason: 'INVALID_SCHEMA', fileName: inspect.fileName };
      }

      const check = validateCompletedHistoricalTrain({
        snapshot: snap,
        expectedTrainNumber: params.trainNumber,
        expectedStartDate: params.startDate,
        expectedInterchangeDate: params.interchangeDate,
        interchangeStation: options.interchangeStation,
        role: params.role,
        nowIso: attemptAt,
      });

      if (!check.valid) {
        failedSet.add(trainKey);
        appendLedger({
          at: attemptAt,
          campaignKey,
          action: 'HTTP_ATTEMPT',
          trainNumber: params.trainNumber,
          startDate: params.startDate,
          interchangeDate: params.interchangeDate,
          outcome: check.reason ?? 'INCOMPLETE_OBSERVATION',
          httpStatus: response.status,
          upstreamConsumed: true,
        });
        saveManifest();
        return {
          ok: false,
          reason: check.reason ?? 'INCOMPLETE_OBSERVATION',
          fileName: inspect.fileName,
        };
      }

      // Valid complete historical run -> store atomically in gitignored private dir (never overwrite existing)
      const destPath = resolveSafePrivateFixturePath(
        privateDir,
        params.trainNumber,
        params.startDate
      );
      if (!existsSync(destPath)) {
        atomicWriteJson(destPath, rawJson);
      }

      appendLedger({
        at: attemptAt,
        campaignKey,
        action: 'HTTP_ATTEMPT',
        trainNumber: params.trainNumber,
        startDate: params.startDate,
        interchangeDate: params.interchangeDate,
        outcome: 'VALID_COMPLETED_SAVED',
        httpStatus: response.status,
        upstreamConsumed: true,
      });
      saveManifest();
      return { ok: true, check, fileName: inspect.fileName, fromDisk: false };
    } catch {
      const errAt = toIstIso((deps.now ? deps.now() : new Date()).toISOString());
      appendLedger({
        at: errAt,
        campaignKey,
        action: 'HTTP_ATTEMPT',
        trainNumber: params.trainNumber,
        startDate: params.startDate,
        interchangeDate: params.interchangeDate,
        outcome: 'NETWORK_OR_TIMEOUT_STOPPED',
        upstreamConsumed: true,
      });
      saveManifest();
      return {
        ok: false,
        fatalStop: 'UPSTREAM_ERROR_STOPPED',
        reason: 'NETWORK_OR_TIMEOUT',
        fileName: inspect.fileName,
      };
    } finally {
      clearTimeout(timer);
    }
  };

  for (const interchangeDate of candidateDates) {
    if (completePairsMap.size >= options.targetPairs) {
      stoppedReason = 'TARGET_PAIRS_REACHED';
      break;
    }

    if (completePairsMap.has(interchangeDate)) {
      continue;
    }

    if (manifest.campaignHttpAttemptsUsed >= options.campaignCap) {
      stoppedReason = 'CAMPAIGN_CAP_REACHED';
      break;
    }
    if (cappedBudget.attemptsReserved >= effectiveMaxForRun) {
      stoppedReason =
        manifest.campaignHttpAttemptsUsed >= options.campaignCap
          ? 'CAMPAIGN_CAP_REACHED'
          : 'RUN_REQUEST_CAP_REACHED';
      break;
    }

    const startA = addDaysYmdUtc(interchangeDate, -options.trainADayOffset);
    const startB = addDaysYmdUtc(interchangeDate, -options.trainBDayOffset);
    const pairKey = `${campaignKey}_${interchangeDate}`;

    if (
      (options.trainAOperatingDays && !options.trainAOperatingDays.includes(getWeekdayUtcFromYmd(startA))) ||
      (options.trainBOperatingDays && !options.trainBOperatingDays.includes(getWeekdayUtcFromYmd(startB)))
    ) {
      manifest.pairs[pairKey] = {
        pairKey,
        interchangeDate,
        interchangeStation: options.interchangeStation,
        trainANumber: options.trainANumber,
        trainAStartDate: startA,
        trainBNumber: options.trainBNumber,
        trainBStartDate: startB,
        status: 'EXCLUDED_OPERATING_DAY',
        updatedAt: toIstIso((deps.now ? deps.now() : new Date()).toISOString()),
      };
      saveManifest();
      continue;
    }

    const resA = await fetchAndPersistTrain({
      trainNumber: options.trainANumber,
      startDate: startA,
      interchangeDate,
      role: 'A_ARRIVAL',
    });

    if (!resA.ok) {
      if (resA.fatalStop) {
        stoppedReason = resA.fatalStop;
        manifest.pairs[pairKey] = {
          pairKey,
          interchangeDate,
          interchangeStation: options.interchangeStation,
          trainANumber: options.trainANumber,
          trainAStartDate: startA,
          trainAFile: resA.fileName,
          trainAValid: false,
          trainAReason: resA.reason,
          trainBNumber: options.trainBNumber,
          trainBStartDate: startB,
          status: 'ABORTED',
          updatedAt: toIstIso((deps.now ? deps.now() : new Date()).toISOString()),
        };
        saveManifest();
        break;
      }

      manifest.pairs[pairKey] = {
        pairKey,
        interchangeDate,
        interchangeStation: options.interchangeStation,
        trainANumber: options.trainANumber,
        trainAStartDate: startA,
        trainAFile: resA.fileName,
        trainAValid: false,
        trainAReason: resA.reason,
        trainBNumber: options.trainBNumber,
        trainBStartDate: startB,
        trainBReason: 'PAIR_SHORT_CIRCUITED_AFTER_A_INCOMPLETE',
        status:
          resA.reason.startsWith('HTTP_')
            ? 'EXCLUDED_HTTP_ERROR'
            : resA.reason === 'MISSING_OBSERVED_TIMESTAMP' ||
                resA.reason === 'TRAIN_CANCELLED_OR_TERMINATED'
              ? 'EXCLUDED_INCOMPLETE'
              : 'EXCLUDED_INVALID',
        updatedAt: toIstIso((deps.now ? deps.now() : new Date()).toISOString()),
      };
      incompleteOrExcludedCount += 1;
      saveManifest();
      continue;
    }

    const resB = await fetchAndPersistTrain({
      trainNumber: options.trainBNumber,
      startDate: startB,
      interchangeDate,
      role: 'B_DEPARTURE',
    });

    if (!resB.ok) {
      if (resB.fatalStop) {
        stoppedReason = resB.fatalStop;
        manifest.pairs[pairKey] = {
          pairKey,
          interchangeDate,
          interchangeStation: options.interchangeStation,
          trainANumber: options.trainANumber,
          trainAStartDate: startA,
          trainAFile: resA.fileName,
          trainAValid: true,
          trainAObservedArrival: resA.check.observedAt,
          trainAScheduledArrival: resA.check.scheduledAt,
          trainBNumber: options.trainBNumber,
          trainBStartDate: startB,
          trainBFile: resB.fileName,
          trainBValid: false,
          trainBReason: resB.reason,
          status: 'PARTIAL_A_ONLY',
          updatedAt: toIstIso((deps.now ? deps.now() : new Date()).toISOString()),
        };
        saveManifest();
        break;
      }

      manifest.pairs[pairKey] = {
        pairKey,
        interchangeDate,
        interchangeStation: options.interchangeStation,
        trainANumber: options.trainANumber,
        trainAStartDate: startA,
        trainAFile: resA.fileName,
        trainAValid: true,
        trainAObservedArrival: resA.check.observedAt,
        trainAScheduledArrival: resA.check.scheduledAt,
        trainBNumber: options.trainBNumber,
        trainBStartDate: startB,
        trainBFile: resB.fileName,
        trainBValid: false,
        trainBReason: resB.reason,
        status:
          resB.reason.startsWith('HTTP_')
            ? 'EXCLUDED_HTTP_ERROR'
            : resB.reason === 'MISSING_OBSERVED_TIMESTAMP' ||
                resB.reason === 'TRAIN_CANCELLED_OR_TERMINATED'
              ? 'EXCLUDED_INCOMPLETE'
              : 'EXCLUDED_INVALID',
        updatedAt: toIstIso((deps.now ? deps.now() : new Date()).toISOString()),
      };
      incompleteOrExcludedCount += 1;
      saveManifest();
      continue;
    }

    const gapSeconds = Math.round(
      (Date.parse(resB.check.observedAt!) - Date.parse(resA.check.observedAt!)) / 1000
    );
    const completeEntry: ManifestPairEntry = {
      pairKey,
      interchangeDate,
      interchangeStation: options.interchangeStation,
      trainANumber: options.trainANumber,
      trainAStartDate: startA,
      trainAFile: resA.fileName,
      trainAValid: true,
      trainAObservedArrival: resA.check.observedAt,
      trainAScheduledArrival: resA.check.scheduledAt,
      trainBNumber: options.trainBNumber,
      trainBStartDate: startB,
      trainBFile: resB.fileName,
      trainBValid: true,
      trainBObservedDeparture: resB.check.observedAt,
      trainBScheduledDeparture: resB.check.scheduledAt,
      observedGapSeconds: gapSeconds,
      replayReady: resA.check.replayReady && resB.check.replayReady,
      status: 'COMPLETE',
      updatedAt: toIstIso((deps.now ? deps.now() : new Date()).toISOString()),
    };
    manifest.pairs[pairKey] = completeEntry;
    completePairsMap.set(interchangeDate, {
      interchangeDate,
      trainAStartDate: startA,
      trainBStartDate: startB,
      observedGapSeconds: gapSeconds,
      replayReady: Boolean(completeEntry.replayReady),
      pairEntry: completeEntry,
    });
    if (!resA.fromDisk || !resB.fromDisk) {
      newlyCompletedPairsCount += 1;
    }
    saveManifest();
  }

  if (completePairsMap.size >= options.targetPairs && stoppedReason === 'CANDIDATE_DATES_EXHAUSTED') {
    stoppedReason = 'TARGET_PAIRS_REACHED';
  }

  const budgetAfter = await deps.budgetRepo.get(
    cycleKey,
    budgetBefore.providerLimit,
    budgetBefore.reserveFloor
  );

  const completeList = [...completePairsMap.values()]
    .sort((a, b) => b.interchangeDate.localeCompare(a.interchangeDate))
    .map((p) => ({
      interchangeDate: p.interchangeDate,
      trainAStartDate: p.trainAStartDate,
      trainBStartDate: p.trainBStartDate,
      observedGapSeconds: p.observedGapSeconds,
      replayReady: p.replayReady,
    }));

  const shortfallReason =
    completeList.length < options.targetPairs
      ? `Collected/reused ${completeList.length}/${options.targetPairs} complete pairs (stopped: ${stoppedReason}). Remaining dates/pairs reported honestly without fabrication.`
      : undefined;

  return {
    dryRun: false,
    interchangeStation: options.interchangeStation,
    trainANumber: options.trainANumber,
    trainBNumber: options.trainBNumber,
    targetPairs: options.targetPairs,
    candidateDatesCount: candidateDates.length,
    reusedValidPairsCount,
    newlyCompletedPairsCount,
    totalCompletePairsCount: completeList.length,
    incompleteOrExcludedCount,
    ...(shortfallReason ? { shortfallReason } : {}),
    upstreamHttpAttemptsThisRun: cappedBudget.attemptsReserved,
    maxRequestsAllowedThisRun: options.maxRequests,
    campaignHttpAttemptsUsed: manifest.campaignHttpAttemptsUsed,
    campaignCap: options.campaignCap,
    stoppedReason,
    manifestPath,
    ledgerPath,
    completePairDates: completeList,
    budgetBefore,
    budgetAfter,
  };
}
