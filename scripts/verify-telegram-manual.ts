import { DeleteTableCommand, type DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { GetCommand, PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { pathToFileURL } from 'node:url';
import { ensureFogModeTable } from '../backend/repositories/bootstrap';
import { createDynamoClients } from '../backend/repositories/dynamoClient';
import { createDynamoRepos } from '../backend/repositories/dynamoRepo';
import type { RepoBundle } from '../backend/repositories/inMemoryRepo';
import {
  SimulatedAlternativesProvider,
} from '../backend/services/alternativesProviders';
import { getJourneyAlternatives } from '../backend/services/alternativesService';
import { hashJourneyToken } from '../backend/services/authService';
import { createJourney } from '../backend/services/journeyService';
import { runMonitorTick } from '../backend/services/monitorService';
import { toIstIso } from '../backend/services/normaliser';
import { ScenarioProvider, SnapshotCoordinator } from '../backend/services/snapshotProviders';
import { HttpTelegramClient, type ITelegramClient } from '../backend/services/telegramClient';
import { loadTelegramConfig, redactTelegramSecrets } from '../backend/services/telegramConfig';
import { pollTelegramOnce } from '../backend/services/telegramPollerService';
import { decide, evaluate } from '../shared/engine';
import type { TrainSnapshot } from '../shared/types';

export const DEFAULT_MANUAL_TABLE = 'FogMode_tg_manual';

export const MANUAL_STAGES = [
  'prepare',
  'wait-bind',
  'send-critical',
  'verify-ack',
  'verify-alternatives',
  'send-missed',
  'cleanup',
] as const;

export type ManualStage = (typeof MANUAL_STAGES)[number];

export type ManualScenarioMode = 'escalate' | 'post-arrival';

export interface ManualVerifyState {
  journeyId: string;
  anchorRealIso: string;
  trainADate: string;
  trainBDate: string;
  destinationStation?: string;
  activeBindingCodeHash?: string;
  scenarioMode?: ManualScenarioMode;
  scenarioCritMs?: number;
}

export interface ParsedManualCliArgs {
  stage: ManualStage;
  scenario: ManualScenarioMode;
  destinationStation: string;
  dryRun: boolean;
  tableName: string;
}

export function formatIstDateYmd(epochMs: number): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(epochMs));
}

export function toIstIsoFromMs(epochMs: number): string {
  return toIstIso(new Date(epochMs).toISOString());
}

export function trainPairForScenario(scenario: ManualScenarioMode): {
  trainANumber: string;
  trainBNumber: string;
} {
  return scenario === 'post-arrival'
    ? { trainANumber: '99711', trainBNumber: '99712' }
    : { trainANumber: '99701', trainBNumber: '99702' };
}

/**
 * Generates coherent SIMULATED railway timestamps anchored cleanly to `anchorMs`
 * across any date or IST midnight rollover without fixed calendar assumptions.
 */
export function buildRelativeRailwayPair(params: {
  anchorMs: number;
  sourceUpdatedMs: number;
  fetchedMs: number;
  trainANumber?: string;
  trainBNumber?: string;
  trainADate: string;
  trainBDate: string;
  scheduledArrivalOffsetMinutes?: number;
  scheduledDepartureOffsetMinutes?: number;
  arrivalOffsetMinutes: number;
  arrivalProvenance: 'observed' | 'predicted';
  departureOffsetMinutes: number;
  departureProvenance: 'observed' | 'predicted';
}): Record<string, TrainSnapshot> {
  const trainANumber = params.trainANumber ?? '99701';
  const trainBNumber = params.trainBNumber ?? '99702';
  const schedArrMs = params.anchorMs + (params.scheduledArrivalOffsetMinutes ?? 1) * 60_000;
  const arrMs = params.anchorMs + params.arrivalOffsetMinutes * 60_000;
  const schedDepMs = params.anchorMs + (params.scheduledDepartureOffsetMinutes ?? 20) * 60_000;
  const depMs = params.anchorMs + params.departureOffsetMinutes * 60_000;
  const sourceUpdatedAt = toIstIsoFromMs(params.sourceUpdatedMs);
  const fetchedAt = toIstIsoFromMs(params.fetchedMs);

  return {
    [`${trainANumber}#${params.trainADate}`]: {
      trainNumber: trainANumber,
      startDate: params.trainADate,
      calls: [
        {
          stationCode: 'PNBE',
          scheduledArrival: toIstIsoFromMs(schedArrMs),
          arrival: { at: toIstIsoFromMs(arrMs), provenance: params.arrivalProvenance },
        },
      ],
      sourceUpdatedAt,
      fetchedAt,
      label: 'SIMULATED',
      source: 'simulated',
    },
    [`${trainBNumber}#${params.trainBDate}`]: {
      trainNumber: trainBNumber,
      startDate: params.trainBDate,
      calls: [
        {
          stationCode: 'PNBE',
          scheduledDeparture: toIstIsoFromMs(schedDepMs),
          departure: { at: toIstIsoFromMs(depMs), provenance: params.departureProvenance },
        },
      ],
      sourceUpdatedAt,
      fetchedAt,
      label: 'SIMULATED',
      source: 'simulated',
    },
  };
}

export function parseManualVerifyArgs(argv: string[]): ParsedManualCliArgs {
  let stage: ManualStage | undefined;
  let scenario: ManualScenarioMode = 'escalate';
  let destinationStation = 'NDLS';
  let dryRun = false;
  let tableName = DEFAULT_MANUAL_TABLE;

  for (let i = 0; i < argv.length; i++) {
    const token = (argv[i] ?? '').trim();
    if (!token) continue;
    if (token === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (token === '--scenario') {
      const next = (argv[++i] ?? '').trim().toLowerCase();
      if (next !== 'escalate' && next !== 'post-arrival') {
        throw new Error('--scenario must be "escalate" or "post-arrival".');
      }
      scenario = next;
      continue;
    }
    if (token === '--destination') {
      const next = (argv[++i] ?? '').trim().toUpperCase();
      if (!/^[A-Z0-9]{2,10}$/.test(next) || next === 'PNBE') {
        throw new Error('--destination must be a valid station code differing from PNBE.');
      }
      destinationStation = next;
      continue;
    }
    if (token === '--table') {
      const next = (argv[++i] ?? '').trim();
      if (!next) throw new Error('--table requires a table name.');
      tableName = next;
      continue;
    }
    const clean = token.replace(/^--/, '').toLowerCase() as ManualStage;
    if ((MANUAL_STAGES as readonly string[]).includes(clean)) {
      stage = clean;
      continue;
    }
    throw new Error(`Unknown argument: "${token}"`);
  }

  if (!stage) {
    throw new Error(
      `Missing or invalid stage. Expected one of: ${MANUAL_STAGES.join(', ')}`
    );
  }
  if (tableName !== DEFAULT_MANUAL_TABLE) {
    throw new Error(
      `Refusing non-manual table "${tableName}". Only the isolated "${DEFAULT_MANUAL_TABLE}" table is permitted.`
    );
  }

  return { stage, scenario, destinationStation, dryRun, tableName };
}

export interface ManualVerifyDeps {
  repos: RepoBundle;
  telegram: ITelegramClient;
  realNowMs: () => number;
  sleepMs?: (ms: number) => Promise<void>;
  ensureTable: (tableName: string) => Promise<void>;
  deleteTable: (tableName: string) => Promise<{ alreadyAbsent: boolean } | void>;
  loadState: (tableName: string) => Promise<ManualVerifyState | null>;
  saveState: (tableName: string, state: ManualVerifyState) => Promise<void>;
  flushInitialTelegramUpdates?: boolean;
  waitPollIterations?: number;
}

async function forceDueAt(
  repos: RepoBundle,
  journeyId: string,
  owner: string,
  nowMs: number
): Promise<void> {
  const j = await repos.journeys.getById(journeyId);
  if (!j || j.status !== 'ACTIVE') return;
  const nowIso = toIstIsoFromMs(nowMs);
  const nextMs = Date.parse(j.nextCheckAt);
  if (!Number.isNaN(nextMs) && nextMs <= nowMs) return;
  const claimMs = Number.isNaN(nextMs) ? nowMs : Math.max(nowMs, nextMs);
  const claimIso = toIstIsoFromMs(claimMs);
  const lease = await repos.journeys.claimLease(
    journeyId,
    owner,
    claimIso,
    toIstIsoFromMs(claimMs + 60_000)
  );
  if (!lease) return;
  await repos.journeys.updateAfterEvaluation(journeyId, {
    leaseToken: lease,
    nowIso: claimIso,
    alertState: j.alertState,
    lastRisk: j.lastRisk ?? {
      level: 'UNKNOWN',
      reasons: [],
      dataLabel: 'SIMULATED',
      evaluatedAt: nowIso,
      stale: false,
    },
    nextCheckAt: nowIso,
    updatedAt: nowIso,
  });
}

export async function runManualVerifyCommand(
  args: ParsedManualCliArgs,
  deps: ManualVerifyDeps
): Promise<Record<string, unknown>> {
  const realNowIsoFn = () => toIstIsoFromMs(deps.realNowMs());
  const sleep = deps.sleepMs ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));

  if (args.stage === 'cleanup') {
    if (args.tableName !== DEFAULT_MANUAL_TABLE) {
      throw new Error(`Refusing cleanup on non-manual table "${args.tableName}".`);
    }
    if (args.dryRun) {
      return { status: 'DRY_RUN_CLEANUP', tableName: args.tableName, realTelegramMessagesSent: 0 };
    }
    const delRes = await deps.deleteTable(args.tableName);
    const alreadyAbsent = Boolean(delRes && delRes.alreadyAbsent);
    return {
      status: 'CLEANED_UP',
      deletedTable: args.tableName,
      alreadyAbsent,
      realTelegramMessagesSent: 0,
    };
  }

  if (args.stage === 'prepare') {
    const profile = args.dryRun
      ? { id: 0, is_bot: true, username: 'FogModeAlertsBot' }
      : await deps.telegram.getMe();

    if (!args.dryRun) {
      await deps.ensureTable(args.tableName);
    }

    const nowMs = deps.realNowMs();
    const realNowIso = toIstIsoFromMs(nowMs);

    // Invalidate any prior outstanding binding link and stop any superseded test journey for this session
    const prevState = await deps.loadState(args.tableName).catch(() => null);
    let invalidatedPreviousCode = false;
    if (prevState?.activeBindingCodeHash && deps.repos.telegram) {
      invalidatedPreviousCode = await deps.repos.telegram.invalidateBindingCode(
        prevState.activeBindingCodeHash,
        realNowIso
      );
    }
    if (prevState?.journeyId) {
      await deps.repos.journeys.stop(prevState.journeyId, realNowIso).catch(() => {});
    }

    if (deps.flushInitialTelegramUpdates !== false && !args.dryRun && deps.repos.telegram) {
      const existing = await deps.telegram.getUpdates({ offset: 0, timeoutSeconds: 0 });
      if (existing.length > 0) {
        const nextOffset = existing[existing.length - 1]!.update_id + 1;
        await deps.repos.telegram.setPollOffset(nextOffset, realNowIso);
      }
    }

    const trainADate = formatIstDateYmd(nowMs);
    const trainBDate = formatIstDateYmd(nowMs + 27 * 60_000);
    const { trainANumber, trainBNumber } = trainPairForScenario(args.scenario);

    const created = await createJourney(
      {
        trainANumber,
        trainADate,
        trainBNumber,
        trainBDate,
        interchangeStation: 'PNBE',
        destinationStation: args.destinationStation,
        profilePreset: 'luggage',
        language: 'en',
        dataMode: 'SIMULATED',
      },
      deps.repos,
      {
        nowIso: realNowIso,
        botUsername: profile.username ?? 'FogModeAlertsBot',
      }
    );

    const rawCode = created.telegramDeepLink.split('?start=')[1] ?? '';
    const activeBindingCodeHash = rawCode ? hashJourneyToken(rawCode) : undefined;

    await deps.saveState(args.tableName, {
      journeyId: created.journeyId,
      anchorRealIso: realNowIso,
      trainADate,
      trainBDate,
      destinationStation: args.destinationStation,
      activeBindingCodeHash,
      scenarioMode: args.scenario,
    });

    return {
      status: args.dryRun ? 'DRY_RUN_READY' : 'READY_FOR_USER_LINK',
      botUsername: `@${profile.username ?? 'FogModeAlertsBot'}`,
      isolatedTable: args.tableName,
      journeyId: created.journeyId,
      trainADate,
      trainBDate,
      destinationStation: args.destinationStation,
      realCreatedAt: realNowIso,
      expiresAt: created.telegramLinkExpiresAt,
      invalidatedPreviousCode,
      telegramDeepLink: created.telegramDeepLink,
      expectedRealTelegramMessagesSent: 0,
      nextCommand: 'node --env-file-if-exists=.env --import tsx scripts/verify-telegram-manual.ts wait-bind',
    };
  }

  const state = await deps.loadState(args.tableName);
  if (!state) {
    throw new Error('No active manual verification journey found. Run "prepare" first.');
  }
  const { journeyId, trainADate, trainBDate } = state;

  if (args.stage === 'wait-bind') {
    const maxIters = deps.waitPollIterations ?? 18;
    for (let i = 0; i < maxIters; i++) {
      await pollTelegramOnce({
        repos: deps.repos,
        telegram: deps.telegram,
        nowIso: realNowIsoFn,
        timeoutSeconds: args.dryRun ? 0 : 5,
      });
      const j = await deps.repos.journeys.getById(journeyId);
      if (j?.telegramChatId) {
        return {
          status: 'TELEGRAM_BOUND',
          journeyId,
          telegramLinked: true,
          realBoundAt: realNowIsoFn(),
          expectedRealTelegramMessagesSent: 1,
          nextCommand:
            'node --env-file-if-exists=.env --import tsx scripts/verify-telegram-manual.ts send-critical',
        };
      }
      if (!args.dryRun && i + 1 < maxIters) {
        await sleep(250);
      }
    }
    throw new Error('Timed out waiting for Telegram /start binding.');
  }

  const journey = await deps.repos.journeys.getById(journeyId);
  if (!journey) {
    throw new Error(`Journey ${journeyId} missing from ${args.tableName}.`);
  }
  if (!journey.telegramChatId) {
    throw new Error('Journey is not bound to Telegram yet. Run "wait-bind" first.');
  }

  if (args.stage === 'send-critical') {
    const realMs = deps.realNowMs();
    const realNowIso = toIstIsoFromMs(realMs);
    const activeScenario: ManualScenarioMode =
      args.scenario === 'post-arrival' || state.scenarioMode === 'post-arrival'
        ? 'post-arrival'
        : 'escalate';

    // Coherent timeline:
    // - 'escalate' (default): BOTH etaA (+6m) and etdB (+20m) are PREDICTED -> CRITICAL (never observed yet!),
    //   allowing later frame at T_crit + 28m to confirm B observed at +20m and A observed late at +24m.
    // - 'post-arrival': independent demo where A arrived observed 13m ago and B departs predicted in +9m.
    const pair = trainPairForScenario(activeScenario);
    const snapshots =
      activeScenario === 'post-arrival'
        ? buildRelativeRailwayPair({
            anchorMs: realMs,
            sourceUpdatedMs: realMs - 5_000,
            fetchedMs: realMs,
            ...pair,
            trainADate,
            trainBDate,
            scheduledArrivalOffsetMinutes: -15,
            scheduledDepartureOffsetMinutes: 27,
            arrivalOffsetMinutes: -13,
            arrivalProvenance: 'observed',
            departureOffsetMinutes: 9,
            departureProvenance: 'predicted',
          })
        : buildRelativeRailwayPair({
            anchorMs: realMs,
            sourceUpdatedMs: realMs - 5_000,
            fetchedMs: realMs,
            ...pair,
            trainADate,
            trainBDate,
            scheduledArrivalOffsetMinutes: 1,
            scheduledDepartureOffsetMinutes: 20,
            arrivalOffsetMinutes: 6,
            arrivalProvenance: 'predicted',
            departureOffsetMinutes: 20,
            departureProvenance: 'predicted',
          });

    await deps.saveState(args.tableName, {
      ...state,
      scenarioMode: activeScenario,
      scenarioCritMs: realMs,
    });

    await forceDueAt(deps.repos, journeyId, 'manual-prep', realMs);

    const summary = await runMonitorTick(
      { scheduledAt: realNowIso },
      {
        repos: deps.repos,
        coordinator: new SnapshotCoordinator(
          deps.repos.snapshots,
          new ScenarioProvider([{ simulatedNowIso: realNowIso, snapshots }])
        ),
        telegramClient: args.dryRun ? undefined : deps.telegram,
        nowIso: realNowIsoFn,
        bypassSnapshotCache: true,
      }
    );

    return {
      status: args.dryRun ? 'DRY_RUN_CRITICAL' : 'CRITICAL_SENT',
      scenarioMode: activeScenario,
      journeyId,
      realEvaluatedAt: realNowIso,
      intentsClaimedCount: summary.intentsClaimedCount,
      outboxSentCount: summary.outboxSummary?.sentCount ?? 0,
      expectedRealTelegramMessagesSent: args.dryRun ? 0 : 1,
      nextCommand:
        'Tap "Got it" in Telegram, then run: node --env-file-if-exists=.env --import tsx scripts/verify-telegram-manual.ts verify-ack',
    };
  }

  const activeScenario: ManualScenarioMode = state.scenarioMode ?? 'escalate';
  const critAnchorMs = state.scenarioCritMs ?? Date.parse(state.anchorRealIso);

  if (args.stage === 'verify-ack') {
    const maxIters = deps.waitPollIterations ?? 12;
    let acked = await deps.repos.ack.get(journeyId);
    for (let i = 0; i < maxIters && (!acked || acked.ackedLevel !== 'CRITICAL'); i++) {
      await pollTelegramOnce({
        repos: deps.repos,
        telegram: deps.telegram,
        nowIso: realNowIsoFn,
        timeoutSeconds: args.dryRun ? 0 : 5,
        alternativesDeps: {
          profile: 'demo',
          allowLocalRecordedFallback: false,
          alternativesProviders: {
            SIMULATED: new SimulatedAlternativesProvider({
              anchorBaseIso: state.anchorRealIso,
            }),
          },
        },
      });
      acked = await deps.repos.ack.get(journeyId);
      if (acked?.ackedLevel === 'CRITICAL') break;
    }
    if (!acked || acked.ackedLevel !== 'CRITICAL') {
      throw new Error('Timed out waiting for Got it CRITICAL acknowledgement callback.');
    }

    const afterAckJourney = (await deps.repos.journeys.getById(journeyId))!;

    // 1. Duplicate logical tick suppression check (replays send-critical scheduledAt -> 0 notifications)
    await forceDueAt(deps.repos, journeyId, 'manual-verify-dup', deps.realNowMs());
    const dupRes = await runMonitorTick(
      { scheduledAt: afterAckJourney.lastTickScheduledAt },
      {
        repos: deps.repos,
        coordinator: new SnapshotCoordinator(
          deps.repos.snapshots,
          new ScenarioProvider([{ simulatedNowIso: realNowIsoFn(), snapshots: {} }])
        ),
        telegramClient: args.dryRun ? undefined : deps.telegram,
        nowIso: realNowIsoFn,
        bypassSnapshotCache: true,
      }
    );

    // 2. Acknowledged CRITICAL repeat suppression check (new monotonic tick + fresh sourceUpdatedAt -> 0 notifications)
    const repeatRealMs = deps.realNowMs();
    const lastSchedMs = afterAckJourney.lastTickScheduledAt
      ? Date.parse(afterAckJourney.lastTickScheduledAt)
      : repeatRealMs;
    const nextLogicalTickIso = toIstIsoFromMs(Math.max(repeatRealMs, lastSchedMs + 60_000));
    const repeatRealIso = toIstIsoFromMs(repeatRealMs);
    await forceDueAt(deps.repos, journeyId, 'manual-verify-ack', repeatRealMs);

    // Keep scenario anchor consistent: predicted arrivals/departures in 'escalate', immutable observed arrival in 'post-arrival'
    const activePair = trainPairForScenario(activeScenario);
    const repeatSnapshots =
      activeScenario === 'post-arrival'
        ? buildRelativeRailwayPair({
            anchorMs: critAnchorMs,
            sourceUpdatedMs: repeatRealMs,
            fetchedMs: repeatRealMs,
            ...activePair,
            trainADate,
            trainBDate,
            scheduledArrivalOffsetMinutes: -15,
            scheduledDepartureOffsetMinutes: 27,
            arrivalOffsetMinutes: -13,
            arrivalProvenance: 'observed',
            departureOffsetMinutes: 8,
            departureProvenance: 'predicted',
          })
        : buildRelativeRailwayPair({
            anchorMs: critAnchorMs,
            sourceUpdatedMs: repeatRealMs,
            fetchedMs: repeatRealMs,
            ...activePair,
            trainADate,
            trainBDate,
            scheduledArrivalOffsetMinutes: 1,
            scheduledDepartureOffsetMinutes: 20,
            arrivalOffsetMinutes: 7, // slipped 1 min while still predicted!
            arrivalProvenance: 'predicted',
            departureOffsetMinutes: 20,
            departureProvenance: 'predicted',
          });

    const repeatRes = await runMonitorTick(
      { scheduledAt: nextLogicalTickIso },
      {
        repos: deps.repos,
        coordinator: new SnapshotCoordinator(
          deps.repos.snapshots,
          new ScenarioProvider([{ simulatedNowIso: repeatRealIso, snapshots: repeatSnapshots }])
        ),
        telegramClient: args.dryRun ? undefined : deps.telegram,
        nowIso: realNowIsoFn,
        bypassSnapshotCache: true,
      }
    );

    // 3. Dry-check MISSED_CONFIRMED policy eligibility on the coherent escalation timeline (0 extra real messages sent!)
    const simMissedMs = critAnchorMs + 28 * 60_000;
    const simMissedIso = toIstIsoFromMs(simMissedMs);
    const missedSnaps = buildRelativeRailwayPair({
      anchorMs: critAnchorMs,
      sourceUpdatedMs: simMissedMs - 5_000,
      fetchedMs: simMissedMs,
      trainADate,
      trainBDate,
      scheduledArrivalOffsetMinutes: 1,
      scheduledDepartureOffsetMinutes: 20,
      arrivalOffsetMinutes: 24, // First observed arrival occurs at T_crit+24m (4 min AFTER B departed at T_crit+20m)
      arrivalProvenance: 'observed',
      departureOffsetMinutes: 20, // Matches earlier +20m predicted departure!
      departureProvenance: 'observed',
    });
    const missedEval = evaluate({
      trainA: missedSnaps[`99701#${trainADate}`]!,
      trainB: missedSnaps[`99702#${trainBDate}`]!,
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now: simMissedIso,
      mode: 'live',
    });
    const afterRepeatJourney = (await deps.repos.journeys.getById(journeyId))!;
    const missedDecision = decide({
      previousState: afterRepeatJourney.alertState,
      evaluation: missedEval,
      sourceUpdatedAtA: missedEval.sourceUpdatedAtA,
      sourceUpdatedAtB: missedEval.sourceUpdatedAtB,
      now: simMissedIso,
      journeyStatus: afterRepeatJourney.status,
      journeyCreatedAt: afterRepeatJourney.createdAt,
      scheduledArrivalA: missedEval.scheduledArrivalA,
      scheduledDepartureB: missedEval.scheduledDepartureB,
      expectedDepartureB: missedEval.etdB?.at,
      ack: acked,
      hasDeliveredAlertInEpisode: true,
    });

    if (
      dupRes.skippedDuplicateOrStaleCount !== 1 ||
      repeatRes.intentsClaimedCount !== 0 ||
      missedEval.level !== 'MISSED' ||
      missedEval.missedCertainty !== 'CONFIRMED' ||
      !missedDecision.shouldNotify ||
      missedDecision.alertKind !== 'MISSED_CONFIRMED'
    ) {
      throw new Error(
        `ACK verification invariant failed: dup=${dupRes.skippedDuplicateOrStaleCount}, repeatIntents=${repeatRes.intentsClaimedCount}, missed=${missedDecision.alertKind}`
      );
    }

    return {
      status: 'ACK_AND_SUPPRESSION_VERIFIED',
      scenarioMode: activeScenario,
      journeyId,
      ackedLevel: acked.ackedLevel,
      ackedAt: acked.ackedAt,
      duplicateTickSkipped: dupRes.skippedDuplicateOrStaleCount,
      repeatCriticalSuppressedIntents: repeatRes.intentsClaimedCount,
      higherSeverityMissedEligible: missedDecision.shouldNotify,
      higherSeverityMissedAlertKind: missedDecision.alertKind,
      additionalRealTelegramMessagesSent: 0,
      optionalAlternativesCommand:
        'Tap "View Alternatives" in Telegram, then run: node --env-file-if-exists=.env --import tsx scripts/verify-telegram-manual.ts verify-alternatives',
      optionalLiveEscalationCommand:
        activeScenario === 'escalate'
          ? 'node --env-file-if-exists=.env --import tsx scripts/verify-telegram-manual.ts send-missed'
          : undefined,
      nextCommand:
        'node --env-file-if-exists=.env --import tsx scripts/verify-telegram-manual.ts verify-alternatives',
    };
  }

  if (args.stage === 'verify-alternatives') {
    if (!journey.destinationStation) {
      throw new Error(
        `Journey ${journeyId} is missing destinationStation; re-run "prepare" before verify-alternatives.`
      );
    }

    const realMs = deps.realNowMs();
    const realNowIso = toIstIsoFromMs(realMs);
    const activePair = trainPairForScenario(activeScenario);
    const simAltProvider = new SimulatedAlternativesProvider({
      anchorBaseIso: state.anchorRealIso,
    });
    const simulatedAltDeps = {
      profile: 'demo',
      allowLocalRecordedFallback: false,
      useCache: false,
      alternativesProviders: {
        SIMULATED: simAltProvider,
      },
    };

    // Refresh SIMULATED snapshot TTL if expired while staying strictly faithful to the active scenario.
    if (journey.status === 'ACTIVE') {
      const snapNowEpoch = Math.floor(realMs / 1000);
      const [existingA, existingB] = await Promise.all([
        deps.repos.snapshots.get(activePair.trainANumber, trainADate, 'SIMULATED', snapNowEpoch),
        deps.repos.snapshots.get(activePair.trainBNumber, trainBDate, 'SIMULATED', snapNowEpoch),
      ]);
      if (!existingA || !existingB) {
        const refreshedPair =
          activeScenario === 'post-arrival'
            ? buildRelativeRailwayPair({
                anchorMs: critAnchorMs,
                sourceUpdatedMs: realMs - 5_000,
                fetchedMs: realMs,
                ...activePair,
                trainADate,
                trainBDate,
                scheduledArrivalOffsetMinutes: -15,
                scheduledDepartureOffsetMinutes: 27,
                arrivalOffsetMinutes: -13,
                arrivalProvenance: 'observed',
                departureOffsetMinutes: 9,
                departureProvenance: 'predicted',
              })
            : buildRelativeRailwayPair({
                anchorMs: critAnchorMs,
                sourceUpdatedMs: realMs - 5_000,
                fetchedMs: realMs,
                ...activePair,
                trainADate,
                trainBDate,
                scheduledArrivalOffsetMinutes: 1,
                scheduledDepartureOffsetMinutes: 20,
                arrivalOffsetMinutes: 7,
                arrivalProvenance: 'predicted',
                departureOffsetMinutes: 20,
                departureProvenance: 'predicted',
              });
        const ttlEpoch = snapNowEpoch + 600;
        for (const snap of Object.values(refreshedPair)) {
          await deps.repos.snapshots.put(snap, ttlEpoch, snapNowEpoch);
        }
      }
    }

    if (args.dryRun) {
      const preview = await getJourneyAlternatives(journey, deps.repos, {
        nowIso: realNowIso,
        profile: 'demo',
        allowLocalRecordedFallback: false,
        useCache: false,
        alternativesProviders: { SIMULATED: simAltProvider },
      });
      return {
        status: 'DRY_RUN_ALTERNATIVES',
        scenarioMode: activeScenario,
        journeyId,
        destinationStation: journey.destinationStation,
        dataLabel: preview.dataLabel,
        availability: preview.availability,
        alternativesReturned: preview.alternatives.length,
        telegramTopCount: Math.min(3, preview.alternatives.length),
        expectedRealTelegramMessagesSent: 0,
        upstreamRequests: 0,
        nextCommand:
          'node --env-file-if-exists=.env --import tsx scripts/verify-telegram-manual.ts cleanup',
      };
    }

    const ackBefore = await deps.repos.ack.get(journeyId);
    const statusBefore = journey.status;
    const maxIters = deps.waitPollIterations ?? 12;
    let handledAlternatives = 0;

    for (let i = 0; i < maxIters && handledAlternatives === 0; i++) {
      const pollRes = await pollTelegramOnce({
        repos: deps.repos,
        telegram: deps.telegram,
        nowIso: realNowIsoFn,
        timeoutSeconds: 5,
        alternativesDeps: simulatedAltDeps,
      });
      handledAlternatives += pollRes.alternativesCount ?? 0;
      if (handledAlternatives > 0) break;
      if (i + 1 < maxIters) {
        await sleep(250);
      }
    }

    if (handledAlternatives === 0) {
      throw new Error('Timed out waiting for Telegram "View Alternatives" callback.');
    }

    const [journeyAfter, ackAfter] = await Promise.all([
      deps.repos.journeys.getById(journeyId),
      deps.repos.ack.get(journeyId),
    ]);
    if (!journeyAfter || journeyAfter.status !== statusBefore) {
      throw new Error(
        `Alternatives callback unexpectedly changed journey status from ${statusBefore} to ${journeyAfter?.status}.`
      );
    }
    if (
      (ackBefore?.ackedLevel ?? null) !== (ackAfter?.ackedLevel ?? null) ||
      (ackBefore?.ackedAt ?? null) !== (ackAfter?.ackedAt ?? null)
    ) {
      throw new Error('Alternatives callback unexpectedly altered ACK state.');
    }

    return {
      status: 'ALTERNATIVES_VERIFIED',
      scenarioMode: activeScenario,
      journeyId,
      destinationStation: journeyAfter.destinationStation,
      dataLabel: 'SIMULATED',
      journeyStatusAfter: journeyAfter.status,
      ackedLevelPreserved: ackAfter?.ackedLevel ?? null,
      ackedAtPreserved: ackAfter?.ackedAt ?? null,
      alternativesCallbacksHandled: handledAlternatives,
      expectedRealTelegramMessagesSent: handledAlternatives,
      upstreamRequests: 0,
      optionalLiveEscalationCommand:
        journeyAfter.status === 'ACTIVE' && activeScenario === 'escalate'
          ? 'node --env-file-if-exists=.env --import tsx scripts/verify-telegram-manual.ts send-missed'
          : undefined,
      nextCommand:
        'node --env-file-if-exists=.env --import tsx scripts/verify-telegram-manual.ts cleanup',
    };
  }

  // Optional explicit live MISSED_CONFIRMED escalation stage (strictly refuses contradictory rewrite of post-arrival scenario)
  if (activeScenario === 'post-arrival') {
    throw new Error(
      'Cannot trigger send-missed on post-arrival scenario because incoming arrival is already observed prior to connecting departure.'
    );
  }
  const simMissedMs = Math.max(deps.realNowMs(), critAnchorMs + 28 * 60_000);
  const simMissedIso = toIstIsoFromMs(simMissedMs);
  const lastSchedMs = journey.lastTickScheduledAt ? Date.parse(journey.lastTickScheduledAt) : simMissedMs;
  const nextTickIso = toIstIsoFromMs(Math.max(simMissedMs, lastSchedMs + 120_000));
  const missedSnapshots = buildRelativeRailwayPair({
    anchorMs: critAnchorMs,
    sourceUpdatedMs: simMissedMs - 5_000,
    fetchedMs: simMissedMs,
    trainADate,
    trainBDate,
    scheduledArrivalOffsetMinutes: 1,
    scheduledDepartureOffsetMinutes: 20,
    arrivalOffsetMinutes: 24, // Observed 4 min AFTER connecting train departed at +20m
    arrivalProvenance: 'observed',
    departureOffsetMinutes: 20,
    departureProvenance: 'observed',
  });
  await forceDueAt(deps.repos, journeyId, 'manual-send-missed', simMissedMs);
  const missedRes = await runMonitorTick(
    { scheduledAt: nextTickIso },
    {
      repos: deps.repos,
      coordinator: new SnapshotCoordinator(
        deps.repos.snapshots,
        new ScenarioProvider([{ simulatedNowIso: simMissedIso, snapshots: missedSnapshots }])
      ),
      telegramClient: args.dryRun ? undefined : deps.telegram,
      nowIso: () => simMissedIso,
      bypassSnapshotCache: true,
    }
  );
  return {
    status: args.dryRun ? 'DRY_RUN_MISSED' : 'MISSED_CONFIRMED_SENT',
    journeyId,
    simulatedEvaluationTime: simMissedIso,
    outboxSentCount: missedRes.outboxSummary?.sentCount ?? 0,
    expectedRealTelegramMessagesSent: args.dryRun ? 0 : 1,
    nextCommand:
      'node --env-file-if-exists=.env --import tsx scripts/verify-telegram-manual.ts cleanup',
  };
}

function makeDynamoManualDeps(
  baseClient: DynamoDBClient,
  docClient: DynamoDBDocumentClient,
  tableName: string,
  telegram: ITelegramClient
): ManualVerifyDeps {
  const repos = createDynamoRepos(docClient, tableName);
  return {
    repos,
    telegram,
    realNowMs: () => Date.now(),
    ensureTable: async (tbl) => {
      await ensureFogModeTable(baseClient, tbl);
    },
    deleteTable: async (tbl) => {
      if (tbl !== DEFAULT_MANUAL_TABLE) {
        throw new Error(`Refusing to delete non-manual table "${tbl}".`);
      }
      try {
        await baseClient.send(new DeleteTableCommand({ TableName: tbl }));
        return { alreadyAbsent: false };
      } catch (err) {
        if (err instanceof Error && err.name === 'ResourceNotFoundException') {
          return { alreadyAbsent: true };
        }
        throw err;
      }
    },
    loadState: async (tbl) => {
      const res = await docClient.send(
        new GetCommand({
          TableName: tbl,
          Key: { PK: 'MANUAL_VERIFY', SK: 'STATE' },
          ConsistentRead: true,
        })
      );
      if (!res.Item || typeof res.Item.journeyId !== 'string') return null;
      return {
        journeyId: res.Item.journeyId,
        anchorRealIso: String(res.Item.anchorRealIso ?? ''),
        trainADate: String(res.Item.trainADate ?? ''),
        trainBDate: String(res.Item.trainBDate ?? ''),
        activeBindingCodeHash:
          typeof res.Item.activeBindingCodeHash === 'string'
            ? res.Item.activeBindingCodeHash
            : undefined,
        scenarioMode:
          res.Item.scenarioMode === 'post-arrival' || res.Item.scenarioMode === 'escalate'
            ? res.Item.scenarioMode
            : undefined,
        destinationStation:
          typeof res.Item.destinationStation === 'string'
            ? res.Item.destinationStation
            : undefined,
        scenarioCritMs:
          typeof res.Item.scenarioCritMs === 'number' ? res.Item.scenarioCritMs : undefined,
      };
    },
    saveState: async (tbl, state) => {
      await docClient.send(
        new PutCommand({
          TableName: tbl,
          Item: { PK: 'MANUAL_VERIFY', SK: 'STATE', ...state },
        })
      );
    },
  };
}

async function main(): Promise<void> {
  const parsed = parseManualVerifyArgs(process.argv.slice(2));
  const endpoint = process.env.DYNAMODB_ENDPOINT ?? 'http://127.0.0.1:8000';
  const { baseClient, docClient } = createDynamoClients({ endpoint });

  const tgConfig = loadTelegramConfig();
  if (!parsed.dryRun && parsed.stage !== 'cleanup' && !tgConfig.enabled) {
    throw new Error('TELEGRAM_BOT_TOKEN must be configured in root .env for manual live verification.');
  }
  const telegram: ITelegramClient = tgConfig.enabled
    ? new HttpTelegramClient(tgConfig)
    : {
        async getMe() {
          return { id: 0, is_bot: true, username: tgConfig.botUsername };
        },
        async sendMessage() {
          return { message_id: 0 };
        },
        async getUpdates() {
          return [];
        },
        async answerCallbackQuery() {
          return true;
        },
        async editMessageReplyMarkup() {
          return true;
        },
      };

  const deps = makeDynamoManualDeps(baseClient, docClient, parsed.tableName, telegram);
  const out = await runManualVerifyCommand(parsed, deps);
  console.log(JSON.stringify(out, null, 2));
}

const entryArg = process.argv[1];
const isEntrypoint =
  typeof entryArg === 'string' &&
  entryArg.length > 0 &&
  import.meta.url === pathToFileURL(entryArg).href;

if (isEntrypoint) {
  main().catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('Manual verification error:', redactTelegramSecrets(msg));
    process.exit(1);
  });
}
