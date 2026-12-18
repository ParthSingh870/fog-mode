import { createServer, type Server } from 'node:http';
import { pathToFileURL } from 'node:url';
import type { DataLabel, Journey, TrainSnapshot } from '../../shared/types';
import { createApiHandler, type ApiGatewayEventLike } from '../handlers/api';
import {
  createInMemoryRepos,
  InMemorySnapshotRepo,
  type RepoBundle,
} from '../repositories/inMemoryRepo';
import {
  SimulatedAlternativesProvider,
  type AlternativesProvider,
} from '../services/alternativesProviders';
import { createJourney } from '../services/journeyService';
import { runMonitorTick, type MonitorTickSummary } from '../services/monitorService';
import { toIstIso } from '../services/normaliser';
import { SnapshotCoordinator, type SnapshotProvider } from '../services/snapshotProviders';

const SIM_STEP_MINUTES = 15;
const MAX_DEMO_STEPS = 5;
const DEV_SNAPSHOT_CACHE_TTL_SECONDS = 7 * 24 * 3600;
const DEFAULT_TICK_INTERVAL_MS = 4000;
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 3001;

/**
 * Generates coherent, bounded SIMULATED snapshots for a journey anchored cleanly
 * to its `createdAt` timestamp across steps `0..5` (`0: SAFE, 1-2: WATCH, 3-4: AT_RISK, 5: CRITICAL`).
 * Steps beyond 5 clamp cleanly to frame 5 without shifting predictions forward.
 */
export function buildSimulatedFramesForJourney(
  journey: Journey,
  stepIndex: number,
  simNowIso: string
): { trainA: TrainSnapshot; trainB: TrainSnapshot } {
  const baseMs = Date.parse(journey.createdAt);
  const clampedStep = Math.min(MAX_DEMO_STEPS, Math.max(0, stepIndex));
  const req = journey.requiredTransferMinutes;

  const schedArrMs = baseMs + 60 * 60_000;
  const schedDepMs = baseMs + (105 + req) * 60_000;

  let etaAMs: number;
  const etdBMs = schedDepMs;

  if (clampedStep === 0) {
    etaAMs = schedArrMs; // gap = req + 45 -> SAFE
  } else if (clampedStep === 1 || clampedStep === 2) {
    etaAMs = baseMs + 83 * 60_000; // gap = req + 22 -> WATCH
  } else if (clampedStep === 3 || clampedStep === 4) {
    etaAMs = baseMs + 94 * 60_000; // gap = req + 11 -> AT_RISK
  } else {
    etaAMs = baseMs + 107 * 60_000; // gap = req - 2 -> CRITICAL (bounded final frame)
  }

  return {
    trainA: {
      trainNumber: journey.trainANumber,
      startDate: journey.trainADate,
      calls: [
        {
          stationCode: journey.interchangeStation,
          scheduledArrival: toIstIso(new Date(schedArrMs).toISOString()),
          arrival: { at: toIstIso(new Date(etaAMs).toISOString()), provenance: 'predicted' },
        },
      ],
      sourceUpdatedAt: simNowIso,
      fetchedAt: simNowIso,
      label: 'SIMULATED',
      source: 'simulated',
    },
    trainB: {
      trainNumber: journey.trainBNumber,
      startDate: journey.trainBDate,
      calls: [
        {
          stationCode: journey.interchangeStation,
          scheduledDeparture: toIstIso(new Date(schedDepMs).toISOString()),
          departure: { at: toIstIso(new Date(etdBMs).toISOString()), provenance: 'predicted' },
        },
      ],
      sourceUpdatedAt: simNowIso,
      fetchedAt: simNowIso,
      label: 'SIMULATED',
      source: 'simulated',
    },
  };
}

interface ActiveEvalContext {
  journey: Journey;
  stepIndex: number;
}

class DevSimulatedProvider implements SnapshotProvider {
  public readonly label = 'SIMULATED' as const;
  public readonly name = 'dev-stack-simulated';
  private currentContext: ActiveEvalContext | null = null;

  constructor(private readonly repos: RepoBundle) {}

  setEvaluationContext(ctx: ActiveEvalContext | null): void {
    this.currentContext = ctx;
  }

  async getSnapshot(
    trainNumber: string,
    startDate: string,
    nowIso: string
  ): Promise<TrainSnapshot | null> {
    const cleanTrain = trainNumber.trim();
    const cleanDate = startDate.trim();
    if (
      this.currentContext &&
      ((this.currentContext.journey.trainANumber === cleanTrain &&
        this.currentContext.journey.trainADate === cleanDate) ||
        (this.currentContext.journey.trainBNumber === cleanTrain &&
          this.currentContext.journey.trainBDate === cleanDate))
    ) {
      const frames = buildSimulatedFramesForJourney(
        this.currentContext.journey,
        this.currentContext.stepIndex,
        nowIso
      );
      if (
        this.currentContext.journey.trainANumber === cleanTrain &&
        this.currentContext.journey.trainADate === cleanDate
      ) {
        return frames.trainA;
      }
      return frames.trainB;
    }

    // Fallback lookup using shared InMemoryRepo state
    const active = (await this.repos.journeys.listDue('2099-12-31T23:59:59.000Z', 100)).filter(
      (j) =>
        (j.trainANumber === cleanTrain && j.trainADate === cleanDate) ||
        (j.trainBNumber === cleanTrain && j.trainBDate === cleanDate)
    );
    const matching = active[active.length - 1];
    if (!matching) {
      return null;
    }

    const history = await this.repos.risks.listByJourney(matching.journeyId, 100);
    const frames = buildSimulatedFramesForJourney(matching, history.length, nowIso);
    if (matching.trainANumber === cleanTrain && matching.trainADate === cleanDate) {
      return frames.trainA;
    }
    return frames.trainB;
  }
}

export function assertSafeDevStackEnv(env: NodeJS.ProcessEnv = process.env): void {
  const profile = (env.FOGMODE_PROFILE ?? 'demo').trim().toLowerCase();
  const nodeEnv = (env.NODE_ENV ?? '').trim().toLowerCase();
  const liveRailRadar = (env.FOGMODE_ENABLE_LIVE_RAILRADAR ?? 'false').trim().toLowerCase();

  if (profile === 'prod' || nodeEnv === 'production') {
    throw new Error('Refusing to start dev:stack in production mode/profile.');
  }
  if (liveRailRadar === 'true') {
    throw new Error('Refusing to start dev:stack when FOGMODE_ENABLE_LIVE_RAILRADAR=true.');
  }
}

export interface DevStackOptions {
  port?: number;
  host?: string;
  seed?: boolean;
  tickIntervalMs?: number;
  autoStartLoop?: boolean;
  initialSimNowIso?: string;
  nowMs?: () => number;
  env?: NodeJS.ProcessEnv;
}

export interface JourneySimStatus {
  nextStep: number;
  paused: boolean;
  simNowIso: string;
}

export interface SeededDevJourney {
  journeyId: string;
  token: string;
  trainANumber: string;
  trainBNumber: string;
  interchangeStation: string;
}

export interface DevStackInstance {
  url: string;
  repos: RepoBundle;
  seeded?: SeededDevJourney;
  getSimNowIso: () => string;
  getJourneySimStatus: (journeyId: string) => JourneySimStatus | undefined;
  getReposForJourney: (journeyId: string) => RepoBundle;
  runNextTick: () => Promise<MonitorTickSummary>;
  stop: () => Promise<void>;
}

interface JourneySimState {
  nextStep: number;
  simNowMs: number;
  paused: boolean;
}

export async function startDevStack(options: DevStackOptions = {}): Promise<DevStackInstance> {
  assertSafeDevStackEnv(options.env ?? process.env);

  const repos = createInMemoryRepos();
  const host = options.host ?? DEFAULT_HOST;
  const requestedPort = options.port ?? DEFAULT_PORT;
  const tickIntervalMs = options.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS;

  const nowMsFn = options.nowMs ?? (() => Date.now());
  const realStartMs = nowMsFn();
  const startWallMinuteMs = options.initialSimNowIso
    ? Date.parse(options.initialSimNowIso)
    : Math.floor(realStartMs / 60_000) * 60_000;
  const simStates = new Map<string, JourneySimState>();
  // Dev-only isolation: each SIMULATED journey owns an independent SnapshotRepo so identical
  // train numbers/dates across separate journeys never overwrite each other's simulated frames,
  // while journey, policy, ack, notification, history, and outbox repos stay shared.
  const journeySnapshotRepos = new Map<string, InMemorySnapshotRepo>();

  const getSnapshotRepoForJourney = (journeyId: string): InMemorySnapshotRepo => {
    let repo = journeySnapshotRepos.get(journeyId);
    if (!repo) {
      repo = new InMemorySnapshotRepo();
      journeySnapshotRepos.set(journeyId, repo);
    }
    return repo;
  };

  const getReposForJourney = (journeyId: string): RepoBundle => ({
    ...repos,
    snapshots: getSnapshotRepoForJourney(journeyId),
  });

  const journeyAltProviders = new Map<string, Partial<Record<DataLabel, AlternativesProvider>>>();

  const ensureJourneyAltProviders = (journey: Journey): void => {
    if (!journeyAltProviders.has(journey.journeyId)) {
      journeyAltProviders.set(journey.journeyId, {
        SIMULATED: new SimulatedAlternativesProvider({
          anchorBaseIso: journey.createdAt,
        }),
      });
    }
  };

  const getWallAlignedMinuteMs = (): number => {
    const elapsedMinMs = Math.floor(Math.max(0, nowMsFn() - realStartMs) / 60_000) * 60_000;
    return startWallMinuteMs + elapsedMinMs;
  };
  const getSimNowIso = (): string => toIstIso(new Date(getWallAlignedMinuteMs()).toISOString());

  const apiHandler = createApiHandler({
    repos,
    storageMode: 'in-memory',
    nowIso: getSimNowIso,
    resolveNowIsoForJourney: (journeyId) => {
      const st = simStates.get(journeyId);
      return st ? toIstIso(new Date(st.simNowMs).toISOString()) : undefined;
    },
    resolveReposForJourney: getReposForJourney,
    alternativesProviders: {
      SIMULATED: new SimulatedAlternativesProvider({
        anchorBaseIso: toIstIso(new Date(startWallMinuteMs).toISOString()),
      }),
    },
    resolveAlternativesProvidersForJourney: (journeyId) => journeyAltProviders.get(journeyId),
    allowLocalRecordedFallback: false,
    allowSimulatedFallback: false,
    defaultDataMode: 'SIMULATED',
    strictDataMode: 'SIMULATED',
    mockTelegramLink: true,
  });

  const provider = new DevSimulatedProvider(repos);

  let tickInFlight = false;
  let tickCount = 0;

  const runNextTick = async (): Promise<MonitorTickSummary> => {
    if (tickInFlight) {
      throw new Error('Concurrent dev:stack monitoring tick skipped because previous tick is still running.');
    }
    tickInFlight = true;
    try {
      const allActive = await repos.journeys.listDue('2099-12-31T23:59:59.000Z', 500);
      const runnable: Array<{ journey: Journey; state: JourneySimState }> = [];

      for (const journey of allActive) {
        if (journey.status !== 'ACTIVE') {
          const existingState = simStates.get(journey.journeyId);
          if (existingState) existingState.paused = true;
          continue;
        }
        let st = simStates.get(journey.journeyId);
        if (!st) {
          ensureJourneyAltProviders(journey);
          const existingHist = await repos.risks.listByJourney(journey.journeyId, 100);
          const completedSteps = existingHist.length;
          st = {
            nextStep: completedSteps,
            simNowMs: Math.max(
              Date.parse(journey.createdAt),
              Date.parse(journey.lastCheckedAt ?? journey.createdAt)
            ),
            paused: completedSteps > MAX_DEMO_STEPS,
          };
          simStates.set(journey.journeyId, st);
        }
        if (!st.paused && st.nextStep <= MAX_DEMO_STEPS) {
          runnable.push({ journey, state: st });
        }
      }

      if (runnable.length === 0) {
        const idleIso = getSimNowIso();
        return {
          tickId: `dev_tick_idle_${Math.floor(Date.parse(idleIso) / 60_000)}`,
          scheduledAt: idleIso,
          dueCount: 0,
          processedCount: 0,
          skippedDuplicateOrStaleCount: 0,
          skippedLeaseContentionCount: 0,
          failedCount: 0,
          intentsClaimedCount: 0,
        };
      }

      const aggregate: MonitorTickSummary = {
        tickId: '',
        scheduledAt: '',
        dueCount: 0,
        processedCount: 0,
        skippedDuplicateOrStaleCount: 0,
        skippedLeaseContentionCount: 0,
        failedCount: 0,
        intentsClaimedCount: 0,
      };

      for (const { journey, state } of runnable) {
        const stepIndex = state.nextStep;
        const minDueMs = Math.ceil(Date.parse(journey.nextCheckAt) / 60_000) * 60_000;
        const targetSimMs = Math.max(
          state.simNowMs + SIM_STEP_MINUTES * 60_000,
          Number.isNaN(minDueMs) ? 0 : minDueMs
        );
        state.simNowMs = targetSimMs;
        const stepIso = toIstIso(new Date(targetSimMs).toISOString());
        tickCount += 1;

        const scopedJourneys = new Proxy(repos.journeys, {
          get(target, prop, receiver) {
            if (prop === 'listDue') {
              return async (beforeIso: string, limit?: number) => {
                const live = await target.getById(journey.journeyId);
                if (
                  !live ||
                  live.status !== 'ACTIVE' ||
                  live.nextCheckAt > beforeIso ||
                  (limit !== undefined && limit <= 0)
                ) {
                  return [];
                }
                return [live];
              };
            }
            if (prop === 'listDuePage') {
              return async (beforeIso: string, limit?: number) => {
                const live = await target.getById(journey.journeyId);
                if (
                  !live ||
                  live.status !== 'ACTIVE' ||
                  live.nextCheckAt > beforeIso ||
                  (limit !== undefined && limit <= 0)
                ) {
                  return { items: [] };
                }
                return { items: [live] };
              };
            }
            const value = Reflect.get(target, prop, receiver);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
        const journeyCoordinator = new SnapshotCoordinator(
          getSnapshotRepoForJourney(journey.journeyId),
          provider,
          DEV_SNAPSHOT_CACHE_TTL_SECONDS
        );
        const scopedRepos: RepoBundle = {
          ...getReposForJourney(journey.journeyId),
          journeys: scopedJourneys,
        };

        provider.setEvaluationContext({ journey, stepIndex });
        let stepSummary: MonitorTickSummary;
        try {
          stepSummary = await runMonitorTick(
            {
              tickId: `dev_tick_${journey.journeyId}_s${stepIndex}_${tickCount}_${Math.floor(targetSimMs / 60_000)}`,
              scheduledAt: stepIso,
            },
            {
              repos: scopedRepos,
              coordinator: journeyCoordinator,
              nowIso: () => stepIso,
              bypassSnapshotCache: true,
              flushOutboxAfterCommit: true,
              evaluationMode: 'live',
            }
          );
        } finally {
          provider.setEvaluationContext(null);
        }

        if (stepSummary.processedCount > 0) {
          state.nextStep = stepIndex + 1;
          const latest = await repos.journeys.getById(journey.journeyId);
          if (!latest || latest.status !== 'ACTIVE' || state.nextStep > MAX_DEMO_STEPS) {
            state.paused = true;
          }
        }

        aggregate.tickId = stepSummary.tickId;
        aggregate.scheduledAt = stepSummary.scheduledAt;
        aggregate.dueCount += stepSummary.dueCount;
        aggregate.processedCount += stepSummary.processedCount;
        aggregate.skippedDuplicateOrStaleCount += stepSummary.skippedDuplicateOrStaleCount;
        aggregate.skippedLeaseContentionCount += stepSummary.skippedLeaseContentionCount;
        aggregate.failedCount += stepSummary.failedCount;
        aggregate.intentsClaimedCount += stepSummary.intentsClaimedCount;
        if (stepSummary.outboxSummary) {
          aggregate.outboxSummary = stepSummary.outboxSummary;
        }
      }

      return aggregate;
    } finally {
      tickInFlight = false;
    }
  };

  let seeded: SeededDevJourney | undefined;
  if (options.seed) {
    const seedCreatedIso = getSimNowIso();
    const todayIst = seedCreatedIso.slice(0, 10);
    const created = await createJourney(
      {
        trainANumber: '99201',
        trainADate: todayIst,
        trainBNumber: '99202',
        trainBDate: todayIst,
        interchangeStation: 'PNBE',
        destinationStation: 'NDLS',
        profilePreset: 'luggage',
        language: 'en',
        dataMode: 'SIMULATED',
      },
      repos,
      {
        nowIso: seedCreatedIso,
        mockMode: true,
        strictDataMode: 'SIMULATED',
      }
    );
    seeded = {
      journeyId: created.journeyId,
      token: created.token,
      trainANumber: created.journey.trainANumber,
      trainBNumber: created.journey.trainBNumber,
      interchangeStation: created.journey.interchangeStation,
    };
    await runNextTick();
  }

  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const body = chunks.length > 0 ? Buffer.concat(chunks).toString('utf8') : null;
    const address = server.address();
    const effectivePort =
      address && typeof address === 'object' ? address.port : requestedPort;
    const url = new URL(req.url ?? '/', `http://${host}:${effectivePort}`);
    const queryStringParameters = Object.fromEntries(url.searchParams.entries());

    const event: ApiGatewayEventLike = {
      httpMethod: req.method ?? 'GET',
      path: url.pathname,
      queryStringParameters:
        Object.keys(queryStringParameters).length > 0 ? queryStringParameters : null,
      headers: Object.fromEntries(
        Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(',') : v])
      ),
      body,
    };

    const result = await apiHandler(event);
    res.writeHead(result.statusCode, result.headers);
    res.end(result.body);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(requestedPort, host, () => resolve());
  });

  const addr = server.address();
  const actualPort = addr && typeof addr === 'object' ? addr.port : requestedPort;
  const url = `http://${host}:${actualPort}`;

  let timer: NodeJS.Timeout | undefined;
  let stopped = false;

  if (options.autoStartLoop !== false) {
    timer = setInterval(() => {
      if (stopped || tickInFlight) return;
      void runNextTick().catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        console.error('[dev:stack] tick error:', msg);
      });
    }, tickIntervalMs);
    timer.unref?.();
  }

  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = undefined;
    }
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  };

  return {
    url,
    repos,
    seeded,
    getSimNowIso,
    getJourneySimStatus: (journeyId: string) => {
      const st = simStates.get(journeyId);
      if (!st) return undefined;
      return {
        nextStep: st.nextStep,
        paused: st.paused,
        simNowIso: toIstIso(new Date(st.simNowMs).toISOString()),
      };
    },
    getReposForJourney,
    runNextTick,
    stop,
  };
}

async function main(): Promise<void> {
  const seed = process.argv.includes('--seed');
  const port = Number(process.env.PORT ?? DEFAULT_PORT);
  const tickIntervalMs = Number(process.env.DEV_STACK_TICK_MS ?? DEFAULT_TICK_INTERVAL_MS);

  const stack = await startDevStack({
    port,
    host: DEFAULT_HOST,
    seed,
    tickIntervalMs,
    autoStartLoop: true,
  });

  console.log(`Fog Mode dev:stack listening on ${stack.url} (SIMULATED mode, no Docker/API keys)`);
  console.log(`Advancing +${SIM_STEP_MINUTES} simulated min every ${tickIntervalMs} ms.`);
  if (stack.seeded) {
    console.log(
      JSON.stringify({
        seededDevJourney: {
          journeyId: stack.seeded.journeyId,
          token: stack.seeded.token,
          route: `${stack.seeded.trainANumber} -> ${stack.seeded.trainBNumber} @ ${stack.seeded.interchangeStation}`,
          summaryUrl: `${stack.url}/journeys/${stack.seeded.journeyId}`,
          historyUrl: `${stack.url}/journeys/${stack.seeded.journeyId}/history`,
        },
      })
    );
  }

  const shutdown = (sig: string) => {
    console.log(`Received ${sig}; stopping Fog Mode dev:stack...`);
    void stack.stop().then(() => process.exit(0));
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error('dev:stack failed:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
