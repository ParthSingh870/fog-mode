import { z } from 'zod';
import {
  buildExplanation,
  evaluate,
  formatMinutesAndSeconds,
} from '../../shared/engine';
import {
  DEFAULT_BUDGET_LIMIT,
  DEFAULT_RESERVE_FLOOR,
  type BudgetRepo,
  type BudgetState,
  type ProofCampaignRepo,
  type TrainSnapshot,
} from '../../shared/types';
import { resolveBudgetCycleKey } from '../repositories/timeUtils';
import { toIstIso } from './normaliser';
import {
  DEFAULT_B4_MIN_REQUEST_INTERVAL_MS,
  isProofModeExplicitlyRequested,
  ProofRequestGuard,
} from './proofCampaign';
import {
  BudgetProtectedError,
  LiveRailRadarProvider,
  UpstreamAuthError,
  UpstreamRequestError,
} from './snapshotProviders';

export const ABSOLUTE_MAX_SMOKE_REQUESTS = 4;

export const LiveSmokeOptionsSchema = z.object({
  trainANumber: z.string().trim().regex(/^\d{3,10}$/, 'Invalid trainANumber').default('12367'),
  trainBNumber: z.string().trim().regex(/^\d{3,10}$/, 'Invalid trainBNumber').default('20801'),
  interchangeStation: z
    .string()
    .trim()
    .min(2)
    .max(10)
    .transform((s) => s.toUpperCase())
    .default('PNBE'),
  requiredTransferMinutes: z.number().int().min(1).max(240).default(25),
  trainADate: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD')
    .optional(),
  trainBDate: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD')
    .optional(),
  maxRequests: z
    .number()
    .int()
    .min(1)
    .max(ABSOLUTE_MAX_SMOKE_REQUESTS, `max-requests cannot exceed ${ABSOLUTE_MAX_SMOKE_REQUESTS}`)
    .default(ABSOLUTE_MAX_SMOKE_REQUESTS),
});

export type LiveSmokeOptions = z.infer<typeof LiveSmokeOptionsSchema>;

/**
 * Resolves the current YYYY-MM-DD calendar date in Asia/Kolkata (+05:30).
 */
export function resolveIstDate(nowDate: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(nowDate);
  const year = parts.find((p) => p.type === 'year')?.value;
  const month = parts.find((p) => p.type === 'month')?.value;
  const day = parts.find((p) => p.type === 'day')?.value;
  if (!year || !month || !day) {
    throw new Error('Failed to resolve Asia/Kolkata date');
  }
  return `${year}-${month}-${day}`;
}

export function parseLiveSmokeArgs(argv: string[]): LiveSmokeOptions {
  const raw: Record<string, unknown> = {};
  let sharedDate: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--max-requests' && next !== undefined) {
      raw.maxRequests = Number(next);
      i++;
    } else if (arg === '--date' && next !== undefined) {
      sharedDate = next.trim();
      i++;
    } else if (arg === '--dateA' && next !== undefined) {
      raw.trainADate = next.trim();
      i++;
    } else if (arg === '--dateB' && next !== undefined) {
      raw.trainBDate = next.trim();
      i++;
    } else if (arg === '--trainA' && next !== undefined) {
      raw.trainANumber = next.trim();
      i++;
    } else if (arg === '--trainB' && next !== undefined) {
      raw.trainBNumber = next.trim();
      i++;
    } else if (arg === '--station' && next !== undefined) {
      raw.interchangeStation = next.trim();
      i++;
    } else if (arg === '--transfer' && next !== undefined) {
      raw.requiredTransferMinutes = Number(next);
      i++;
    }
  }

  if (sharedDate) {
    if (!raw.trainADate) raw.trainADate = sharedDate;
    if (!raw.trainBDate) raw.trainBDate = sharedDate;
  }

  return LiveSmokeOptionsSchema.parse(raw);
}

/**
 * Smoke precondition failure (missing opt-in, unsynced budget, missing key, etc.).
 */
export class SmokePreconditionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SmokePreconditionError';
  }
}

function summarizeTrainStatus(snap: TrainSnapshot, interchangeStation: string): {
  trainNumber: string;
  startDate: string;
  sourceUpdatedAt: string;
  fetchedAt: string;
  haltCount: number;
  observedStops: number;
  predictedStops: number;
  interchangeFound: boolean;
  runningSummary: string;
} {
  let observedStops = 0;
  let predictedStops = 0;
  for (const c of snap.calls) {
    if (c.arrival?.provenance === 'observed' || c.departure?.provenance === 'observed') {
      observedStops += 1;
    } else if (c.arrival?.provenance === 'predicted' || c.departure?.provenance === 'predicted') {
      predictedStops += 1;
    }
  }
  const interchangeCall = snap.calls.find((c) => c.stationCode === interchangeStation);
  const runningSummary =
    interchangeCall?.cancelled || interchangeCall?.terminated
      ? 'CANCELLED_OR_TERMINATED'
      : observedStops > 0
        ? `TRACKING_ACTIVE (${observedStops} observed, ${predictedStops} predicted halts)`
        : predictedStops > 0
          ? `PREDICTED_ONLY (${predictedStops} predicted halts)`
          : 'NO_LIVE_UPDATES_YET';

  return {
    trainNumber: snap.trainNumber,
    startDate: snap.startDate,
    sourceUpdatedAt: snap.sourceUpdatedAt ?? 'unknown',
    fetchedAt: snap.fetchedAt,
    haltCount: snap.calls.length,
    observedStops,
    predictedStops,
    interchangeFound: Boolean(interchangeCall),
    runningSummary,
  };
}

export interface LiveSmokeSummary {
  label: 'LIVE';
  interchangeStation: string;
  requiredTransferMinutes: number;
  trainA: ReturnType<typeof summarizeTrainStatus>;
  trainB: ReturnType<typeof summarizeTrainStatus>;
  timestamps: {
    arrivalA?: string;
    arrivalAProvenance?: string;
    departureB?: string;
    departureBProvenance?: string;
  };
  freshness: {
    evaluatedAt: string;
    ageMinutesA?: number;
    ageMinutesB?: number;
    stale: boolean;
  };
  connection: {
    connectionGapMinutes?: number;
    connectionGapFormatted?: string;
    timeUntilDepartureMinutes?: number;
    timeUntilDepartureFormatted?: string;
    elapsedSinceArrivalMinutes?: number;
    elapsedSinceArrivalFormatted?: string;
    availableMinutes?: number;
    availableFormatted?: string;
    marginMinutes?: number;
    tierBufferMinutes?: number;
    horizonBufferMinutes?: number;
    totalBufferMinutes?: number;
    pessimisticMarginMinutes?: number;
  };
  risk: {
    level: string;
    transferState?: string;
    reasons: string[];
    explanationEn: string;
    explanationHinglish: string;
  };
  upstreamHttpAttempts: number;
  budgetBefore: BudgetState;
  budgetAfter: BudgetState;
}

export interface LiveSmokeDeps {
  budgetRepo: BudgetRepo;
  proofCampaignRepo?: ProofCampaignRepo;
  proofRunId?: string;
  requireProofCampaign?: boolean;
  proofMetadataPath?: string | null;
  requireProofMetadataFile?: boolean;
  enableLiveRailRadar?: boolean;
  apiKey?: string;
  baseUrl?: string;
  resetDayOfMonth?: number;
  now?: () => Date;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
}

function validateApiKey(rawKey: string | undefined): string {
  const key = (rawKey ?? '').trim();
  if (!key || key === 'replace_with_your_railradar_key' || key.length < 8) {
    throw new SmokePreconditionError(
      'Missing or placeholder RAILRADAR_API_KEY in environment. Refusing live smoke execution.'
    );
  }
  return key;
}

/**
 * Executes a strictly bounded, budget-protected live RailRadar smoke check for a two-train journey.
 * Never logs or returns API keys, headers, or raw JSON responses.
 */
export async function runLiveSmoke(
  rawOptions: Partial<LiveSmokeOptions>,
  deps: LiveSmokeDeps
): Promise<LiveSmokeSummary> {
  const options = LiveSmokeOptionsSchema.parse(rawOptions);
  const liveEnabled =
    deps.enableLiveRailRadar ??
    (process.env.FOGMODE_ENABLE_LIVE_RAILRADAR ?? '').trim().toLowerCase() === 'true';
  if (!liveEnabled) {
    throw new SmokePreconditionError(
      'FOGMODE_ENABLE_LIVE_RAILRADAR is not set to true. Refusing live RailRadar HTTP request.'
    );
  }
  const apiKey = validateApiKey(deps.apiKey);

  const nowDate = deps.now ? deps.now() : new Date();
  const nowIso = toIstIso(nowDate.toISOString());
  const defaultIstDate = resolveIstDate(nowDate);
  const trainADate = options.trainADate ?? defaultIstDate;
  const trainBDate = options.trainBDate ?? defaultIstDate;

  const resetDay = deps.resetDayOfMonth ?? Number(process.env.RAILRADAR_RESET_DAY ?? 14);
  const cycleKey = resolveBudgetCycleKey(nowIso, resetDay);
  const budgetBefore = await deps.budgetRepo.get(
    cycleKey,
    DEFAULT_BUDGET_LIMIT,
    DEFAULT_RESERVE_FLOOR
  );

  if (!budgetBefore.isSynced) {
    throw new SmokePreconditionError(
      `Budget for cycle ${cycleKey} is not synchronized with RailRadar dashboard. Run "npm run budget:sync -- --used <N> --limit <N>" first.`
    );
  }
  if (budgetBefore.reserveFloor < DEFAULT_RESERVE_FLOOR) {
    throw new SmokePreconditionError(
      `Reserve floor (${budgetBefore.reserveFloor}) is below mandatory minimum ${DEFAULT_RESERVE_FLOOR}.`
    );
  }
  if (budgetBefore.usableRemaining <= 0) {
    throw new SmokePreconditionError(
      `Usable budget remaining is ${budgetBefore.usableRemaining} (reserve floor ${budgetBefore.reserveFloor} protected). Refusing live request.`
    );
  }

  const inProofMode = Boolean(
    deps.requireProofCampaign || deps.proofRunId || isProofModeExplicitlyRequested()
  );
  const authoritativeGuard = new ProofRequestGuard({
    budgetRepo: deps.budgetRepo,
    proofCampaignRepo: deps.proofCampaignRepo,
    expectedRunId: deps.proofRunId,
    requireActiveCampaign: deps.requireProofCampaign,
    metadataPath: deps.proofMetadataPath,
    requireMetadataFile: deps.requireProofMetadataFile,
    enableLiveRailRadar: liveEnabled,
    maxRequests: options.maxRequests,
    category: 'preflight',
    nowIso: () => nowDate.toISOString(),
  });
  const provider = new LiveRailRadarProvider({
    apiKey,
    baseUrl: deps.baseUrl,
    enableLiveRailRadar: liveEnabled,
    budgetRepo: authoritativeGuard,
    budgetLimit: budgetBefore.providerLimit,
    reserveFloor: budgetBefore.reserveFloor,
    resetDayOfMonth: resetDay,
    maxRetries: inProofMode ? 0 : Math.max(0, options.maxRequests - 2),
    retryOn429: false,
    minRequestIntervalMs: inProofMode ? DEFAULT_B4_MIN_REQUEST_INTERVAL_MS : 0,
    fetchImpl: deps.fetchImpl,
    sleepImpl: deps.sleepImpl,
  });

  let snapA: TrainSnapshot | null = null;
  let snapB: TrainSnapshot | null = null;

  try {
    snapA = await provider.getSnapshot(options.trainANumber, trainADate, nowIso);
    snapB = await provider.getSnapshot(options.trainBNumber, trainBDate, nowIso);
  } catch (err) {
    if (err instanceof UpstreamAuthError) {
      throw new Error(
        `Stopped immediately on upstream HTTP ${err.statusCode}. Requests made: ${authoritativeGuard.reservedCount}.`
      );
    }
    if (err instanceof UpstreamRequestError && err.statusCode === 429) {
      throw new Error(
        `Stopped immediately on upstream HTTP 429 (rate limit). Requests made: ${authoritativeGuard.reservedCount}.`
      );
    }
    if (err instanceof BudgetProtectedError) {
      const reasonSuffix = authoritativeGuard.lastDenialReason
        ? ` (${authoritativeGuard.lastDenialReason})`
        : '';
      throw new Error(
        `Stopped by request cap or reserve floor protection after ${authoritativeGuard.reservedCount} request(s)${reasonSuffix}.`
      );
    }
    throw err;
  }

  if (!snapA || !snapB) {
    throw new Error('Provider returned empty snapshot for one or both trains.');
  }

  const evaluation = evaluate({
    trainA: snapA,
    trainB: snapB,
    interchangeStation: options.interchangeStation,
    requiredTransferMinutes: options.requiredTransferMinutes,
    now: nowIso,
    mode: 'live',
  });

  const explanation = buildExplanation({
    trainANumber: options.trainANumber,
    trainBNumber: options.trainBNumber,
    interchangeStation: options.interchangeStation,
    requiredTransferMinutes: options.requiredTransferMinutes,
    evaluation,
  });

  const budgetAfter = await deps.budgetRepo.get(
    cycleKey,
    budgetBefore.providerLimit,
    budgetBefore.reserveFloor
  );

  return {
    label: 'LIVE',
    interchangeStation: options.interchangeStation,
    requiredTransferMinutes: options.requiredTransferMinutes,
    trainA: summarizeTrainStatus(snapA, options.interchangeStation),
    trainB: summarizeTrainStatus(snapB, options.interchangeStation),
    timestamps: {
      arrivalA: evaluation.etaA?.at,
      arrivalAProvenance: evaluation.etaA?.provenance,
      departureB: evaluation.etdB?.at,
      departureBProvenance: evaluation.etdB?.provenance,
    },
    freshness: {
      evaluatedAt: evaluation.evaluatedAt,
      ageMinutesA: evaluation.ageMinutesA,
      ageMinutesB: evaluation.ageMinutesB,
      stale: evaluation.stale,
    },
    connection: {
      connectionGapMinutes: evaluation.connectionGapMinutes,
      connectionGapFormatted:
        evaluation.connectionGapMinutes !== undefined
          ? formatMinutesAndSeconds(evaluation.connectionGapMinutes)
          : undefined,
      timeUntilDepartureMinutes: evaluation.timeUntilDepartureMinutes,
      timeUntilDepartureFormatted:
        evaluation.timeUntilDepartureMinutes !== undefined
          ? formatMinutesAndSeconds(evaluation.timeUntilDepartureMinutes)
          : undefined,
      elapsedSinceArrivalMinutes: evaluation.elapsedSinceArrivalMinutes,
      elapsedSinceArrivalFormatted:
        evaluation.elapsedSinceArrivalMinutes !== undefined
          ? formatMinutesAndSeconds(evaluation.elapsedSinceArrivalMinutes)
          : undefined,
      availableMinutes: evaluation.availableMinutes,
      availableFormatted:
        evaluation.availableMinutes !== undefined
          ? formatMinutesAndSeconds(evaluation.availableMinutes)
          : undefined,
      marginMinutes: evaluation.marginMinutes,
      tierBufferMinutes: evaluation.tierBufferMinutes,
      horizonBufferMinutes: evaluation.horizonBufferMinutes,
      totalBufferMinutes: evaluation.totalBufferMinutes,
      pessimisticMarginMinutes: evaluation.pessimisticMarginMinutes,
    },
    risk: {
      level: evaluation.level,
      transferState: evaluation.transferState,
      reasons: evaluation.reasons,
      explanationEn: explanation.en,
      explanationHinglish: explanation.hinglish,
    },
    upstreamHttpAttempts: authoritativeGuard.reservedCount,
    budgetBefore,
    budgetAfter,
  };
}
