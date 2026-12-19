import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import type { RepoBundle } from '../repositories/inMemoryRepo';
import { createDynamoClients } from '../repositories/dynamoClient';
import { createDynamoRepos } from '../repositories/dynamoRepo';
import { PollerLeaseLostError, toUtcIso } from '../repositories/timeUtils';
import { HttpTelegramClient, TelegramApiError, type ITelegramClient } from '../services/telegramClient';
import { loadTelegramConfig, redactTelegramSecrets } from '../services/telegramConfig';
import {
  pollTelegramOnce,
  type TelegramAlternativesDeps,
  type TelegramPollSummary,
} from '../services/telegramPollerService';
import { createDefaultAlternativesProviders } from '../services/alternativesProviders';
import {
  isProofModeExplicitlyRequested,
  resolveDefaultProofMetadataPath,
} from '../services/proofCampaign';

async function defaultSleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function addSecondsUtc(nowUtcIso: string, seconds: number): string {
  return toUtcIso(new Date(Date.parse(nowUtcIso) + seconds * 1000).toISOString());
}

export interface TelegramWorkerLoopOptions {
  repos: RepoBundle;
  telegram: ITelegramClient;
  ownerId?: string;
  nowIso?: () => string;
  sleepMs?: (ms: number) => Promise<void>;
  pollTimeoutSeconds?: number;
  leaseSeconds?: number;
  leaseContentionBackoffMs?: number;
  maxCycles?: number;
  runOnce?: boolean;
  stopOnLeaseLoss?: boolean;
  maxConsecutiveConflicts?: number;
  signalRef?: { shuttingDown: boolean };
  alternativesDeps?: TelegramAlternativesDeps;
  onSummary?: (summary: TelegramPollSummary) => void;
  onError?: (redactedMessage: string) => void;
}

export interface TelegramWorkerLoopStats {
  ownerId: string;
  cyclesAttempted: number;
  pollsCompleted: number;
  contendedCycles: number;
  leaseLostCount: number;
  conflictCount: number;
  releasedOnShutdown: boolean;
  stoppedReason:
    | 'RUN_ONCE'
    | 'MAX_CYCLES'
    | 'SHUTDOWN_SIGNAL'
    | 'LEASE_LOST'
    | 'CONFLICT_BACKOFF_LIMIT'
    | 'FATAL_ERROR';
}

/**
 * Single-active-owner Telegram worker loop backed by DynamoDB lease fencing,
 * periodic renewal during long-polling, bounded 409 Conflict backoff, and clean shutdown release.
 */
export async function runTelegramWorkerLoop(
  opts: TelegramWorkerLoopOptions
): Promise<TelegramWorkerLoopStats> {
  const tgRepo = opts.repos.telegram;
  if (!tgRepo) {
    throw new Error('TelegramRepo is required for telegram worker.');
  }

  const ownerId = opts.ownerId ?? `tg_worker_${randomUUID().slice(0, 8)}`;
  const currentNowIso = opts.nowIso ?? (() => new Date().toISOString());
  const sleep = opts.sleepMs ?? defaultSleep;
  const pollTimeoutSeconds = opts.pollTimeoutSeconds ?? (opts.runOnce ? 1 : 20);
  const leaseSeconds = Math.max(opts.leaseSeconds ?? 45, pollTimeoutSeconds + 20);
  const renewIntervalMs = Math.max(1000, Math.floor((leaseSeconds * 1000) / 3));
  const contentionBackoffMs = opts.leaseContentionBackoffMs ?? 2000;
  const maxConsecutiveConflicts = opts.maxConsecutiveConflicts ?? 6;
  const signalRef = opts.signalRef ?? { shuttingDown: false };

  let activeClaimToken: string | null = null;
  let cyclesAttempted = 0;
  let pollsCompleted = 0;
  let contendedCycles = 0;
  let leaseLostCount = 0;
  let conflictCount = 0;
  let consecutiveConflicts = 0;
  let errorStreak = 0;
  let releasedOnShutdown = false;
  let stoppedReason: TelegramWorkerLoopStats['stoppedReason'] = 'SHUTDOWN_SIGNAL';

  try {
    while (!signalRef.shuttingDown) {
      if (opts.maxCycles !== undefined && cyclesAttempted >= opts.maxCycles) {
        stoppedReason = 'MAX_CYCLES';
        break;
      }
      cyclesAttempted += 1;

      const nowUtc = toUtcIso(currentNowIso());
      const expUtc = addSecondsUtc(nowUtc, leaseSeconds);

      if (activeClaimToken) {
        const renewed = await tgRepo.renewPollerLease({
          ownerId,
          claimToken: activeClaimToken,
          nowUtcIso: nowUtc,
          leaseExpiresAtUtc: expUtc,
        });
        if (!renewed) {
          leaseLostCount += 1;
          activeClaimToken = null;
          if (opts.stopOnLeaseLoss) {
            stoppedReason = 'LEASE_LOST';
            break;
          }
        }
      }

      if (!activeClaimToken) {
        const candidateToken = randomUUID();
        const claimed = await tgRepo.claimPollerLease({
          ownerId,
          claimToken: candidateToken,
          nowUtcIso: nowUtc,
          leaseExpiresAtUtc: expUtc,
        });
        if (!claimed) {
          contendedCycles += 1;
          if (opts.runOnce) {
            stoppedReason = 'RUN_ONCE';
            break;
          }
          if (!signalRef.shuttingDown && (opts.maxCycles === undefined || cyclesAttempted < opts.maxCycles)) {
            await sleep(contentionBackoffMs);
          }
          continue;
        }
        activeClaimToken = candidateToken;
      }

      const tokenForPoll = activeClaimToken;
      const renewTimer = setInterval(() => {
        if (!activeClaimToken || signalRef.shuttingDown) return;
        const tNow = toUtcIso(currentNowIso());
        const tExp = addSecondsUtc(tNow, leaseSeconds);
        void tgRepo
          .renewPollerLease({
            ownerId,
            claimToken: tokenForPoll,
            nowUtcIso: tNow,
            leaseExpiresAtUtc: tExp,
          })
          .catch(() => {});
      }, renewIntervalMs);
      renewTimer.unref?.();

      try {
        const summary = await pollTelegramOnce({
          repos: opts.repos,
          telegram: opts.telegram,
          nowIso: currentNowIso,
          timeoutSeconds: pollTimeoutSeconds,
          leaseFencing: { ownerId, claimToken: tokenForPoll },
          requireLeaseFencing: true,
          alternativesDeps: opts.alternativesDeps,
        });
        pollsCompleted += 1;
        errorStreak = 0;
        consecutiveConflicts = 0;
        opts.onSummary?.(summary);
      } catch (err) {
        if (err instanceof PollerLeaseLostError) {
          leaseLostCount += 1;
          activeClaimToken = null;
          opts.onError?.(redactTelegramSecrets(err.message));
          if (opts.stopOnLeaseLoss || opts.runOnce) {
            stoppedReason = 'LEASE_LOST';
            break;
          }
          if (!signalRef.shuttingDown) {
            await sleep(contentionBackoffMs);
          }
          continue;
        }

        if (err instanceof TelegramApiError && err.isConflict) {
          conflictCount += 1;
          consecutiveConflicts += 1;
          opts.onError?.(redactTelegramSecrets(err.message));
          if (activeClaimToken) {
            await tgRepo.releasePollerLease({ ownerId, claimToken: activeClaimToken }).catch(() => {});
            activeClaimToken = null;
          }
          if (consecutiveConflicts >= maxConsecutiveConflicts || opts.runOnce) {
            stoppedReason = 'CONFLICT_BACKOFF_LIMIT';
            break;
          }
          const conflictDelayMs = Math.min(60_000, 5_000 * 2 ** Math.min(consecutiveConflicts - 1, 4));
          if (!signalRef.shuttingDown) {
            await sleep(conflictDelayMs);
          }
          continue;
        }

        errorStreak += 1;
        const msg = err instanceof Error ? err.message : String(err);
        opts.onError?.(redactTelegramSecrets(msg));
        const backoffMs = Math.min(30_000, 1000 * 2 ** Math.min(errorStreak, 5));
        if (!opts.runOnce && !signalRef.shuttingDown) {
          await sleep(backoffMs);
        }
      } finally {
        clearInterval(renewTimer);
      }

      if (opts.runOnce) {
        stoppedReason = 'RUN_ONCE';
        break;
      }
    }
  } finally {
    if (activeClaimToken) {
      releasedOnShutdown = await tgRepo
        .releasePollerLease({ ownerId, claimToken: activeClaimToken })
        .catch(() => false);
      activeClaimToken = null;
    }
  }

  return {
    ownerId,
    cyclesAttempted,
    pollsCompleted,
    contendedCycles,
    leaseLostCount,
    conflictCount,
    releasedOnShutdown,
    stoppedReason,
  };
}

async function main(): Promise<void> {
  const tgConfig = loadTelegramConfig();
  if (!tgConfig.enabled) {
    console.log(
      'Telegram poller disabled (TELEGRAM_BOT_TOKEN is unset or placeholder). Running in offline/dashboard-only mode.'
    );
    return;
  }

  const tableName = (process.env.DYNAMODB_TABLE_NAME ?? 'FogMode').trim();
  const { docClient } = createDynamoClients({
    endpoint: process.env.DYNAMODB_ENDPOINT ?? 'http://127.0.0.1:8000',
  });
  const repos = createDynamoRepos(docClient, tableName);
  const telegram = new HttpTelegramClient(tgConfig);
  const profile = await telegram.getMe();
  console.log(
    `Fog Mode Telegram worker connected to @${profile.username ?? tgConfig.botUsername} (table: ${tableName})`
  );

  const signalRef = { shuttingDown: false };
  const onSignal = (sig: string) => {
    if (!signalRef.shuttingDown) {
      signalRef.shuttingDown = true;
      console.log(`Received ${sig}; stopping Telegram long poller cleanly...`);
    }
  };
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('SIGTERM', () => onSignal('SIGTERM'));

  const runOnce = process.argv.includes('--once');
  const runtimeProfile = (process.env.FOGMODE_PROFILE ?? 'demo').trim().toLowerCase();
  const stats = await runTelegramWorkerLoop({
    repos,
    telegram,
    runOnce,
    alternativesDeps: {
      profile: runtimeProfile,
      alternativesProviders: createDefaultAlternativesProviders({
        profile: runtimeProfile,
        allowLocalRecordedFallback: runtimeProfile !== 'prod',
        budgetRepo: repos.budget,
        proofCampaignRepo: repos.proofCampaign,
        proofMetadataPath: resolveDefaultProofMetadataPath(),
        requireProofMetadataFile: isProofModeExplicitlyRequested(),
      }),
    },
    onSummary: (summary) => {
      if (summary.fetchedUpdates > 0 || summary.errors.length > 0) {
        console.log(JSON.stringify(summary));
      }
    },
    onError: (msg) => {
      console.error('Telegram poll cycle error:', msg);
    },
    signalRef,
  });

  console.log('Fog Mode Telegram worker stopped cleanly.', JSON.stringify(stats));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('Telegram worker failed:', redactTelegramSecrets(msg));
    process.exit(1);
  });
}
