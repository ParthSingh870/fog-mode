import { randomBytes, randomUUID } from 'node:crypto';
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
  type AckRecord,
  type AlertKind,
  type DataLabel,
  type DashboardNotificationRecord,
  type Journey,
  type MissedCertainty,
  type NotificationOutboxStatus,
  type ProfilePreset,
  type RiskEvaluation,
  type RiskLevel,
  type TrainSnapshot,
} from '../../shared/types';
import type { RepoBundle } from '../repositories/inMemoryRepo';
import { hashJourneyToken } from './authService';
import { normaliseRailRadarResponse, toIstIso } from './normaliser';
import { loadTelegramConfig } from './telegramConfig';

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
  dataMode: z.enum(['LIVE', 'RECORDED', 'SIMULATED']).default('LIVE'),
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
    createdAt: journey.createdAt,
    updatedAt: journey.updatedAt,
  };
}

const TELEGRAM_BINDING_TTL_SECONDS = 15 * 60;

export async function createTelegramBindingLink(
  journey: Journey,
  repos: RepoBundle,
  options: { nowIso?: string; botUsername?: string } = {}
): Promise<{
  journeyId: string;
  telegramDeepLink: string;
  expiresAt: string;
  expiresInSeconds: number;
}> {
  if (!repos.telegram) {
    throw new InvalidJourneyActionError('Telegram binding repository is unavailable.');
  }
  if (journey.status !== 'ACTIVE') {
    throw new InvalidJourneyActionError(
      `Cannot link Telegram to a journey with status ${journey.status}.`
    );
  }
  const nowIso = toIstIso(options.nowIso ?? new Date().toISOString());
  const nowMs = Date.parse(nowIso);
  const expiresAtIso = new Date(nowMs + TELEGRAM_BINDING_TTL_SECONDS * 1000).toISOString();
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

  const cfg = loadTelegramConfig();
  const botUsername = (options.botUsername ?? cfg.botUsername).replace(/^@/, '');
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
  options: { nowIso?: string; botUsername?: string } = {}
): Promise<{
  journeyId: string;
  token: string;
  telegramDeepLink: string;
  telegramLinkExpiresAt?: string;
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
    dataMode: input.dataMode,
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

  if (repos.telegram) {
    const link = await createTelegramBindingLink(journey, repos, options);
    return {
      journeyId,
      token: rawToken,
      telegramDeepLink: link.telegramDeepLink,
      telegramLinkExpiresAt: link.expiresAt,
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
  const candidate = path.join(baseDir, `${trainNumber}_${startDate}.json`);
  if (!existsSync(candidate)) return null;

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
