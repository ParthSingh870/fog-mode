import { z } from 'zod';
import { rankAlternatives, SEAT_DISCLAIMER } from '../../shared/engine';
import {
  DEFAULT_BUDGET_LIMIT,
  DEFAULT_RESERVE_FLOOR,
  type AlternativeCandidate,
  type AlternativesCacheRepo,
  type AlternativesCacheStats,
  type AlternativesCounts,
  type BudgetRepo,
  type BudgetState,
  type ProofCampaignRepo,
  type RankedAlternative,
} from '../../shared/types';
import { resolveBudgetCycleKey } from '../repositories/timeUtils';
import {
  AlternativesBudgetProtectedError,
  AlternativesUpstreamError,
} from './alternativesProviders';
import { LiveAlternativesProvider } from './liveAlternativesProvider';
import { resolveIstDate } from './liveSmoke';
import { toIstIso } from './normaliser';
import {
  DEFAULT_B4_MIN_REQUEST_INTERVAL_MS,
  isProofModeExplicitlyRequested,
  ProofRequestGuard,
} from './proofCampaign';

export const ABSOLUTE_MAX_ALTERNATIVES_SMOKE_REQUESTS = 2;
const DEFAULT_ALTERNATIVES_CACHE_TTL_SECONDS = 600;
const DEFAULT_PHYSICAL_CACHE_GRACE_SECONDS = 86_400;

export const AlternativesSmokeOptionsSchema = z.object({
  fromStation: z
    .string()
    .trim()
    .min(2)
    .max(10)
    .regex(/^[A-Za-z0-9]+$/, 'Invalid fromStation')
    .transform((s) => s.toUpperCase())
    .default('PNBE'),
  toStation: z
    .string()
    .trim()
    .min(2)
    .max(10)
    .regex(/^[A-Za-z0-9]+$/, 'Invalid toStation')
    .transform((s) => s.toUpperCase())
    .default('NDLS'),
  boardingDate: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD')
    .optional(),
  secondDate: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD')
    .optional(),
  requiredTransferMinutes: z.number().int().min(1).max(240).default(25),
  maxRequests: z
    .number()
    .int()
    .min(1, 'max-requests must be 1 or 2')
    .max(
      ABSOLUTE_MAX_ALTERNATIVES_SMOKE_REQUESTS,
      `max-requests cannot exceed ${ABSOLUTE_MAX_ALTERNATIVES_SMOKE_REQUESTS}`
    )
    .default(ABSOLUTE_MAX_ALTERNATIVES_SMOKE_REQUESTS),
  confirm: z.boolean().default(false),
  tableName: z.string().trim().min(1).optional(),
});

export type AlternativesSmokeOptions = z.infer<typeof AlternativesSmokeOptionsSchema>;

export class AlternativesSmokePreconditionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AlternativesSmokePreconditionError';
  }
}

export function parseAlternativesSmokeArgs(argv: string[]): AlternativesSmokeOptions {
  const raw: Record<string, unknown> = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--from' && next !== undefined) {
      raw.fromStation = next.trim();
      i++;
    } else if (arg === '--to' && next !== undefined) {
      raw.toStation = next.trim();
      i++;
    } else if (arg === '--date' && next !== undefined) {
      raw.boardingDate = next.trim();
      i++;
    } else if (arg === '--second-date' && next !== undefined) {
      raw.secondDate = next.trim();
      i++;
    } else if (arg === '--transfer' && next !== undefined) {
      raw.requiredTransferMinutes = Number(next);
      i++;
    } else if (arg === '--max-requests' && next !== undefined) {
      raw.maxRequests = Number(next);
      i++;
    } else if (arg === '--confirm') {
      raw.confirm = true;
    } else if (arg === '--table' && next !== undefined) {
      raw.tableName = next.trim();
      i++;
    }
  }

  return AlternativesSmokeOptionsSchema.parse(raw);
}

export interface AlternativesSmokeDeps {
  budgetRepo: BudgetRepo;
  proofCampaignRepo?: ProofCampaignRepo;
  proofRunId?: string;
  requireProofCampaign?: boolean;
  proofMetadataPath?: string | null;
  requireProofMetadataFile?: boolean;
  alternativesCacheRepo: AlternativesCacheRepo;
  apiKey?: string;
  baseUrl?: string;
  enableLiveRailRadar?: boolean;
  resetDayOfMonth?: number;
  cacheTtlSeconds?: number;
  now?: () => Date;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
}

export interface AlternativesSmokeSummary {
  dryRun: boolean;
  label: 'LIVE';
  route: {
    fromStation: string;
    toStation: string;
    boardingDate: string;
    secondDate?: string;
  };
  cacheHit: boolean;
  upstreamHttpAttempts: number;
  maxRequestsAllowed: number;
  diagnosticStatsAvailable: boolean;
  rawTrainCount: number | null;
  notRunningCount: number | null;
  unknownStatusCount: number | null;
  timingUnavailableCount: number | null;
  cachedCandidateCount: number;
  eligibleRankedCount: number;
  rankCounts?: AlternativesCounts;
  rankedAlternatives: Array<{
    rank: number;
    trainNumber: string;
    trainName?: string;
    departureAt: string;
    marginMinutes: number;
    marginTier: RankedAlternative['marginTier'];
    provenance: RankedAlternative['provenance'];
    dataLabel: RankedAlternative['dataLabel'];
  }>;
  quotaHeaders?: {
    remainingMonth?: string;
    remainingMinute?: string;
  };
  seatDisclaimer: string;
  budgetBefore: BudgetState;
  budgetAfter: BudgetState;
  message: string;
}

function validateApiKey(rawKey: string | undefined): string {
  const key = (rawKey ?? '').trim();
  if (!key || key === 'replace_with_your_railradar_key' || key.length < 8) {
    throw new AlternativesSmokePreconditionError(
      'Missing or placeholder RAILRADAR_API_KEY in environment. Refusing live alternatives smoke execution.'
    );
  }
  return key;
}

function buildLiveCacheKey(from: string, to: string, boardingDate: string): string {
  return `LIVE#${from}#${to}#${boardingDate}#livetrue`;
}

/**
 * Controlled manual smoke helper for /v1/trains/between.
 * Defaults to dry-run (`confirm: false`); live execution requires `--confirm`, valid credentials,
 * `FOGMODE_ENABLE_LIVE_RAILRADAR=true`, synced DynamoDB budget, and enforces `maxRequests <= 2`.
 * Never prints or returns API keys, Authorization headers, or raw upstream payloads.
 */
export async function runAlternativesSmoke(
  rawOptions: Partial<AlternativesSmokeOptions>,
  deps: AlternativesSmokeDeps
): Promise<AlternativesSmokeSummary> {
  const options = AlternativesSmokeOptionsSchema.parse(rawOptions);
  if (options.fromStation === options.toStation) {
    throw new AlternativesSmokePreconditionError(
      'fromStation and toStation must differ for alternatives smoke check.'
    );
  }

  const nowDate = deps.now ? deps.now() : new Date();
  const nowEpochSeconds = Math.floor(nowDate.getTime() / 1000);
  const nowIstIso = toIstIso(nowDate.toISOString());
  const primaryDate = options.boardingDate ?? resolveIstDate(nowDate);
  const resetDay = deps.resetDayOfMonth ?? Number(process.env.RAILRADAR_RESET_DAY ?? 14);
  const cycleKey = resolveBudgetCycleKey(nowIstIso, resetDay);
  const budgetBefore = await deps.budgetRepo.get(
    cycleKey,
    DEFAULT_BUDGET_LIMIT,
    DEFAULT_RESERVE_FLOOR
  );

  const primaryCacheKey = buildLiveCacheKey(
    options.fromStation,
    options.toStation,
    primaryDate
  );
  const cachedPrimary = await deps.alternativesCacheRepo.get(primaryCacheKey, nowEpochSeconds);

  if (!options.confirm) {
    const dryStats = cachedPrimary?.stats;
    return {
      dryRun: true,
      label: 'LIVE',
      route: {
        fromStation: options.fromStation,
        toStation: options.toStation,
        boardingDate: primaryDate,
        ...(options.secondDate ? { secondDate: options.secondDate } : {}),
      },
      cacheHit: Boolean(cachedPrimary),
      upstreamHttpAttempts: 0,
      maxRequestsAllowed: options.maxRequests,
      diagnosticStatsAvailable: Boolean(dryStats),
      rawTrainCount: dryStats ? dryStats.rawTrainCount : null,
      notRunningCount: dryStats ? dryStats.notRunningCount : null,
      unknownStatusCount: dryStats ? dryStats.unknownStatusCount : null,
      timingUnavailableCount: dryStats ? dryStats.timingUnavailableCount : null,
      cachedCandidateCount: cachedPrimary?.candidates.length ?? 0,
      eligibleRankedCount: 0,
      rankedAlternatives: [],
      seatDisclaimer: SEAT_DISCLAIMER,
      budgetBefore,
      budgetAfter: budgetBefore,
      message:
        'DRY RUN ONLY: zero HTTP requests made and zero budget consumed. Re-run with --confirm after reviewing preconditions to execute.',
    };
  }

  const liveEnabled =
    deps.enableLiveRailRadar ??
    process.env.FOGMODE_ENABLE_LIVE_RAILRADAR === 'true';
  if (!liveEnabled) {
    throw new AlternativesSmokePreconditionError(
      'FOGMODE_ENABLE_LIVE_RAILRADAR is not set to true. Refusing live alternatives HTTP request.'
    );
  }

  const apiKey = validateApiKey(deps.apiKey);

  if (!budgetBefore.isSynced) {
    throw new AlternativesSmokePreconditionError(
      `Budget for cycle ${cycleKey} is not synchronized with RailRadar dashboard. Run "npm run budget:sync -- --used <N> --limit <N>" first.`
    );
  }
  if (budgetBefore.reserveFloor < DEFAULT_RESERVE_FLOOR) {
    throw new AlternativesSmokePreconditionError(
      `Reserve floor (${budgetBefore.reserveFloor}) is below mandatory minimum ${DEFAULT_RESERVE_FLOOR}.`
    );
  }
  if (budgetBefore.usableRemaining <= 0) {
    throw new AlternativesSmokePreconditionError(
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
    category: 'alternatives',
    nowIso: () => nowDate.toISOString(),
  });
  const provider = new LiveAlternativesProvider({
    apiKey,
    baseUrl: deps.baseUrl,
    enableLiveRailRadar: liveEnabled,
    budgetRepo: authoritativeGuard,
    minRequestIntervalMs: inProofMode ? DEFAULT_B4_MIN_REQUEST_INTERVAL_MS : 0,
    budgetLimit: budgetBefore.providerLimit,
    reserveFloor: budgetBefore.reserveFloor,
    resetDayOfMonth: resetDay,
    maxOperationRequests: options.maxRequests,
    fetchImpl: deps.fetchImpl,
    sleepImpl: deps.sleepImpl,
  });

  const datesToQuery = [primaryDate];
  if (options.secondDate && options.secondDate !== primaryDate) {
    datesToQuery.push(options.secondDate);
  }

  const cacheTtlSeconds = Math.max(
    1,
    deps.cacheTtlSeconds ?? DEFAULT_ALTERNATIVES_CACHE_TTL_SECONDS
  );
  const seenTrainKeys = new Set<string>();
  const combinedCandidates: AlternativeCandidate[] = [];
  let cacheHit = true;
  let diagnosticStatsAvailable = true;
  let rawTrainCount = 0;
  let notRunningCount = 0;
  let unknownStatusCount = 0;
  let timingUnavailableCount = 0;
  let quotaHeaders: AlternativesSmokeSummary['quotaHeaders'];

  for (const dateStr of datesToQuery) {
    const cacheKey = buildLiveCacheKey(options.fromStation, options.toStation, dateStr);
    const existing = await deps.alternativesCacheRepo.get(cacheKey, nowEpochSeconds);
    if (existing) {
      if (existing.stats) {
        rawTrainCount += existing.stats.rawTrainCount;
        notRunningCount += existing.stats.notRunningCount;
        unknownStatusCount += existing.stats.unknownStatusCount;
        timingUnavailableCount += existing.stats.timingUnavailableCount;
      } else {
        // Never misrepresent normalized cachedCandidateCount as raw provider count on legacy cache entries
        diagnosticStatsAvailable = false;
      }
      for (const c of existing.candidates) {
        const k = `${c.trainNumber}#${c.boardingDate}`;
        if (!seenTrainKeys.has(k)) {
          seenTrainKeys.add(k);
          combinedCandidates.push(c);
        }
      }
      continue;
    }

    cacheHit = false;
    try {
      const fetched = await provider.fetchCandidates({
        fromStation: options.fromStation,
        toStation: options.toStation,
        boardingDate: dateStr,
        nowIso: nowIstIso,
      });

      const statsToStore: AlternativesCacheStats = {
        rawTrainCount: fetched.rawTrainCount ?? fetched.candidates.length,
        notRunningCount: fetched.notRunningCount ?? 0,
        unknownStatusCount: fetched.unknownStatusCount ?? 0,
        timingUnavailableCount: fetched.timingUnavailableCount ?? 0,
      };
      if (fetched.rawTrainCount === undefined) {
        diagnosticStatsAvailable = false;
      } else {
        rawTrainCount += statsToStore.rawTrainCount;
        notRunningCount += statsToStore.notRunningCount;
        unknownStatusCount += statsToStore.unknownStatusCount;
        timingUnavailableCount += statsToStore.timingUnavailableCount;
      }
      if (fetched.quotaHeaders) {
        quotaHeaders = fetched.quotaHeaders;
      }

      const fetchedEpoch = Math.floor(Date.parse(fetched.fetchedAt) / 1000);
      await deps.alternativesCacheRepo.put(
        {
          cacheKey,
          fromStation: options.fromStation,
          toStation: options.toStation,
          boardingDate: dateStr,
          variant: 'livetrue',
          dataLabel: 'LIVE',
          candidates: fetched.candidates,
          ...(fetched.rawTrainCount !== undefined ? { stats: statsToStore } : {}),
          fetchedAt: fetched.fetchedAt,
          expiresAtEpochSeconds: fetchedEpoch + cacheTtlSeconds,
          ttlEpochSeconds:
            fetchedEpoch + Math.max(cacheTtlSeconds, DEFAULT_PHYSICAL_CACHE_GRACE_SECONDS),
        },
        nowEpochSeconds
      );

      for (const c of fetched.candidates) {
        const k = `${c.trainNumber}#${c.boardingDate}`;
        if (!seenTrainKeys.has(k)) {
          seenTrainKeys.add(k);
          combinedCandidates.push(c);
        }
      }
    } catch (err) {
      if (err instanceof AlternativesBudgetProtectedError) {
        const reasonSuffix = authoritativeGuard.lastDenialReason
          ? ` (${authoritativeGuard.lastDenialReason})`
          : '';
        throw new Error(
          `Stopped by request cap or reserve floor protection after ${authoritativeGuard.reservedCount} HTTP attempt(s)${reasonSuffix}.`
        );
      }
      if (err instanceof AlternativesUpstreamError) {
        throw new Error(
          `Stopped immediately on upstream error (${err.reasonCode}). HTTP attempts made: ${authoritativeGuard.reservedCount}.`
        );
      }
      throw err;
    }
  }

  const rankedResult = rankAlternatives({
    candidates: combinedCandidates,
    nowIso: nowIstIso,
    requiredTransferMinutes: options.requiredTransferMinutes,
    fromStation: options.fromStation,
    toStation: options.toStation,
    excludeTrainNumbers: [],
    dataLabel: 'LIVE',
    retrospective: false,
  });

  const budgetAfter = await deps.budgetRepo.get(
    cycleKey,
    budgetBefore.providerLimit,
    budgetBefore.reserveFloor
  );

  return {
    dryRun: false,
    label: 'LIVE',
    route: {
      fromStation: options.fromStation,
      toStation: options.toStation,
      boardingDate: primaryDate,
      ...(options.secondDate ? { secondDate: options.secondDate } : {}),
    },
    cacheHit,
    upstreamHttpAttempts: authoritativeGuard.reservedCount,
    maxRequestsAllowed: options.maxRequests,
    diagnosticStatsAvailable,
    rawTrainCount: diagnosticStatsAvailable ? rawTrainCount : null,
    notRunningCount: diagnosticStatsAvailable ? notRunningCount : null,
    unknownStatusCount: diagnosticStatsAvailable ? unknownStatusCount : null,
    timingUnavailableCount: diagnosticStatsAvailable ? timingUnavailableCount : null,
    cachedCandidateCount: combinedCandidates.length,
    eligibleRankedCount: rankedResult.alternatives.length,
    rankCounts: rankedResult.counts,
    rankedAlternatives: rankedResult.alternatives.map((r) => ({
      rank: r.rank,
      trainNumber: r.trainNumber,
      ...(r.trainName ? { trainName: r.trainName } : {}),
      departureAt: r.departureAt,
      marginMinutes: r.marginMinutes,
      marginTier: r.marginTier,
      provenance: r.provenance,
      dataLabel: r.dataLabel,
    })),
    ...(quotaHeaders ? { quotaHeaders } : {}),
    seatDisclaimer: SEAT_DISCLAIMER,
    budgetBefore,
    budgetAfter,
    message: cacheHit
      ? 'Served from valid DynamoDB alternatives cache (0 upstream requests).'
      : `Live alternatives smoke succeeded with ${authoritativeGuard.reservedCount} upstream HTTP request(s).`,
  };
}
