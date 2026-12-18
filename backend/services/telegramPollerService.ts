import { randomUUID } from 'node:crypto';
import { SEAT_DISCLAIMER, parseStrictIso } from '../../shared/engine';
import type {
  AlternativesResponse,
  DataLabel,
  Journey,
  RiskLevel,
  TelegramPollerFencing,
} from '../../shared/types';
import type { RepoBundle } from '../repositories/inMemoryRepo';
import { PollerLeaseLostError, toUtcIso } from '../repositories/timeUtils';
import {
  createDefaultAlternativesProviders,
  type AlternativesProvider,
} from './alternativesProviders';
import {
  evaluateAlternativesEligibility,
  getJourneyAlternatives,
} from './alternativesService';
import { hashJourneyToken } from './authService';
import { acknowledgeJourney, InvalidJourneyActionError, stopJourney } from './journeyService';
import type { ITelegramClient, TelegramCallbackQuery, TelegramUpdateMessage } from './telegramClient';
import { redactTelegramSecrets } from './telegramConfig';

const DEDUPE_TTL_SECONDS = 24 * 3600;
const DEFAULT_UPDATE_CLAIM_SECONDS = 30;
const DEFAULT_MAX_UPDATE_ATTEMPTS = 3;
const DEFAULT_PENDING_CONFIRMATION_DELAY_SECONDS = 1;
const DEFAULT_PENDING_CONFIRMATION_MAX_WAIT_SECONDS = 45;
const DEFAULT_MAX_PENDING_CONFIRMATION_POLLS = 20;

export class DeliveryConfirmationPendingError extends Error {
  constructor(message = 'Telegram delivery confirmation pending; retry update shortly.') {
    super(message);
    this.name = 'DeliveryConfirmationPendingError';
  }
}

export interface TelegramPollSummary {
  fetchedUpdates: number;
  processedUpdates: number;
  duplicateUpdatesSkipped: number;
  terminalFailuresCount: number;
  retryableFailuresCount: number;
  boundJourneysCount: number;
  acknowledgedCount: number;
  alternativesCount?: number;
  stoppedCount: number;
  nextOffset: number;
  errors: string[];
}

export interface TelegramAlternativesDeps {
  profile?: string;
  alternativesProviders?: Partial<Record<DataLabel, AlternativesProvider>>;
  allowLocalRecordedFallback?: boolean;
  privateSamplesDir?: string;
  useCache?: boolean;
  maxUpstreamRequests?: number;
}

export function buildGotItCallbackData(params: {
  journeyId: string;
  episode: string;
  level: RiskLevel;
}): string {
  const candidate = `ack:${params.journeyId}:${params.episode}:${params.level}`;
  if (Buffer.byteLength(candidate, 'utf8') <= 64) {
    return candidate;
  }
  // Compact fallback strictly under Telegram's 64-byte callback_data limit
  return `ack:${params.journeyId.slice(0, 20)}:${params.episode.slice(0, 12)}:${params.level}`;
}

export function parseGotItCallbackData(data?: string): {
  journeyId: string;
  episode: string;
  level: 'WATCH' | 'AT_RISK' | 'CRITICAL' | 'MISSED';
} | null {
  if (!data) return null;
  const parts = data.trim().split(':');
  if (parts.length !== 4 || parts[0] !== 'ack') return null;
  const [, journeyId, episode, level] = parts;
  if (!journeyId || !episode) return null;
  if (level !== 'WATCH' && level !== 'AT_RISK' && level !== 'CRITICAL' && level !== 'MISSED') {
    return null;
  }
  return { journeyId, episode, level };
}

export function buildAlternativesCallbackData(params: {
  journeyId: string;
  episode: string;
  level: RiskLevel;
}): string {
  const candidate = `alt:${params.journeyId}:${params.episode}:${params.level}`;
  if (Buffer.byteLength(candidate, 'utf8') <= 64) {
    return candidate;
  }
  return `alt:${params.journeyId.slice(0, 20)}:${params.episode.slice(0, 12)}:${params.level}`;
}

export function parseAlternativesCallbackData(data?: string): {
  journeyId: string;
  episode: string;
  level: 'WATCH' | 'AT_RISK' | 'CRITICAL' | 'MISSED';
} | null {
  if (!data) return null;
  const parts = data.trim().split(':');
  if (parts.length !== 4 || parts[0] !== 'alt') return null;
  const [, journeyId, episode, level] = parts;
  if (!journeyId || !episode) return null;
  if (level !== 'WATCH' && level !== 'AT_RISK' && level !== 'CRITICAL' && level !== 'MISSED') {
    return null;
  }
  return { journeyId, episode, level };
}

const TG_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

function formatTelegramDepIst(depAt: string, evaluatedAt: string): string {
  const pDep = parseStrictIso(depAt);
  const pEval = parseStrictIso(evaluatedAt);
  if (!pDep) return 'unknown time';
  if (!pEval || pDep.istDate === pEval.istDate) {
    return `${pDep.istHm} IST`;
  }
  const m = /^\d{4}-(\d{2})-(\d{2})$/.exec(pDep.istDate);
  const mon = m ? (TG_MONTHS[Number(m[1]) - 1] ?? m[1]) : '';
  const day = m ? Number(m[2]) : '';
  return `${pDep.istHm} IST (${day} ${mon})`;
}

/**
 * Deterministic Telegram reply formatter for Alternatives callbacks (max 3 trains,
 * explicit SIMULATED/LIVE/RECORDED label, provenance, next-day IST date, and seat disclaimer).
 */
export function formatTelegramAlternativesReply(params: {
  journey: Journey;
  response: AlternativesResponse;
}): string {
  const { journey, response } = params;
  const lang = journey.language;
  const labelTag = response.dataLabel ?? journey.dataMode ?? 'LIVE';
  const route = `${journey.interchangeStation} -> ${journey.destinationStation ?? 'destination'}`;

  if (response.availability !== 'OK' || response.alternatives.length === 0) {
    return [
      `Fog Mode Alternatives [${labelTag}]`,
      `Route: ${route}`,
      '',
      response.message[lang],
      '',
      SEAT_DISCLAIMER,
    ].join('\n');
  }

  const top3 = response.alternatives.slice(0, 3);
  const header = `Fog Mode Alternatives [${labelTag}]\nRoute: ${route} (Top ${top3.length}):`;

  const lines = top3.map((opt) => {
    const depStr = formatTelegramDepIst(opt.departureAt, response.evaluatedAt);
    const provText = opt.provenance === 'scheduled' ? 'schedule-only' : opt.provenance;
    const wholeMargin = Math.round(opt.marginMinutes);
    return `${opt.rank}. ${opt.trainNumber}${opt.trainName ? ` ${opt.trainName}` : ''} — Dep ${depStr} | Margin ${wholeMargin} min | Tier ${opt.marginTier} (${provText})`;
  });

  return [header, '', ...lines, '', response.seatDisclaimer].join('\n');
}

function buildHelpText(): string {
  return [
    'Fog Mode Alerts Bot',
    '',
    'Commands:',
    '/status - View status & risk level for your linked journeys',
    '/stop - Stop monitoring an active journey (or /stop <journeyId> if multiple)',
    '/help - Show these commands',
    '',
    'To link a journey, open the Connect Telegram link from your Fog Mode journey page (links expire in 15 minutes and are single-use).',
  ].join('\n');
}

async function handleBotMessage(params: {
  msg: TelegramUpdateMessage;
  repos: RepoBundle;
  telegram: ITelegramClient;
  nowIso: string;
  summary: TelegramPollSummary;
}): Promise<void> {
  const { msg, repos, telegram, nowIso, summary } = params;
  if (msg.from?.is_bot) return;
  const text = (msg.text ?? '').trim();
  if (!text) return;
  const chatId = String(msg.chat.id);

  // Enforce private chat only for personal journey binding, status, and stop commands.
  if (msg.chat.type !== 'private') {
    if (text.startsWith('/')) {
      await telegram.sendMessage({
        chatId,
        text: 'Personal Fog Mode commands and journey links work only in a private chat with this bot.',
      });
    }
    return;
  }

  const tgRepo = repos.telegram;
  if (!tgRepo) {
    throw new Error('TelegramRepo is required for telegram polling.');
  }

  // Handle /start <binding_code> or plain /start
  const startMatch = /^\/start(?:@[A-Za-z0-9_]+)?(?:\s+([A-Za-z0-9_-]+))?$/i.exec(text);
  if (startMatch) {
    const rawCode = (startMatch[1] ?? '').trim();
    if (!rawCode) {
      await telegram.sendMessage({ chatId, text: buildHelpText() });
      return;
    }

    const codeHash = hashJourneyToken(rawCode);
    const bindRes = await tgRepo.bindChatWithCode({
      codeHash,
      chatId,
      nowUtcIso: nowIso,
    });
    if (bindRes.status !== 'BOUND') {
      const reasonMsg =
        bindRes.status === 'EXPIRED'
          ? 'This Telegram link has expired (15-minute limit). Generate a new Connect Telegram link from your Fog Mode dashboard.'
          : bindRes.status === 'ALREADY_USED' || bindRes.status === 'CONCURRENT_CONFLICT'
            ? 'This Telegram link was already used. Each Connect Telegram link is single-use; generate a new link if needed.'
            : bindRes.status === 'REVOKED'
              ? 'This Telegram link was superseded by a newer binding request. Please use the latest Connect Telegram link.'
              : bindRes.status === 'JOURNEY_ALREADY_BOUND'
                ? 'This Fog Mode journey is already linked to another Telegram chat.'
                : bindRes.status === 'JOURNEY_NOT_ACTIVE'
                  ? 'Cannot link Telegram because this journey is no longer active.'
                  : bindRes.status === 'JOURNEY_NOT_FOUND'
                    ? 'Linked journey could not be found. Please create a new journey in Fog Mode.'
                    : 'Invalid or unavailable Telegram binding link. Please generate a new Connect Telegram link.';
      await telegram.sendMessage({ chatId, text: reasonMsg });
      return;
    }

    const journey = bindRes.journey ?? (await repos.journeys.getById(bindRes.journeyId));
    if (!journey) {
      await telegram.sendMessage({
        chatId,
        text: 'Linked journey could not be found. Please create a new journey in Fog Mode.',
      });
      return;
    }
    if (!bindRes.alreadyBoundToSameChat) {
      summary.boundJourneysCount += 1;
    }

    const confirmText =
      journey.language === 'hinglish'
        ? `Telegram alerts link ho gaye hain!\nJourney: ${journey.trainANumber} -> ${journey.trainBNumber} @ ${journey.interchangeStation}\nID: ${journey.journeyId}\nMode: ${journey.dataMode ?? 'LIVE'}\n\nCommands: /status, /stop`
        : `Telegram alerts linked!\nJourney: ${journey.trainANumber} -> ${journey.trainBNumber} @ ${journey.interchangeStation}\nID: ${journey.journeyId}\nMode: ${journey.dataMode ?? 'LIVE'}\n\nCommands: /status, /stop`;
    await telegram.sendMessage({ chatId, text: confirmText });
    return;
  }

  if (/^\/help(?:@[A-Za-z0-9_]+)?$/i.test(text)) {
    await telegram.sendMessage({ chatId, text: buildHelpText() });
    return;
  }

  if (/^\/status(?:@[A-Za-z0-9_]+)?$/i.test(text)) {
    const ids = await tgRepo.listJourneyIdsForChat(chatId);
    if (ids.length === 0) {
      await telegram.sendMessage({
        chatId,
        text: 'No Fog Mode journeys are linked to this chat yet. Open your Connect Telegram link first.',
      });
      return;
    }

    const lines: string[] = ['Your Fog Mode Journeys:'];
    for (const id of ids.slice(0, 10)) {
      const j = await repos.journeys.getById(id);
      if (!j || j.telegramChatId !== chatId) continue;
      const risk = j.lastRisk?.level ?? j.alertState.confirmedLevel;
      const label = j.lastRisk?.dataLabel ?? j.dataMode ?? 'LIVE';
      lines.push(
        `- ${j.journeyId}: ${j.trainANumber} -> ${j.trainBNumber} @ ${j.interchangeStation} | Status: ${j.status} | Risk: ${risk} [${label}]`
      );
    }
    if (lines.length === 1) {
      lines.push('No linked active or recent journeys found.');
    }
    await telegram.sendMessage({ chatId, text: lines.join('\n') });
    return;
  }

  const stopMatch = /^\/stop(?:@[A-Za-z0-9_]+)?(?:\s+(\S+))?$/i.exec(text);
  if (stopMatch) {
    const targetArg = (stopMatch[1] ?? '').trim();
    const ids = await tgRepo.listJourneyIdsForChat(chatId);
    const ownedJourneys = [];
    for (const id of ids) {
      const j = await repos.journeys.getById(id);
      if (j && j.telegramChatId === chatId) ownedJourneys.push(j);
    }

    if (targetArg) {
      const target = ownedJourneys.find((j) => j.journeyId === targetArg);
      if (!target) {
        await telegram.sendMessage({
          chatId,
          text: `Journey ${targetArg} was not found for this Telegram chat.`,
        });
        return;
      }
      const res = await stopJourney(target, repos, { nowIso });
      summary.stoppedCount += 1;
      await telegram.sendMessage({
        chatId,
        text: `Monitoring stopped for ${target.trainANumber} -> ${target.trainBNumber} (${target.journeyId}). Status: ${res.status}.`,
      });
      return;
    }

    const activeOwned = ownedJourneys.filter((j) => j.status === 'ACTIVE');
    if (activeOwned.length === 0) {
      await telegram.sendMessage({
        chatId,
        text: 'You have no active monitored journeys linked to this chat.',
      });
      return;
    }
    if (activeOwned.length > 1) {
      const list = activeOwned
        .map((j) => `/stop ${j.journeyId} (${j.trainANumber} -> ${j.trainBNumber} @ ${j.interchangeStation})`)
        .join('\n');
      await telegram.sendMessage({
        chatId,
        text: `Multiple active journeys are linked. Specify which one to stop:\n${list}`,
      });
      return;
    }

    const only = activeOwned[0]!;
    const res = await stopJourney(only, repos, { nowIso });
    summary.stoppedCount += 1;
    await telegram.sendMessage({
      chatId,
      text: `Monitoring stopped for ${only.trainANumber} -> ${only.trainBNumber} (${only.journeyId}). Status: ${res.status}.`,
    });
    return;
  }

  if (text.startsWith('/')) {
    await telegram.sendMessage({ chatId, text: buildHelpText() });
  }
}

async function handleCallbackQuery(params: {
  cb: TelegramCallbackQuery;
  repos: RepoBundle;
  telegram: ITelegramClient;
  nowIso: string;
  summary: TelegramPollSummary;
  alternativesDeps?: TelegramAlternativesDeps;
}): Promise<void> {
  const { cb, repos, telegram, nowIso, summary } = params;
  const msgChat = cb.message?.chat;
  const fromId = String(cb.from.id);
  const chatId = msgChat?.id !== undefined ? String(msgChat.id) : undefined;

  // Reject non-private chats, missing message context, and sender/chat mismatches strictly.
  if (!cb.message || !msgChat || msgChat.type !== 'private' || !chatId || chatId !== fromId) {
    await telegram.answerCallbackQuery({
      callbackQueryId: cb.id,
      text: 'Unauthorized: personal alerts only work for the bound user in a private chat.',
      showAlert: true,
    });
    return;
  }

  if (cb.data === 'ack_done') {
    await telegram.answerCallbackQuery({
      callbackQueryId: cb.id,
      text: 'Already acknowledged. Monitoring continues.',
    });
    return;
  }

  const parsedAlt = parseAlternativesCallbackData(cb.data);
  if (parsedAlt) {
    await handleAlternativesCallback({
      cb,
      parsed: parsedAlt,
      chatId,
      cbMsgId: cb.message.message_id,
      repos,
      telegram,
      nowIso,
      summary,
      alternativesDeps: params.alternativesDeps,
    });
    return;
  }

  const parsed = parseGotItCallbackData(cb.data);
  if (!parsed) {
    await telegram.answerCallbackQuery({
      callbackQueryId: cb.id,
      text: 'Invalid or expired alert button.',
      showAlert: false,
    });
    return;
  }

  const [journey, notifications] = await Promise.all([
    repos.journeys.getById(parsed.journeyId),
    repos.notifications.listByJourney(parsed.journeyId),
  ]);

  if (!journey || journey.telegramChatId !== chatId) {
    await telegram.answerCallbackQuery({
      callbackQueryId: cb.id,
      text: 'Unauthorized: this journey is not linked to your chat.',
      showAlert: true,
    });
    return;
  }

  if (journey.status !== 'ACTIVE') {
    await telegram.answerCallbackQuery({
      callbackQueryId: cb.id,
      text: `Journey is already ${journey.status}.`,
    });
    return;
  }

  if (!journey.alertState.episodeActive || journey.alertState.episodeId !== parsed.episode) {
    await telegram.answerCallbackQuery({
      callbackQueryId: cb.id,
      text: 'This alert episode is no longer active.',
    });
    return;
  }

  // Prefer SENT Telegram notification with matching telegramMessageId; never treat CLAIMED alone as proof.
  const matchingChannelRecords = notifications.filter(
    (n) =>
      n.channel === 'TELEGRAM' &&
      n.episode === parsed.episode &&
      n.level === parsed.level &&
      n.alertKind !== 'UNKNOWN_NOTICE'
  );

  const cbMsgId = cb.message.message_id;
  const sentMatch = matchingChannelRecords.find(
    (n) =>
      n.status === 'SENT' &&
      typeof n.telegramMessageId === 'number' &&
      Number.isInteger(n.telegramMessageId) &&
      n.telegramMessageId > 0 &&
      n.telegramMessageId === cbMsgId
  );

  if (!sentMatch) {
    const nowUtc = toUtcIso(nowIso);
    const activeSendInFlight = matchingChannelRecords.some(
      (n) =>
        n.status === 'CLAIMED' &&
        typeof n.claimExpiresAt === 'string' &&
        toUtcIso(n.claimExpiresAt) > nowUtc
    );
    if (activeSendInFlight) {
      throw new DeliveryConfirmationPendingError(
        `Telegram notification delivery confirmation pending for ${parsed.journeyId}:${parsed.episode}:${parsed.level}`
      );
    }

    await telegram.answerCallbackQuery({
      callbackQueryId: cb.id,
      text: 'Unauthorized or expired alert reference.',
      showAlert: true,
    });
    return;
  }

  let ackRes: Awaited<ReturnType<typeof acknowledgeJourney>>;
  try {
    ackRes = await acknowledgeJourney(
      journey,
      {
        level: parsed.level,
        episodeId: parsed.episode,
        notificationKey: sentMatch.notificationKey,
      },
      repos,
      { nowIso }
    );
  } catch (err) {
    if (err instanceof InvalidJourneyActionError) {
      await telegram.answerCallbackQuery({
        callbackQueryId: cb.id,
        text: 'Alert is expired or no longer active.',
      });
      return;
    }
    throw err;
  }

  summary.acknowledgedCount += 1;

  await telegram.answerCallbackQuery({
    callbackQueryId: cb.id,
    text: ackRes.updated
      ? 'Got it — acknowledged! Higher alerts remain active.'
      : 'Already acknowledged. Monitoring continues.',
  });

  const altRowLabel =
    journey.language === 'hinglish' ? 'Alternatives dekhein' : 'View Alternatives';

  await telegram
    .editMessageReplyMarkup({
      chatId,
      messageId: cb.message.message_id,
      replyMarkup: {
        inline_keyboard: [
          [{ text: 'Acknowledged ✓', callback_data: 'ack_done' }],
          [
            {
              text: altRowLabel,
              callback_data: buildAlternativesCallbackData({
                journeyId: parsed.journeyId,
                episode: parsed.episode,
                level: parsed.level,
              }),
            },
          ],
        ],
      },
    })
    .catch(() => {});
}

async function handleAlternativesCallback(params: {
  cb: TelegramCallbackQuery;
  parsed: {
    journeyId: string;
    episode: string;
    level: 'WATCH' | 'AT_RISK' | 'CRITICAL' | 'MISSED';
  };
  chatId: string;
  cbMsgId: number;
  repos: RepoBundle;
  telegram: ITelegramClient;
  nowIso: string;
  summary: TelegramPollSummary;
  alternativesDeps?: TelegramAlternativesDeps;
}): Promise<void> {
  const { cb, parsed, chatId, cbMsgId, repos, telegram, nowIso, summary, alternativesDeps } =
    params;

  const [journey, notifications] = await Promise.all([
    repos.journeys.getById(parsed.journeyId),
    repos.notifications.listByJourney(parsed.journeyId),
  ]);

  if (!journey || journey.telegramChatId !== chatId) {
    await telegram.answerCallbackQuery({
      callbackQueryId: cb.id,
      text: 'Unauthorized: this journey is not linked to your chat.',
      showAlert: true,
    });
    return;
  }

  const matchingChannelRecords = notifications.filter(
    (n) =>
      n.channel === 'TELEGRAM' &&
      n.episode === parsed.episode &&
      n.level === parsed.level &&
      n.alertKind !== 'UNKNOWN_NOTICE'
  );

  const sentMatch = matchingChannelRecords.find(
    (n) =>
      n.status === 'SENT' &&
      typeof n.telegramMessageId === 'number' &&
      Number.isInteger(n.telegramMessageId) &&
      n.telegramMessageId > 0 &&
      n.telegramMessageId === cbMsgId
  );

  if (!sentMatch) {
    const nowUtc = toUtcIso(nowIso);
    const activeSendInFlight = matchingChannelRecords.some(
      (n) =>
        n.status === 'CLAIMED' &&
        typeof n.claimExpiresAt === 'string' &&
        toUtcIso(n.claimExpiresAt) > nowUtc
    );
    if (activeSendInFlight) {
      throw new DeliveryConfirmationPendingError(
        `Telegram notification delivery confirmation pending for ${parsed.journeyId}:${parsed.episode}:${parsed.level}`
      );
    }

    await telegram.answerCallbackQuery({
      callbackQueryId: cb.id,
      text: 'Unauthorized or expired alert reference.',
      showAlert: true,
    });
    return;
  }

  const profile =
    (alternativesDeps?.profile ?? process.env.FOGMODE_PROFILE ?? 'demo').trim().toLowerCase();
  const elig = evaluateAlternativesEligibility(journey, nowIso, profile);
  if (!elig.eligible) {
    const msg =
      elig.reasonCode === 'TERMINAL_WINDOW_EXPIRED'
        ? 'Alternative search window (180 min) has ended for this journey.'
        : `Alternatives unavailable (${elig.reasonCode ?? journey.status}).`;
    await telegram.answerCallbackQuery({
      callbackQueryId: cb.id,
      text: msg,
    });
    return;
  }

  if (journey.status === 'ACTIVE') {
    if (!journey.alertState.episodeActive || journey.alertState.episodeId !== parsed.episode) {
      await telegram.answerCallbackQuery({
        callbackQueryId: cb.id,
        text: 'This alert episode is no longer active.',
      });
      return;
    }
  } else if (journey.status === 'RESOLVED_MISSED_CONFIRMED') {
    const isConfirmedMissedAlert =
      parsed.level === 'MISSED' &&
      (sentMatch.alertKind === 'MISSED_CONFIRMED' ||
        journey.lastRisk?.missedCertainty === 'CONFIRMED');
    if (!isConfirmedMissedAlert) {
      await telegram.answerCallbackQuery({
        callbackQueryId: cb.id,
        text: 'Unauthorized or mismatched confirmed missed alert reference.',
        showAlert: true,
      });
      return;
    }
  } else {
    await telegram.answerCallbackQuery({
      callbackQueryId: cb.id,
      text: `Unauthorized or unsupported journey status (${journey.status}) for alternatives.`,
      showAlert: true,
    });
    return;
  }

  // Answer callback promptly BEFORE potentially slow provider work
  await telegram.answerCallbackQuery({
    callbackQueryId: cb.id,
    text:
      journey.language === 'hinglish'
        ? 'Alternative trains check ho rahi hain...'
        : 'Checking alternative trains...',
  });

  const providers =
    alternativesDeps?.alternativesProviders ??
    createDefaultAlternativesProviders({
      profile,
      allowLocalRecordedFallback: alternativesDeps?.allowLocalRecordedFallback,
      privateSamplesDir: alternativesDeps?.privateSamplesDir,
      budgetRepo: repos.budget,
      proofCampaignRepo: repos.proofCampaign,
    });

  let replyText: string;
  try {
    const response = await getJourneyAlternatives(journey, repos, {
      nowIso,
      profile,
      allowLocalRecordedFallback: alternativesDeps?.allowLocalRecordedFallback,
      privateSamplesDir: alternativesDeps?.privateSamplesDir,
      alternativesProviders: providers,
      useCache: alternativesDeps?.useCache,
      maxUpstreamRequests: alternativesDeps?.maxUpstreamRequests,
    });
    replyText = formatTelegramAlternativesReply({ journey, response });
  } catch {
    replyText =
      journey.language === 'hinglish'
        ? `Alternative trains abhi check nahi ho paayin.\n\n${SEAT_DISCLAIMER}`
        : `Unable to check alternative trains right now.\n\n${SEAT_DISCLAIMER}`;
  }

  await telegram.sendMessage({
    chatId,
    text: replyText,
  });
  summary.alternativesCount = (summary.alternativesCount ?? 0) + 1;
}

/**
 * Polls Telegram `getUpdates` once, processes updates with durable `PROCESSING -> DONE / FAILED_*`
 * lease tracking, enforces private-chat + notification-reference callback authorization, and advances
 * the persisted poll offset strictly across contiguous completed or terminal updates.
 */
export async function pollTelegramOnce(params: {
  repos: RepoBundle;
  telegram: ITelegramClient;
  nowIso?: () => string;
  timeoutSeconds?: number;
  leaseFencing?: { ownerId: string; claimToken: string };
  requireLeaseFencing?: boolean;
  claimLeaseSeconds?: number;
  maxUpdateAttempts?: number;
  pendingConfirmationDelaySeconds?: number;
  pendingConfirmationMaxWaitSeconds?: number;
  maxPendingConfirmationPolls?: number;
  alternativesDeps?: TelegramAlternativesDeps;
}): Promise<TelegramPollSummary> {
  const tgRepo = params.repos.telegram;
  if (!tgRepo) {
    throw new Error('TelegramRepo is not available in RepoBundle.');
  }
  const currentNowIso = params.nowIso ?? (() => new Date().toISOString());
  const fenceArgs = params.leaseFencing;
  if (params.requireLeaseFencing && !fenceArgs) {
    throw new PollerLeaseLostError('Telegram poller requires active lease fencing.');
  }

  const assertLeaseOwnership = async (): Promise<TelegramPollerFencing | undefined> => {
    if (!fenceArgs) return undefined;
    const nowUtc = toUtcIso(currentNowIso());
    const lease = await tgRepo.getPollerLease();
    if (
      !lease ||
      lease.ownerId !== fenceArgs.ownerId ||
      lease.claimToken !== fenceArgs.claimToken ||
      lease.leaseExpiresAt <= nowUtc
    ) {
      throw new PollerLeaseLostError(
        `Telegram poller lease inactive or superseded for owner=${fenceArgs.ownerId}`
      );
    }
    return {
      ownerId: fenceArgs.ownerId,
      claimToken: fenceArgs.claimToken,
      nowUtcIso: nowUtc,
    };
  };

  await assertLeaseOwnership();
  const offset = await tgRepo.getPollOffset();
  const updates = await params.telegram.getUpdates({
    offset,
    timeoutSeconds: params.timeoutSeconds ?? 15,
    allowedUpdates: ['message', 'callback_query'],
  });
  await assertLeaseOwnership();

  const summary: TelegramPollSummary = {
    fetchedUpdates: updates.length,
    processedUpdates: 0,
    duplicateUpdatesSkipped: 0,
    terminalFailuresCount: 0,
    retryableFailuresCount: 0,
    boundJourneysCount: 0,
    acknowledgedCount: 0,
    alternativesCount: 0,
    stoppedCount: 0,
    nextOffset: offset,
    errors: [],
  };

  const sortedUpdates = [...updates].sort((a, b) => a.update_id - b.update_id);
  const claimLeaseSeconds = params.claimLeaseSeconds ?? DEFAULT_UPDATE_CLAIM_SECONDS;
  const maxUpdateAttempts = params.maxUpdateAttempts ?? DEFAULT_MAX_UPDATE_ATTEMPTS;
  const pendingDelaySeconds =
    params.pendingConfirmationDelaySeconds ?? DEFAULT_PENDING_CONFIRMATION_DELAY_SECONDS;
  const pendingMaxWaitSeconds =
    params.pendingConfirmationMaxWaitSeconds ?? DEFAULT_PENDING_CONFIRMATION_MAX_WAIT_SECONDS;
  const maxPendingPolls =
    params.maxPendingConfirmationPolls ?? DEFAULT_MAX_PENDING_CONFIRMATION_POLLS;
  let contiguousNextOffset = offset;
  let canAdvanceOffset = true;

  for (const upd of sortedUpdates) {
    await assertLeaseOwnership();

    const stepNow = currentNowIso();
    const stepUtc = toUtcIso(stepNow);
    const claimExpiresUtc = toUtcIso(
      new Date(Date.parse(stepUtc) + claimLeaseSeconds * 1000).toISOString()
    );
    const ttlEpoch = Math.floor(Date.parse(stepUtc) / 1000) + DEDUPE_TTL_SECONDS;
    const claimToken = randomUUID();

    const claimRes = await tgRepo.claimUpdateForProcessing({
      updateId: upd.update_id,
      claimToken,
      nowUtcIso: stepUtc,
      claimExpiresAtUtc: claimExpiresUtc,
      ttlEpochSeconds: ttlEpoch,
      maxAttempts: maxUpdateAttempts,
    });

    if (claimRes.status !== 'CLAIMED') {
      if (claimRes.status === 'ALREADY_DONE' || claimRes.status === 'ALREADY_TERMINAL') {
        summary.duplicateUpdatesSkipped += 1;
        if (canAdvanceOffset && upd.update_id >= contiguousNextOffset) {
          contiguousNextOffset = upd.update_id + 1;
        }
      } else {
        canAdvanceOffset = false;
      }
      continue;
    }

    const claimedAttempts = claimRes.attempts;
    const claimedMaxAttempts = claimRes.maxAttempts;
    const claimedPendingCount = claimRes.pendingConfirmationCount ?? 0;
    const claimedPendingSinceUtc = claimRes.pendingSinceUtc;
    const resumedFromPending = Boolean(claimRes.resumedFromPendingConfirmation);

    try {
      if (upd.message) {
        await handleBotMessage({
          msg: upd.message,
          repos: params.repos,
          telegram: params.telegram,
          nowIso: stepNow,
          summary,
        });
      }
      if (upd.callback_query) {
        await handleCallbackQuery({
          cb: upd.callback_query,
          repos: params.repos,
          telegram: params.telegram,
          nowIso: stepNow,
          summary,
          alternativesDeps: params.alternativesDeps,
        });
      }

      const doneFence = await assertLeaseOwnership();
      const doneOk = await tgRepo.completeUpdateProcessing({
        updateId: upd.update_id,
        claimToken,
        nowUtcIso: toUtcIso(currentNowIso()),
        outcome: 'DONE',
        ttlEpochSeconds: ttlEpoch,
        fencing: doneFence,
      });

      if (!doneOk) {
        canAdvanceOffset = false;
        continue;
      }

      summary.processedUpdates += 1;
      if (canAdvanceOffset && upd.update_id >= contiguousNextOffset) {
        contiguousNextOffset = upd.update_id + 1;
      }
    } catch (err) {
      if (err instanceof PollerLeaseLostError) {
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      const redacted = redactTelegramSecrets(msg);
      summary.errors.push(redacted);

      const errNowUtc = toUtcIso(currentNowIso());
      const failFence = await assertLeaseOwnership();

      if (err instanceof DeliveryConfirmationPendingError) {
        const pendingOriginUtc = claimedPendingSinceUtc ?? errNowUtc;
        const elapsedMs = Date.parse(errNowUtc) - Date.parse(pendingOriginUtc);
        const pendingTimedOut =
          elapsedMs >= pendingMaxWaitSeconds * 1000 ||
          claimedPendingCount + 1 >= maxPendingPolls;
        const pendingOutcome = pendingTimedOut ? 'FAILED_TERMINAL' : 'PENDING_CONFIRMATION';
        const nextAttemptAtUtc = pendingTimedOut
          ? undefined
          : toUtcIso(new Date(Date.parse(errNowUtc) + pendingDelaySeconds * 1000).toISOString());

        const pendingRecordedOk = await tgRepo.completeUpdateProcessing({
          updateId: upd.update_id,
          claimToken,
          nowUtcIso: errNowUtc,
          outcome: pendingOutcome,
          ttlEpochSeconds: ttlEpoch,
          nextAttemptAtUtc,
          pendingSinceUtc: pendingOriginUtc,
          errorMessage: pendingTimedOut ? 'Delivery confirmation wait timed out.' : redacted,
          fencing: failFence,
        });

        if (pendingOutcome === 'FAILED_TERMINAL') {
          if (pendingRecordedOk) {
            summary.terminalFailuresCount += 1;
            if (canAdvanceOffset && upd.update_id >= contiguousNextOffset) {
              contiguousNextOffset = upd.update_id + 1;
            }
          } else {
            canAdvanceOffset = false;
          }
        } else {
          summary.retryableFailuresCount += 1;
          canAdvanceOffset = false;
        }
        continue;
      }

      const effectiveAttempts = resumedFromPending ? claimedAttempts + 1 : claimedAttempts;
      const isExhausted = effectiveAttempts >= claimedMaxAttempts;
      const outcome = isExhausted ? 'FAILED_TERMINAL' : 'FAILED_RETRYABLE';
      const completeOk = await tgRepo.completeUpdateProcessing({
        updateId: upd.update_id,
        claimToken,
        nowUtcIso: errNowUtc,
        outcome,
        ttlEpochSeconds: ttlEpoch,
        errorMessage: redacted,
        fencing: failFence,
      });

      if (outcome === 'FAILED_TERMINAL') {
        if (completeOk) {
          summary.terminalFailuresCount += 1;
          if (canAdvanceOffset && upd.update_id >= contiguousNextOffset) {
            contiguousNextOffset = upd.update_id + 1;
          }
        } else {
          summary.errors.push(
            `Terminal completion rejected for update ${upd.update_id}; offset advancement blocked.`
          );
          canAdvanceOffset = false;
        }
      } else {
        summary.retryableFailuresCount += 1;
        canAdvanceOffset = false;
      }
    }
  }

  if (contiguousNextOffset > offset) {
    const offsetFence = await assertLeaseOwnership();
    await tgRepo.setPollOffset(contiguousNextOffset, currentNowIso(), offsetFence);
    summary.nextOffset = contiguousNextOffset;
  }

  return summary;
}
