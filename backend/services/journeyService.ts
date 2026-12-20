import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  ENGINE_CONFIG,
  buildExplanation,
  evaluate,
  type TemplatedExplanation,
} from '../../shared/engine';
import {
  PROFILE_MINUTES,
  type AckRecord,
  type AlertKind,
  type DataLabel,
  type DashboardNotificationRecord,
  type Journey,
  type MissedCertainty,
  type NotificationOutboxStatus,
  type ProfilePreset,
  type ReasonCode,
  type RiskEvaluation,
  type RiskHistoryPage,
  type RiskLevel,
  type TrainSnapshot,
} from '../../shared/types';
import type { RepoBundle } from '../repositories/inMemoryRepo';
import { decodeRiskCursor, isRejectedHistoryEntry } from '../repositories/riskHistoryFilter';
import { hashJourneyToken } from './authService';
import { normaliseRailRadarResponse, toIstIso } from './normaliser';
import { resolveContainedPrivateSamplePath } from './privateSamplePath';
import { loadTelegramConfig } from './telegramConfig';

export const CreateJourneyInputSchema = z
  .object({
    trainANumber: z
      .string()
      .trim()
      .regex(/^\d{3,10}$/, 'Train number must be 3 to 10 ASCII digits'),
    trainADate: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD date'),
    trainBNumber: z
      .string()
      .trim()
      .regex(/^\d{3,10}$/, 'Train number must be 3 to 10 ASCII digits'),
    trainBDate: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD date'),
    interchangeStation: z.string().trim().min(2).max(10).transform((s) => s.toUpperCase()),
    destinationStation: z
      .string()
      .trim()
      .transform((s) => s.toUpperCase())
      .refine((s) => /^[A-Z0-9]{2,10}$/.test(s), {
        message: 'Destination station must be 2 to 10 alphanumeric characters without spaces or tabs',
      })
      .optional(),
    profilePreset: z
      .enum(['normal', 'luggage', 'family', 'senior', 'extra_mobility', 'custom'])
      .default('luggage'),
    requiredTransferMinutes: z.number().int().min(1).max(240).optional(),
    language: z.enum(['en', 'hinglish']).default('en'),
    dataMode: z.enum(['LIVE', 'RECORDED', 'SIMULATED']).default('LIVE'),
  })
  .superRefine((val, ctx) => {
    if (val.destinationStation && val.destinationStation === val.interchangeStation) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['destinationStation'],
        message: 'destinationStation must differ from interchangeStation',
      });
    }
  });

export type CreateJourneyInput = z.infer<typeof CreateJourneyInputSchema>;

export interface PublicJourneySummary {
  journeyId: string;
  trainANumber: string;
  trainADate: string;
  trainBNumber: string;
  trainBDate: string;
  interchangeStation: string;
  destinationStation?: string;
  requiredTransferMinutes: number;
  profilePreset: ProfilePreset;
  language: 'en' | 'hinglish';
  dataMode: DataLabel;
  status: Journey['status'];
  telegramLinked: boolean;
  nextCheckAt: string;
  lastCheckedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export class JourneyNotFoundError extends Error {
  constructor(journeyId: string) {
    super(`Journey not found: ${journeyId}`);
    this.name = 'JourneyNotFoundError';
  }
}

export class InvalidJourneyActionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidJourneyActionError';
  }
}

export const AcknowledgeInputSchema = z.object({
  level: z.enum(['WATCH', 'AT_RISK', 'CRITICAL', 'MISSED']).optional(),
  episodeId: z.string().trim().min(1).max(64).optional(),
  notificationKey: z.string().trim().min(1).max(160).optional(),
});

const ACK_SEVERITY: Record<RiskLevel, number> = {
  UNKNOWN: 0,
  SAFE: 1,
  WATCH: 2,
  AT_RISK: 3,
  CRITICAL: 4,
  MISSED: 5,
};

function hashToken(token: string): string {
  return hashJourneyToken(token);
}

export function toPublicJourney(journey: Journey): PublicJourneySummary {
  return {
    journeyId: journey.journeyId,
    trainANumber: journey.trainANumber,
    trainADate: journey.trainADate,
    trainBNumber: journey.trainBNumber,
    trainBDate: journey.trainBDate,
    interchangeStation: journey.interchangeStation,
    destinationStation: journey.destinationStation,
    requiredTransferMinutes: journey.requiredTransferMinutes,
    profilePreset: journey.profilePreset,
    language: journey.language,
    dataMode: journey.dataMode ?? 'LIVE',
    status: journey.status,
    telegramLinked: Boolean(journey.telegramChatId),
    nextCheckAt: journey.nextCheckAt,
    ...(journey.lastCheckedAt ? { lastCheckedAt: journey.lastCheckedAt } : {}),
    createdAt: journey.createdAt,
    updatedAt: journey.updatedAt,
  };
}

const TELEGRAM_BINDING_TTL_SECONDS = 15 * 60;

export async function createTelegramBindingLink(
  journey: Journey,
  repos: RepoBundle,
  options: {
    nowIso?: string;
    botUsername?: string;
    mockMode?: boolean;
    profile?: string;
  } = {}
): Promise<{
  journeyId: string;
  telegramDeepLink: string;
  expiresAt: string;
  expiresInSeconds: number;
  mock?: boolean;
}> {
  if (journey.status !== 'ACTIVE') {
    throw new InvalidJourneyActionError(
      `Cannot link Telegram to a journey with status ${journey.status}.`
    );
  }
  const nowIso = toIstIso(options.nowIso ?? new Date().toISOString());
  const nowMs = Date.parse(nowIso);
  const expiresAtIso = new Date(nowMs + TELEGRAM_BINDING_TTL_SECONDS * 1000).toISOString();
  const profile = (options.profile ?? process.env.FOGMODE_PROFILE ?? 'demo').trim().toLowerCase();
  const cfg = loadTelegramConfig();
  const botUsername = (options.botUsername ?? cfg.botUsername).replace(/^@/, '');

  if (options.mockMode) {
    if (profile === 'prod') {
      throw new InvalidJourneyActionError('Mock Telegram linking is disallowed in prod profile.');
    }
    return {
      journeyId: journey.journeyId,
      telegramDeepLink: `https://t.me/${botUsername}?start=mock_dev_link_not_active`,
      expiresAt: expiresAtIso,
      expiresInSeconds: TELEGRAM_BINDING_TTL_SECONDS,
      mock: true,
    };
  }

  if (!repos.telegram) {
    throw new InvalidJourneyActionError('Telegram binding repository is unavailable.');
  }
  const ttlEpochSeconds = Math.floor(nowMs / 1000) + TELEGRAM_BINDING_TTL_SECONDS + 300;
  const rawCode = randomBytes(18).toString('base64url');
  const codeHash = hashToken(rawCode);

  await repos.telegram.createBindingCode({
    codeHash,
    journeyId: journey.journeyId,
    createdAtIso: nowIso,
    expiresAtIso,
    ttlEpochSeconds,
  });

  return {
    journeyId: journey.journeyId,
    telegramDeepLink: `https://t.me/${botUsername}?start=${rawCode}`,
    expiresAt: expiresAtIso,
    expiresInSeconds: TELEGRAM_BINDING_TTL_SECONDS,
  };
}

export async function createJourney(
  rawInput: unknown,
  repos: RepoBundle,
  options: {
    nowIso?: string;
    botUsername?: string;
    defaultDataMode?: DataLabel;
    strictDataMode?: DataLabel;
    mockMode?: boolean;
    profile?: string;
  } = {}
): Promise<{
  journeyId: string;
  token: string;
  telegramDeepLink: string;
  telegramLinkExpiresAt?: string;
  mock?: boolean;
  journey: PublicJourneySummary;
}> {
  const hasExplicitDataMode =
    typeof rawInput === 'object' &&
    rawInput !== null &&
    'dataMode' in rawInput &&
    (rawInput as { dataMode?: unknown }).dataMode !== undefined;
  const input = CreateJourneyInputSchema.parse(rawInput);

  if (options.strictDataMode && hasExplicitDataMode && input.dataMode !== options.strictDataMode) {
    throw new InvalidJourneyActionError(
      `This environment operates exclusively in ${options.strictDataMode} mode; "${input.dataMode}" is not allowed.`
    );
  }
  const effectiveDataMode: DataLabel =
    options.strictDataMode ??
    (hasExplicitDataMode ? input.dataMode : (options.defaultDataMode ?? input.dataMode));

  const nowIso = toIstIso(options.nowIso ?? new Date().toISOString());

  const requiredTransferMinutes =
    input.profilePreset === 'custom'
      ? (input.requiredTransferMinutes ?? PROFILE_MINUTES.luggage)
      : (input.requiredTransferMinutes ?? PROFILE_MINUTES[input.profilePreset]);

  const journeyId = `jrn_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const rawToken = randomBytes(24).toString('hex');

  const journey: Journey = {
    journeyId,
    tokenHash: hashToken(rawToken),
    trainANumber: input.trainANumber,
    trainADate: input.trainADate,
    trainBNumber: input.trainBNumber,
    trainBDate: input.trainBDate,
    interchangeStation: input.interchangeStation,
    destinationStation: input.destinationStation,
    requiredTransferMinutes,
    profilePreset: input.profilePreset,
    language: input.language,
    dataMode: effectiveDataMode,
    status: 'ACTIVE',
    nextCheckAt: nowIso,
    alertState: {
      confirmedLevel: 'UNKNOWN',
      pendingCount: 0,
      lastFreshKey: '',
      reminders: 0,
    },
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  await repos.journeys.create(journey);

  if (options.mockMode || repos.telegram) {
    const link = await createTelegramBindingLink(journey, repos, options);
    return {
      journeyId,
      token: rawToken,
      telegramDeepLink: link.telegramDeepLink,
      telegramLinkExpiresAt: link.expiresAt,
      ...(link.mock ? { mock: true } : {}),
      journey: toPublicJourney(journey),
    };
  }

  const botUsername = (options.botUsername ?? loadTelegramConfig().botUsername).replace(/^@/, '');
  return {
    journeyId,
    token: rawToken,
    telegramDeepLink: `https://t.me/${botUsername}`,
    journey: toPublicJourney(journey),
  };
}

function tryLoadLocalRecordedSample(
  trainNumber: string,
  startDate: string,
  privateSamplesDir?: string
): TrainSnapshot | null {
  const baseDir = privateSamplesDir ?? path.resolve(process.cwd(), 'backend/samples/private');
  const candidate = resolveContainedPrivateSamplePath(
    baseDir,
    trainNumber.trim(),
    startDate.trim()
  );
  if (!candidate) return null;

  const raw = JSON.parse(readFileSync(candidate, 'utf8')) as unknown;
  return normaliseRailRadarResponse(raw, {
    label: 'RECORDED',
    source: 'recorded',
    fetchedAt: '2026-12-10T18:10:00+05:30',
  });
}

function makeMissingSnapshot(
  trainNumber: string,
  startDate: string,
  label: DataLabel,
  nowIso: string
): TrainSnapshot {
  return {
    trainNumber,
    startDate,
    calls: [],
    sourceUpdatedAt: undefined,
    fetchedAt: nowIso,
    label,
    source: label === 'RECORDED' ? 'recorded' : label === 'SIMULATED' ? 'simulated' : 'railradar',
  };
}

export interface JourneyRiskResult {
  journeyId: string;
  evaluation: RiskEvaluation;
  explanation: TemplatedExplanation;
  retrospectiveNote?: string;
}

function parseIsoMs(iso: string | undefined): number | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? undefined : ms;
}

const MS_PER_MINUTE = 60_000;

const DIAGNOSTIC_REASONS = new Set<ReasonCode>([
  'DELAY_FIELD_MISMATCH',
  'BOTH_TRAINS_DELAYED',
  'TRAIN_A_LATE',
  'TRAIN_B_LATE',
  'TRAIN_A_EARLY',
  'PLATFORM_CHANGED',
]);

/**
 * Recomputes live evidence age, departure-dependent countdowns/risk (via `evaluate()`),
 * prediction expiry, and fail-closed staleness for a stored authoritative `journey.lastRisk`
 * at read time (`nowIso`), preserving its original accepted `evaluatedAt` and
 * `sourceUpdatedAtA/B` without fabricating timestamps or mixing rejected snapshots.
 */
export function projectAuthoritativeRisk(
  stored: RiskEvaluation,
  nowIso: string,
  options: { requiredTransferMinutes?: number } = {}
): RiskEvaluation {
  if (stored.dataLabel === 'RECORDED') {
    return stored;
  }

  const nowMs = parseIsoMs(nowIso);
  const srcAMs = parseIsoMs(stored.sourceUpdatedAtA);
  const srcBMs = parseIsoMs(stored.sourceUpdatedAtB);
  const rawAgeA =
    nowMs !== undefined && srcAMs !== undefined ? (nowMs - srcAMs) / MS_PER_MINUTE : undefined;
  const rawAgeB =
    nowMs !== undefined && srcBMs !== undefined ? (nowMs - srcBMs) / MS_PER_MINUTE : undefined;
  const ageMinutesA = rawAgeA !== undefined ? Math.max(0, rawAgeA) : undefined;
  const ageMinutesB = rawAgeB !== undefined ? Math.max(0, rawAgeB) : undefined;

  const requiredTransferMinutes =
    options.requiredTransferMinutes ??
    (stored.availableMinutes !== undefined && stored.marginMinutes !== undefined
      ? stored.availableMinutes - stored.marginMinutes
      : undefined);

  const staleThreshold = ENGINE_CONFIG.defaultStaleThresholdMinutes;
  const maxFutureSkew = ENGINE_CONFIG.maxFutureClockSkewMinutes;

  let freshnessFailReason: ReasonCode | undefined;
  if (nowMs === undefined) {
    freshnessFailReason = 'STALE_DATA';
  } else if (rawAgeA === undefined || rawAgeB === undefined) {
    freshnessFailReason = 'MISSING_SOURCE_FRESHNESS';
  } else if (rawAgeA < -maxFutureSkew || rawAgeB < -maxFutureSkew) {
    freshnessFailReason = 'FUTURE_SOURCE_TIMESTAMP';
  } else if (ageMinutesA! > staleThreshold || ageMinutesB! > staleThreshold) {
    freshnessFailReason = 'STALE_DATA';
  }

  const hasCancellation =
    stored.reasons.includes('TRAIN_A_CANCELLED') || stored.reasons.includes('TRAIN_B_CANCELLED');
  if (hasCancellation) {
    const baseReasons = stored.reasons.filter(
      (r) =>
        r === 'TRAIN_A_CANCELLED' ||
        r === 'TRAIN_B_CANCELLED' ||
        DIAGNOSTIC_REASONS.has(r)
    );
    const hasMissingOrFuture =
      freshnessFailReason === 'MISSING_SOURCE_FRESHNESS' ||
      freshnessFailReason === 'FUTURE_SOURCE_TIMESTAMP' ||
      freshnessFailReason === 'STALE_DATA';
    const isFreshnessFailure =
      hasMissingOrFuture &&
      !(freshnessFailReason === 'MISSING_SOURCE_FRESHNESS' && !stored.stale && (rawAgeA === undefined || rawAgeB === undefined));
    const reasons =
      isFreshnessFailure && freshnessFailReason && !baseReasons.includes(freshnessFailReason)
        ? [...baseReasons, freshnessFailReason]
        : baseReasons;
    return {
      ...stored,
      level: 'UNKNOWN',
      reasons,
      sourceUpdatedAtA: stored.sourceUpdatedAtA,
      sourceUpdatedAtB: stored.sourceUpdatedAtB,
      evaluatedAt: stored.evaluatedAt,
      projectedAt: nowIso,
      ageMinutesA,
      ageMinutesB,
      assessmentAgeMinutesA: stored.ageMinutesA,
      assessmentAgeMinutesB: stored.ageMinutesB,
      stale: Boolean(isFreshnessFailure),
    };
  }

  const isConfirmedObservedMiss =
    stored.level === 'MISSED' &&
    stored.missedCertainty === 'CONFIRMED' &&
    stored.etaA?.provenance === 'observed' &&
    stored.etdB?.provenance === 'observed';

  if (
    isConfirmedObservedMiss &&
    freshnessFailReason !== 'MISSING_SOURCE_FRESHNESS' &&
    freshnessFailReason !== 'FUTURE_SOURCE_TIMESTAMP' &&
    nowMs !== undefined
  ) {
    const etaAMs = parseIsoMs(stored.etaA!.at);
    const etdBMs = parseIsoMs(stored.etdB!.at);
    return {
      ...stored,
      timeUntilDepartureMinutes:
        etdBMs !== undefined ? (etdBMs - nowMs) / MS_PER_MINUTE : stored.timeUntilDepartureMinutes,
      elapsedSinceArrivalMinutes:
        etaAMs !== undefined && nowMs >= etaAMs
          ? (nowMs - etaAMs) / MS_PER_MINUTE
          : stored.elapsedSinceArrivalMinutes,
      sourceUpdatedAtA: stored.sourceUpdatedAtA,
      sourceUpdatedAtB: stored.sourceUpdatedAtB,
      evaluatedAt: stored.evaluatedAt,
      projectedAt: nowIso,
      ageMinutesA,
      ageMinutesB,
      assessmentAgeMinutesA: stored.ageMinutesA,
      assessmentAgeMinutesB: stored.ageMinutesB,
      stale: false,
    };
  }

  if (stored.etaA && stored.etdB && requiredTransferMinutes !== undefined) {
    const trainA: TrainSnapshot = {
      trainNumber: 'A',
      startDate: '1970-01-01',
      label: stored.dataLabel,
      source: stored.dataLabel === 'SIMULATED' ? 'simulated' : 'railradar',
      sourceUpdatedAt: stored.sourceUpdatedAtA ?? '',
      fetchedAt: stored.sourceUpdatedAtA ?? stored.evaluatedAt,
      calls: [
        {
          stationCode: 'INT',
          scheduledArrival: stored.scheduledArrivalA,
          arrival: stored.etaA,
        },
      ],
    };
    const trainB: TrainSnapshot = {
      trainNumber: 'B',
      startDate: '1970-01-01',
      label: stored.dataLabel,
      source: stored.dataLabel === 'SIMULATED' ? 'simulated' : 'railradar',
      sourceUpdatedAt: stored.sourceUpdatedAtB ?? '',
      fetchedAt: stored.sourceUpdatedAtB ?? stored.evaluatedAt,
      calls: [
        {
          stationCode: 'INT',
          scheduledDeparture: stored.scheduledDepartureB,
          departure: stored.etdB,
        },
      ],
    };

    const evaluated = evaluate({
      trainA,
      trainB,
      interchangeStation: 'INT',
      requiredTransferMinutes,
      now: nowIso,
      mode: 'live',
      transferCompleted: stored.transferState === 'TRANSFER_CONFIRMED',
    });

    const isFreshnessOrExpiryUnknown =
      evaluated.level === 'UNKNOWN' &&
      (evaluated.stale || evaluated.reasons.includes('EXPIRED_PREDICTION'));

    let mergedReasons = evaluated.reasons;
    if (!isFreshnessOrExpiryUnknown) {
      const preservedDiag = stored.reasons.filter((r) => DIAGNOSTIC_REASONS.has(r));
      if (preservedDiag.length > 0) {
        const seen = new Set<ReasonCode>(preservedDiag);
        mergedReasons = [
          ...preservedDiag,
          ...evaluated.reasons.filter((r) => !seen.has(r)),
        ];
      }
    }

    return {
      ...evaluated,
      reasons: mergedReasons,
      sourceUpdatedAtA: stored.sourceUpdatedAtA,
      sourceUpdatedAtB: stored.sourceUpdatedAtB,
      evaluatedAt: stored.evaluatedAt,
      projectedAt: nowIso,
      assessmentAgeMinutesA: stored.ageMinutesA,
      assessmentAgeMinutesB: stored.ageMinutesB,
    };
  }

  if (
    stored.level === 'UNKNOWN' &&
    !stored.stale &&
    (rawAgeA === undefined || rawAgeB === undefined)
  ) {
    return {
      ...stored,
      projectedAt: nowIso,
      ageMinutesA,
      ageMinutesB,
      assessmentAgeMinutesA: stored.ageMinutesA,
      assessmentAgeMinutesB: stored.ageMinutesB,
    };
  }

  if (!freshnessFailReason) {
    return {
      ...stored,
      projectedAt: nowIso,
      ageMinutesA,
      ageMinutesB,
      assessmentAgeMinutesA: stored.ageMinutesA,
      assessmentAgeMinutesB: stored.ageMinutesB,
      stale: false,
    };
  }

  const preservedReasons = stored.reasons.filter((r) => r === freshnessFailReason);
  const reasons: ReasonCode[] =
    preservedReasons.length > 0 && stored.level === 'UNKNOWN'
      ? [...stored.reasons]
      : [freshnessFailReason];

  return {
    level: 'UNKNOWN',
    etaA: stored.etaA,
    etdB: stored.etdB,
    scheduledArrivalA: stored.scheduledArrivalA,
    scheduledDepartureB: stored.scheduledDepartureB,
    sourceUpdatedAtA: stored.sourceUpdatedAtA,
    sourceUpdatedAtB: stored.sourceUpdatedAtB,
    naiveAvailableMinutes: stored.naiveAvailableMinutes,
    naiveLevel: stored.naiveLevel,
    reasons,
    dataLabel: stored.dataLabel,
    evaluatedAt: stored.evaluatedAt,
    projectedAt: nowIso,
    ageMinutesA,
    ageMinutesB,
    assessmentAgeMinutesA: stored.ageMinutesA,
    assessmentAgeMinutesB: stored.ageMinutesB,
    stale: true,
  };
}

function buildPublicCallFromEvaluation(
  evaluation: RiskEvaluation,
  leg: 'A' | 'B',
  stationCode: string
): PublicStationCallSummary | null {
  if (leg === 'A') {
    if (!evaluation.etaA && !evaluation.scheduledArrivalA) return null;
    return {
      stationCode,
      scheduledArrival: evaluation.scheduledArrivalA,
      arrival: evaluation.etaA
        ? { at: evaluation.etaA.at, provenance: evaluation.etaA.provenance }
        : undefined,
    };
  }
  if (!evaluation.etdB && !evaluation.scheduledDepartureB) return null;
  return {
    stationCode,
    scheduledDeparture: evaluation.scheduledDepartureB,
    departure: evaluation.etdB
      ? { at: evaluation.etdB.at, provenance: evaluation.etdB.provenance }
      : undefined,
  };
}

export async function getJourneyRisk(
  journeyId: string,
  repos: RepoBundle,
  options: {
    nowIso?: string;
    allowLocalRecordedFallback?: boolean;
    allowSimulatedFallback?: boolean;
    privateSamplesDir?: string;
    profile?: string;
  } = {}
): Promise<JourneyRiskResult> {
  const cleanId = journeyId.trim();
  const journey = await repos.journeys.getById(cleanId);
  if (!journey) {
    throw new JourneyNotFoundError(cleanId);
  }

  const nowIso = toIstIso(options.nowIso ?? new Date().toISOString());
  const nowEpochSeconds = Math.floor(Date.parse(nowIso) / 1000);
  const profile = (options.profile ?? process.env.FOGMODE_PROFILE ?? 'demo').trim().toLowerCase();
  const isProd = profile === 'prod';
  // Explicit opt-in only; local private samples and simulated fallback are strictly disabled in prod.
  const allowRecordedLocal = !isProd && (options.allowLocalRecordedFallback ?? false);

  // Legacy journeys without `dataMode` default conservatively from their last recorded/simulated label
  // or stay read-only RECORDED in non-prod / rejected in prod so historical demos never become LIVE.
  const requestedMode: DataLabel | undefined =
    journey.dataMode ??
    journey.lastRisk?.dataLabel ??
    (isProd ? undefined : allowRecordedLocal ? 'RECORDED' : undefined);

  if (!requestedMode || (isProd && requestedMode !== 'LIVE')) {
    const evaluation: RiskEvaluation = {
      level: 'UNKNOWN',
      reasons: ['DATA_MODE_MISMATCH'],
      dataLabel: requestedMode ?? 'LIVE',
      evaluatedAt: nowIso,
      stale: false,
    };
    return {
      journeyId: journey.journeyId,
      evaluation,
      explanation: buildExplanation({
        trainANumber: journey.trainANumber,
        trainBNumber: journey.trainBNumber,
        interchangeStation: journey.interchangeStation,
        requiredTransferMinutes: journey.requiredTransferMinutes,
        evaluation,
      }),
    };
  }

  if (journey.lastRisk && requestedMode !== 'RECORDED') {
    const evaluation = projectAuthoritativeRisk(journey.lastRisk, nowIso, {
      requiredTransferMinutes: journey.requiredTransferMinutes,
    });
    const explanation = buildExplanation({
      trainANumber: journey.trainANumber,
      trainBNumber: journey.trainBNumber,
      interchangeStation: journey.interchangeStation,
      requiredTransferMinutes: journey.requiredTransferMinutes,
      evaluation,
    });
    return {
      journeyId: journey.journeyId,
      evaluation,
      explanation,
    };
  }

  async function resolveSnapshot(trainNumber: string, startDate: string): Promise<TrainSnapshot | null> {
    if (requestedMode === 'LIVE') {
      return repos.snapshots.get(trainNumber, startDate, 'LIVE', nowEpochSeconds);
    }
    if (requestedMode === 'SIMULATED') {
      return repos.snapshots.get(trainNumber, startDate, 'SIMULATED', nowEpochSeconds);
    }
    const recordedInRepo = await repos.snapshots.get(
      trainNumber,
      startDate,
      'RECORDED',
      nowEpochSeconds
    );
    if (recordedInRepo) return recordedInRepo;
    if (allowRecordedLocal) {
      return tryLoadLocalRecordedSample(trainNumber, startDate, options.privateSamplesDir);
    }
    return null;
  }

  const snapA = await resolveSnapshot(journey.trainANumber, journey.trainADate);
  const snapB = await resolveSnapshot(journey.trainBNumber, journey.trainBDate);

  const trainA = snapA ?? makeMissingSnapshot(journey.trainANumber, journey.trainADate, requestedMode, nowIso);
  const trainB = snapB ?? makeMissingSnapshot(journey.trainBNumber, journey.trainBDate, requestedMode, nowIso);

  const isRecordedPair =
    requestedMode === 'RECORDED' && snapA?.label === 'RECORDED' && snapB?.label === 'RECORDED';
  const callA = trainA.calls.find((c) => c.stationCode === journey.interchangeStation);
  const evalNow = isRecordedPair && callA?.arrival?.at ? callA.arrival.at : nowIso;

  const evaluation = evaluate({
    trainA,
    trainB,
    interchangeStation: journey.interchangeStation,
    requiredTransferMinutes: journey.requiredTransferMinutes,
    now: evalNow,
    mode: isRecordedPair ? 'retrospective' : 'live',
  });

  const explanation = buildExplanation({
    trainANumber: journey.trainANumber,
    trainBNumber: journey.trainBNumber,
    interchangeStation: journey.interchangeStation,
    requiredTransferMinutes: journey.requiredTransferMinutes,
    evaluation,
  });

  return {
    journeyId: journey.journeyId,
    evaluation,
    explanation,
    retrospectiveNote: isRecordedPair
      ? 'Retrospective evaluation reconstructed from recorded observed timestamps; not live predictions.'
      : undefined,
  };
}

export async function acknowledgeJourney(
  journey: Journey,
  rawBody: unknown,
  repos: RepoBundle,
  options: { nowIso?: string } = {}
): Promise<{
  journeyId: string;
  ack: AckRecord;
  updated: boolean;
  reason?: string;
  note: string;
}> {
  const input = AcknowledgeInputSchema.parse(rawBody ?? {});
  const nowIso = toIstIso(options.nowIso ?? new Date().toISOString());
  const existingNotifications = await repos.notifications.listByJourney(journey.journeyId);

  let matchedNotification = undefined;
  if (input.notificationKey) {
    matchedNotification = existingNotifications.find(
      (n) => n.notificationKey === input.notificationKey
    );
    if (!matchedNotification) {
      throw new InvalidJourneyActionError(
        `Notification "${input.notificationKey}" was not found for journey ${journey.journeyId}`
      );
    }
    if (input.episodeId && matchedNotification.episode !== input.episodeId) {
      throw new InvalidJourneyActionError(
        `Notification "${input.notificationKey}" belongs to episode "${matchedNotification.episode}", not "${input.episodeId}"`
      );
    }
  }

  const resolvedEpisodeId =
    input.episodeId ??
    matchedNotification?.episode ??
    (journey.alertState.episodeActive ? journey.alertState.episodeId : undefined);

  if (resolvedEpisodeId) {
    const knownEpisode =
      journey.alertState.episodeId === resolvedEpisodeId ||
      existingNotifications.some((n) => n.episode === resolvedEpisodeId);
    if (!knownEpisode) {
      throw new InvalidJourneyActionError(
        `Unknown or inactive episodeId "${resolvedEpisodeId}" for journey ${journey.journeyId}`
      );
    }
  }

  const maxAllowedRank = Math.max(
    ACK_SEVERITY[journey.alertState.confirmedLevel],
    journey.lastRisk ? ACK_SEVERITY[journey.lastRisk.level] : 0,
    matchedNotification ? ACK_SEVERITY[matchedNotification.level] : 0,
    ...existingNotifications
      .filter((n) => !resolvedEpisodeId || n.episode === resolvedEpisodeId)
      .map((n) => ACK_SEVERITY[n.level])
  );

  let resolvedLevel: RiskLevel | undefined = input.level ?? matchedNotification?.level;
  if (!resolvedLevel) {
    if (ACK_SEVERITY[journey.alertState.confirmedLevel] >= ACK_SEVERITY.WATCH) {
      resolvedLevel = journey.alertState.confirmedLevel;
    } else if (journey.lastRisk && ACK_SEVERITY[journey.lastRisk.level] >= ACK_SEVERITY.WATCH) {
      resolvedLevel = journey.lastRisk.level;
    } else {
      throw new InvalidJourneyActionError(
        'No active WATCH or higher alert level to acknowledge; specify level or notificationKey from an existing alert.'
      );
    }
  }

  if (ACK_SEVERITY[resolvedLevel] > maxAllowedRank && maxAllowedRank >= ACK_SEVERITY.WATCH) {
    throw new InvalidJourneyActionError(
      `Cannot acknowledge "${resolvedLevel}" before an alert or risk evaluation of that severity has occurred.`
    );
  }
  if (maxAllowedRank < ACK_SEVERITY.WATCH) {
    throw new InvalidJourneyActionError(
      'Cannot acknowledge when no WATCH or higher risk evaluation or alert has occurred.'
    );
  }

  const res = await repos.ack.putAck({
    journeyId: journey.journeyId,
    ackedLevel: resolvedLevel,
    ackedEpisodeId: resolvedEpisodeId,
    ackedNotificationKey: input.notificationKey,
    ackedAtIso: nowIso,
  });

  return {
    journeyId: journey.journeyId,
    ack: res.ack,
    updated: res.updated,
    reason: res.reason,
    note: 'Acknowledgement recorded in SK=ACK. Transfer completion is not assumed and monitoring continues.',
  };
}

export async function stopJourney(
  journey: Journey,
  repos: RepoBundle,
  options: { nowIso?: string } = {}
): Promise<{
  journeyId: string;
  status: Journey['status'];
  updatedAt: string;
  stopped: boolean;
}> {
  const nowIso = toIstIso(options.nowIso ?? new Date().toISOString());
  const updated = (await repos.journeys.stop(journey.journeyId, nowIso)) ?? journey;
  return {
    journeyId: updated.journeyId,
    status: updated.status,
    updatedAt: updated.updatedAt,
    stopped: updated.status === 'STOPPED_BY_USER' || updated.status === 'STOPPED',
  };
}

export interface RedactedOutboxNotification {
  notificationKey?: string;
  episode: string;
  level: RiskLevel;
  alertKind?: AlertKind;
  missedCertainty?: MissedCertainty;
  reminderNumber?: number;
  status: NotificationOutboxStatus | 'ACKED';
  channel: 'TELEGRAM' | 'DASHBOARD';
  messageText: string;
  createdAt: string;
  nextAttemptAt?: string;
  sentAt?: string;
  deliveredAt?: string;
  suppressedAt?: string;
  suppressedReason?: string;
  retryCount: number;
}

export async function listJourneyNotifications(
  journey: Journey,
  repos: RepoBundle,
  options: { limit?: number; cursor?: string } = {}
): Promise<{
  journeyId: string;
  status: Journey['status'];
  ack: AckRecord | null;
  notifications: RedactedOutboxNotification[];
  dashboardNotifications: DashboardNotificationRecord[];
  nextCursor?: string;
}> {
  const rawLimit = options.limit ?? 20;
  if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 50) {
    throw new InvalidJourneyActionError('limit must be an integer between 1 and 50');
  }

  const [ack, page, dash] = await Promise.all([
    repos.ack.get(journey.journeyId),
    repos.notifications.listPageByJourney(journey.journeyId, rawLimit, options.cursor),
    repos.notifications.listDashboardNotifications(journey.journeyId, rawLimit),
  ]);

  const notifications: RedactedOutboxNotification[] = page.items.map((n) => ({
    notificationKey: n.notificationKey,
    episode: n.episode,
    level: n.level,
    alertKind: n.alertKind,
    missedCertainty: n.missedCertainty,
    reminderNumber: n.reminderNumber,
    status: n.status,
    channel: n.channel,
    messageText: n.messageText,
    createdAt: n.createdAt,
    nextAttemptAt: n.nextAttemptAt,
    sentAt: n.sentAt,
    deliveredAt: n.deliveredAt,
    suppressedAt: n.suppressedAt,
    suppressedReason: n.suppressedReason,
    retryCount: n.retryCount,
  }));

  return {
    journeyId: journey.journeyId,
    status: journey.status,
    ack,
    notifications,
    dashboardNotifications: dash.items,
    nextCursor: page.nextCursor,
  };
}

export interface PublicStationCallSummary {
  stationCode: string;
  scheduledArrival?: string;
  scheduledDeparture?: string;
  arrival?: { at: string; provenance: string };
  departure?: { at: string; provenance: string };
  reportedArrivalDelayMinutes?: number;
  reportedDepartureDelayMinutes?: number;
  reportedDelayMinutes?: number;
  platform?: string;
  scheduledPlatform?: string;
  cancelled?: boolean;
  terminated?: boolean;
}

export interface PublicTrainSummary {
  trainNumber: string;
  startDate: string;
  label: DataLabel;
  sourceUpdatedAt: string | null;
  ageMinutes: number | null;
  interchangeCall: PublicStationCallSummary | null;
}

export interface PublicJourneyDetailResult {
  journey: PublicJourneySummary;
  lifecycle: {
    status: Journey['status'];
    confirmedLevel: RiskLevel;
    episodeId: string | null;
    episodeActive: boolean;
    remindersSentCount: number;
  };
  currentRisk: {
    evaluation: RiskEvaluation;
    explanation: TemplatedExplanation;
  };
  trainASummary: PublicTrainSummary;
  trainBSummary: PublicTrainSummary;
}

function toPublicStationCall(
  snapshot: TrainSnapshot | null,
  stationCode: string
): PublicStationCallSummary | null {
  if (!snapshot) return null;
  const call = snapshot.calls.find(
    (c) => c.stationCode.trim().toUpperCase() === stationCode.trim().toUpperCase()
  );
  if (!call) return null;
  return {
    stationCode: call.stationCode,
    scheduledArrival: call.scheduledArrival,
    scheduledDeparture: call.scheduledDeparture,
    arrival: call.arrival ? { at: call.arrival.at, provenance: call.arrival.provenance } : undefined,
    departure: call.departure
      ? { at: call.departure.at, provenance: call.departure.provenance }
      : undefined,
    reportedArrivalDelayMinutes: call.reportedArrivalDelayMinutes,
    reportedDepartureDelayMinutes: call.reportedDepartureDelayMinutes,
    reportedDelayMinutes: call.reportedDelayMinutes,
    platform: call.platform,
    scheduledPlatform: call.scheduledPlatform,
    cancelled: call.cancelled,
    terminated: call.terminated,
  };
}

function computeAgeMinutes(sourceUpdatedAt: string | undefined, nowIso: string): number | null {
  if (!sourceUpdatedAt) return null;
  const srcMs = Date.parse(sourceUpdatedAt);
  const nowMs = Date.parse(nowIso);
  if (Number.isNaN(srcMs) || Number.isNaN(nowMs)) return null;
  return Math.max(0, Number(((nowMs - srcMs) / 60_000).toFixed(2)));
}

/**
 * Public allowlisted summary DTO for `GET /journeys/:id`.
 * Never exposes tokens, token hashes, binding codes, chat/message IDs, claim/lease tokens,
 * internal delivery errors, or private acknowledgement/notification payloads.
 */
export async function getJourneySummary(
  journeyId: string,
  repos: RepoBundle,
  options: {
    nowIso?: string;
    allowLocalRecordedFallback?: boolean;
    privateSamplesDir?: string;
    profile?: string;
  } = {}
): Promise<PublicJourneyDetailResult> {
  const cleanId = journeyId.trim();
  const journey = await repos.journeys.getById(cleanId);
  if (!journey) {
    throw new JourneyNotFoundError(cleanId);
  }

  const nowIso = toIstIso(options.nowIso ?? new Date().toISOString());
  const nowEpochSeconds = Math.floor(Date.parse(nowIso) / 1000);
  const mode: DataLabel = journey.dataMode ?? journey.lastRisk?.dataLabel ?? 'LIVE';
  const [snapA, snapB] = await Promise.all([
    repos.snapshots.get(journey.trainANumber, journey.trainADate, mode, nowEpochSeconds),
    repos.snapshots.get(journey.trainBNumber, journey.trainBDate, mode, nowEpochSeconds),
  ]);

  let currentEval: RiskEvaluation;
  let currentExplanation: TemplatedExplanation;
  let sourceUpdatedAtA: string | undefined;
  let sourceUpdatedAtB: string | undefined;
  let interchangeCallA: PublicStationCallSummary | null;
  let interchangeCallB: PublicStationCallSummary | null;
  let ageMinutesA: number | null;
  let ageMinutesB: number | null;

  if (journey.lastRisk) {
    currentEval = projectAuthoritativeRisk(journey.lastRisk, nowIso, {
      requiredTransferMinutes: journey.requiredTransferMinutes,
    });
    currentExplanation = buildExplanation({
      trainANumber: journey.trainANumber,
      trainBNumber: journey.trainBNumber,
      interchangeStation: journey.interchangeStation,
      requiredTransferMinutes: journey.requiredTransferMinutes,
      evaluation: currentEval,
    });
    sourceUpdatedAtA = currentEval.sourceUpdatedAtA;
    sourceUpdatedAtB = currentEval.sourceUpdatedAtB;

    const matchingSnapA =
      snapA && snapA.label === mode && snapA.sourceUpdatedAt === sourceUpdatedAtA ? snapA : null;
    const matchingSnapB =
      snapB && snapB.label === mode && snapB.sourceUpdatedAt === sourceUpdatedAtB ? snapB : null;

    interchangeCallA =
      toPublicStationCall(matchingSnapA, journey.interchangeStation) ??
      buildPublicCallFromEvaluation(currentEval, 'A', journey.interchangeStation);
    interchangeCallB =
      toPublicStationCall(matchingSnapB, journey.interchangeStation) ??
      buildPublicCallFromEvaluation(currentEval, 'B', journey.interchangeStation);

    const ageClockIso = mode === 'RECORDED' ? currentEval.evaluatedAt : nowIso;
    ageMinutesA = computeAgeMinutes(sourceUpdatedAtA, ageClockIso);
    ageMinutesB = computeAgeMinutes(sourceUpdatedAtB, ageClockIso);
  } else {
    const riskRes = await getJourneyRisk(cleanId, repos, options);
    currentEval = riskRes.evaluation;
    currentExplanation = riskRes.explanation;
    sourceUpdatedAtA = currentEval.sourceUpdatedAtA ?? snapA?.sourceUpdatedAt;
    sourceUpdatedAtB = currentEval.sourceUpdatedAtB ?? snapB?.sourceUpdatedAt;
    const matchingSnapA =
      snapA && snapA.label === mode && (!sourceUpdatedAtA || snapA.sourceUpdatedAt === sourceUpdatedAtA)
        ? snapA
        : null;
    const matchingSnapB =
      snapB && snapB.label === mode && (!sourceUpdatedAtB || snapB.sourceUpdatedAt === sourceUpdatedAtB)
        ? snapB
        : null;
    interchangeCallA =
      toPublicStationCall(matchingSnapA, journey.interchangeStation) ??
      buildPublicCallFromEvaluation(currentEval, 'A', journey.interchangeStation);
    interchangeCallB =
      toPublicStationCall(matchingSnapB, journey.interchangeStation) ??
      buildPublicCallFromEvaluation(currentEval, 'B', journey.interchangeStation);
    ageMinutesA =
      currentEval.ageMinutesA !== undefined
        ? currentEval.ageMinutesA
        : computeAgeMinutes(sourceUpdatedAtA, mode === 'RECORDED' ? currentEval.evaluatedAt : nowIso);
    ageMinutesB =
      currentEval.ageMinutesB !== undefined
        ? currentEval.ageMinutesB
        : computeAgeMinutes(sourceUpdatedAtB, mode === 'RECORDED' ? currentEval.evaluatedAt : nowIso);
  }

  return {
    journey: toPublicJourney(journey),
    lifecycle: {
      status: journey.status,
      confirmedLevel: journey.alertState.confirmedLevel,
      episodeId: journey.alertState.episodeId ?? null,
      episodeActive: Boolean(journey.alertState.episodeActive),
      remindersSentCount: journey.alertState.reminders,
    },
    currentRisk: {
      evaluation: currentEval,
      explanation: currentExplanation,
    },
    trainASummary: {
      trainNumber: journey.trainANumber,
      startDate: journey.trainADate,
      label: mode,
      sourceUpdatedAt: sourceUpdatedAtA ?? null,
      ageMinutes: ageMinutesA,
      interchangeCall: interchangeCallA,
    },
    trainBSummary: {
      trainNumber: journey.trainBNumber,
      startDate: journey.trainBDate,
      label: mode,
      sourceUpdatedAt: sourceUpdatedAtB ?? null,
      ageMinutes: ageMinutesB,
      interchangeCall: interchangeCallB,
    },
  };
}

export interface PublicRiskHistoryItem {
  evaluatedAt: string;
  level: RiskLevel;
  missedCertainty: MissedCertainty | null;
  transferState: RiskEvaluation['transferState'] | null;
  connectionGapMinutes: number | null;
  availableMinutes: number | null;
  timeUntilDepartureMinutes: number | null;
  marginMinutes: number | null;
  totalBufferMinutes: number | null;
  pessimisticMarginMinutes: number | null;
  reasons: RiskEvaluation['reasons'];
  dataLabel: DataLabel;
  stale: boolean;
  decisionReason: string;
  alertDecision: 'NONE' | 'INTENT_TRIGGERED';
  notificationIntentStatus: 'NONE' | 'PERSISTED_CLAIMED' | 'ALREADY_EXISTS' | 'FAILED';
  notified: boolean;
}

export interface PublicNotificationDecisionSummary {
  episode: string;
  level: RiskLevel;
  alertKind: AlertKind | null;
  missedCertainty: MissedCertainty | null;
  reminderNumber: number | null;
  channel: 'TELEGRAM' | 'DASHBOARD';
  status: NotificationOutboxStatus | 'ACKED';
  createdAt: string;
  sentAt: string | null;
  suppressedReason: string | null;
}

export interface PublicJourneyHistoryResult {
  journeyId: string;
  status: Journey['status'];
  dataMode: DataLabel;
  history: PublicRiskHistoryItem[];
  historyHasMore?: boolean;
  historyNextCursor?: string;
  notifications: PublicNotificationDecisionSummary[];
}

/**
 * Public allowlisted history DTO for `GET /journeys/:id/history`.
 * Excludes all secrets, tokens, chat/message IDs, claim/lease tokens, internal errors,
 * private ACK metadata, and protected messageText payloads.
 */
export async function getJourneyHistory(
  journeyId: string,
  repos: RepoBundle,
  options: {
    nowIso?: string;
    limit?: number;
    cursor?: string;
    maxRawPages?: number;
    pageSize?: number;
  } = {}
): Promise<PublicJourneyHistoryResult> {
  const cleanId = journeyId.trim();
  const journey = await repos.journeys.getById(cleanId);
  if (!journey) {
    throw new JourneyNotFoundError(cleanId);
  }

  if (options.cursor !== undefined && options.cursor.trim() !== '') {
    if (!decodeRiskCursor(options.cursor)) {
      throw new InvalidJourneyActionError('Invalid history cursor');
    }
  }

  const nowIso = toIstIso(options.nowIso ?? new Date().toISOString());
  const nowEpochSeconds = Math.floor(Date.parse(nowIso) / 1000);
  const limit = Math.min(100, Math.max(1, options.limit ?? 50));

  const [historyPage, rawNotifications] = await Promise.all([
    repos.risks.listAcceptedByJourneyPage
      ? repos.risks.listAcceptedByJourneyPage(cleanId, {
          limit,
          nowEpochSeconds,
          cursor: options.cursor,
          maxRawPages: options.maxRawPages,
          pageSize: options.pageSize,
        })
      : repos.risks
          .listByJourney(cleanId, Math.min(500, Math.max(limit * 5, limit + 100)), nowEpochSeconds)
          .then((rows): RiskHistoryPage => {
            const accepted = rows
              .filter((entry) => !isRejectedHistoryEntry(entry))
              .sort((a, b) => Date.parse(a.evaluatedAt) - Date.parse(b.evaluatedAt));
            return {
              items: accepted.slice(-limit),
              scannedCount: rows.length,
              truncated: accepted.length > limit,
            };
          }),
    repos.notifications.listByJourney(cleanId),
  ]);

  const sortedHistory = [...historyPage.items].sort(
    (a, b) => Date.parse(a.evaluatedAt) - Date.parse(b.evaluatedAt)
  );
  const history: PublicRiskHistoryItem[] = sortedHistory.map((entry) => ({
    evaluatedAt: entry.evaluatedAt,
    level: entry.evaluation.level,
    missedCertainty: entry.evaluation.missedCertainty ?? null,
    transferState: entry.evaluation.transferState ?? null,
    connectionGapMinutes: entry.evaluation.connectionGapMinutes ?? null,
    availableMinutes: entry.evaluation.availableMinutes ?? null,
    timeUntilDepartureMinutes: entry.evaluation.timeUntilDepartureMinutes ?? null,
    marginMinutes: entry.evaluation.marginMinutes ?? null,
    totalBufferMinutes: entry.evaluation.totalBufferMinutes ?? null,
    pessimisticMarginMinutes: entry.evaluation.pessimisticMarginMinutes ?? null,
    reasons: [...entry.evaluation.reasons],
    dataLabel: entry.evaluation.dataLabel,
    stale: entry.evaluation.stale,
    decisionReason: entry.decisionReason,
    alertDecision: entry.alertDecision ?? 'NONE',
    notificationIntentStatus: entry.notificationIntentStatus ?? 'NONE',
    notified: entry.notified,
  }));

  const sortedNotifs = [...rawNotifications].sort(
    (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)
  );
  const notifications: PublicNotificationDecisionSummary[] = sortedNotifs.map((n) => ({
    episode: n.episode,
    level: n.level,
    alertKind: n.alertKind ?? null,
    missedCertainty: n.missedCertainty ?? null,
    reminderNumber: n.reminderNumber ?? null,
    channel: n.channel,
    status: n.status,
    createdAt: n.createdAt,
    sentAt: n.sentAt ?? null,
    suppressedReason: n.suppressedReason ?? null,
  }));

  return {
    journeyId: journey.journeyId,
    status: journey.status,
    dataMode: journey.dataMode ?? 'LIVE',
    history,
    historyHasMore: historyPage.truncated,
    ...(historyPage.nextCursor ? { historyNextCursor: historyPage.nextCursor } : {}),
    notifications,
  };
}
