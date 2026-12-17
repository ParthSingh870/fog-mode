import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  buildExplanation,
  evaluate,
  type TemplatedExplanation,
} from '../../shared/engine';
import {
  PROFILE_MINUTES,
  type Journey,
  type ProfilePreset,
  type RiskEvaluation,
  type TrainSnapshot,
} from '../../shared/types';
import type { RepoBundle } from '../repositories/inMemoryRepo';
import { normaliseRailRadarResponse, toIstIso } from './normaliser';

export const CreateJourneyInputSchema = z.object({
  trainANumber: z.string().trim().min(3).max(10),
  trainADate: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD date'),
  trainBNumber: z.string().trim().min(3).max(10),
  trainBDate: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD date'),
  interchangeStation: z.string().trim().min(2).max(10).transform((s) => s.toUpperCase()),
  destinationStation: z
    .string()
    .trim()
    .min(2)
    .max(10)
    .transform((s) => s.toUpperCase())
    .optional(),
  profilePreset: z
    .enum(['normal', 'luggage', 'family', 'senior', 'extra_mobility', 'custom'])
    .default('luggage'),
  requiredTransferMinutes: z.number().int().min(1).max(240).optional(),
  language: z.enum(['en', 'hinglish']).default('en'),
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
  status: Journey['status'];
  nextCheckAt: string;
  createdAt: string;
  updatedAt: string;
}

export class JourneyNotFoundError extends Error {
  constructor(journeyId: string) {
    super(`Journey not found: ${journeyId}`);
    this.name = 'JourneyNotFoundError';
  }
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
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
    status: journey.status,
    nextCheckAt: journey.nextCheckAt,
    createdAt: journey.createdAt,
    updatedAt: journey.updatedAt,
  };
}

export async function createJourney(
  rawInput: unknown,
  repos: RepoBundle,
  options: { nowIso?: string; botUsername?: string } = {}
): Promise<{
  journeyId: string;
  token: string;
  telegramDeepLink: string;
  journey: PublicJourneySummary;
}> {
  const input = CreateJourneyInputSchema.parse(rawInput);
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

  const botUsername = options.botUsername ?? process.env.TELEGRAM_BOT_USERNAME ?? 'FogModeBot';
  return {
    journeyId,
    token: rawToken,
    telegramDeepLink: `https://t.me/${botUsername}?start=${journeyId}`,
    journey: toPublicJourney(journey),
  };
}

function tryLoadLocalRecordedSample(
  trainNumber: string,
  startDate: string,
  privateSamplesDir?: string
): TrainSnapshot | null {
  const baseDir = privateSamplesDir ?? path.resolve(process.cwd(), 'backend/samples/private');
  const candidate = path.join(baseDir, `${trainNumber}_${startDate}.json`);
  if (!existsSync(candidate)) return null;

  const raw = JSON.parse(readFileSync(candidate, 'utf8')) as unknown;
  return normaliseRailRadarResponse(raw, {
    label: 'RECORDED',
    source: 'recorded',
    fetchedAt: '2026-12-10T18:10:00+05:30',
  });
}

function makeMissingSnapshot(trainNumber: string, startDate: string, nowIso: string): TrainSnapshot {
  return {
    trainNumber,
    startDate,
    calls: [],
    sourceUpdatedAt: nowIso,
    fetchedAt: nowIso,
    label: 'LIVE',
    source: 'railradar',
  };
}

export interface JourneyRiskResult {
  journeyId: string;
  evaluation: RiskEvaluation;
  explanation: TemplatedExplanation;
  retrospectiveNote?: string;
}

export async function getJourneyRisk(
  journeyId: string,
  repos: RepoBundle,
  options: {
    nowIso?: string;
    allowLocalRecordedFallback?: boolean;
    allowSimulatedFallback?: boolean;
    privateSamplesDir?: string;
  } = {}
): Promise<JourneyRiskResult> {
  const cleanId = journeyId.trim();
  const journey = await repos.journeys.getById(cleanId);
  if (!journey) {
    throw new JourneyNotFoundError(cleanId);
  }

  const nowIso = toIstIso(options.nowIso ?? new Date().toISOString());
  const nowEpochSeconds = Math.floor(Date.parse(nowIso) / 1000);
  const allowRecordedFallback = options.allowLocalRecordedFallback ?? true;
  const allowSimulatedFallback =
    options.allowSimulatedFallback ?? process.env.FOGMODE_ALLOW_SIMULATED_FALLBACK === 'true';

  async function resolveSnapshot(trainNumber: string, startDate: string): Promise<TrainSnapshot | null> {
    const live = await repos.snapshots.get(trainNumber, startDate, 'LIVE', nowEpochSeconds);
    if (live) return live;

    if (allowSimulatedFallback) {
      const simulated = await repos.snapshots.get(
        trainNumber,
        startDate,
        'SIMULATED',
        nowEpochSeconds
      );
      if (simulated) return simulated;
    }

    if (allowRecordedFallback) {
      const recordedInRepo = await repos.snapshots.get(
        trainNumber,
        startDate,
        'RECORDED',
        nowEpochSeconds
      );
      if (recordedInRepo) return recordedInRepo;

      const localSample = tryLoadLocalRecordedSample(
        trainNumber,
        startDate,
        options.privateSamplesDir
      );
      if (localSample) return localSample;
    }

    return null;
  }

  const snapA = await resolveSnapshot(journey.trainANumber, journey.trainADate);
  const snapB = await resolveSnapshot(journey.trainBNumber, journey.trainBDate);

  const trainA = snapA ?? makeMissingSnapshot(journey.trainANumber, journey.trainADate, nowIso);
  const trainB = snapB ?? makeMissingSnapshot(journey.trainBNumber, journey.trainBDate, nowIso);

  const isRecordedPair = trainA.label === 'RECORDED' && trainB.label === 'RECORDED';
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
