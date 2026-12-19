import { readFileSync } from 'node:fs';
import path from 'node:path';
import { ENGINE_CONFIG } from '../../shared/engine/config';
import {
  DEFAULT_BUDGET_LIMIT,
  DEFAULT_RESERVE_FLOOR,
  type BudgetRepo,
  type DataLabel,
  type ProofCampaignRepo,
  type ProofRequestCategory,
  type SnapshotRepo,
  type TrainSnapshot,
} from '../../shared/types';
import { resolveBudgetCycleKey } from '../repositories/timeUtils';
import { normaliseRailRadarResponse, toIstIso } from './normaliser';
import { resolveContainedPrivateSamplePath } from './privateSamplePath';
import { InstanceRequestPacer, ProofRequestGuard } from './proofCampaign';

export interface SnapshotProvider {
  readonly label: DataLabel;
  readonly name: string;
  getSnapshot(
    trainNumber: string,
    startDate: string,
    nowIso: string
  ): Promise<TrainSnapshot | null>;
}

export class BudgetProtectedError extends Error {
  constructor(message = 'API budget reserve floor reached; upstream fetch blocked') {
    super(message);
    this.name = 'BudgetProtectedError';
  }
}

export class UpstreamAuthError extends Error {
  constructor(public readonly statusCode: number) {
    super(`Railway provider rejected credentials with HTTP ${statusCode}`);
    this.name = 'UpstreamAuthError';
  }
}

export class UpstreamRequestError extends Error {
  constructor(
    message: string,
    public readonly statusCode?: number,
    public readonly retryable = false
  ) {
    super(message);
    this.name = 'UpstreamRequestError';
  }
}

/**
 * 1. RecordedProvider: reads local private JSON samples if present, labelled RECORDED.
 * Never exposes raw provider responses or consumes live API quota.
 */
export class RecordedProvider implements SnapshotProvider {
  readonly label: DataLabel = 'RECORDED';
  readonly name = 'recorded-samples';

  constructor(
    private readonly samplesDir = path.resolve(process.cwd(), 'backend/samples/private')
  ) {}

  async getSnapshot(
    trainNumber: string,
    startDate: string,
    nowIso: string
  ): Promise<TrainSnapshot | null> {
    const cleanTrain = trainNumber.trim();
    const cleanDate = startDate.trim();
    const candidate = resolveContainedPrivateSamplePath(this.samplesDir, cleanTrain, cleanDate);
    if (!candidate) return null;

    const raw = JSON.parse(readFileSync(candidate, 'utf8')) as unknown;
    return normaliseRailRadarResponse(raw, {
      label: 'RECORDED',
      source: 'recorded',
      fetchedAt: toIstIso(nowIso),
    });
  }
}

/**
 * 2. SimulatedProvider: deterministic synthetic snapshots labelled SIMULATED.
 * Requires zero API keys or external access.
 */
export class SimulatedProvider implements SnapshotProvider {
  readonly label: DataLabel = 'SIMULATED';
  readonly name = 'simulated';
  private readonly store = new Map<string, (nowIso: string) => TrainSnapshot>();

  register(
    trainNumber: string,
    startDate: string,
    factoryOrSnapshot: TrainSnapshot | ((nowIso: string) => TrainSnapshot)
  ): void {
    const key = `${trainNumber.trim()}#${startDate.trim()}`;
    const fn: (nowIso: string) => TrainSnapshot =
      typeof factoryOrSnapshot === 'function'
        ? factoryOrSnapshot
        : () => ({ ...factoryOrSnapshot, label: 'SIMULATED' as const, source: 'simulated' as const });
    this.store.set(key, fn);
  }

  async getSnapshot(
    trainNumber: string,
    startDate: string,
    nowIso: string
  ): Promise<TrainSnapshot | null> {
    const factory = this.store.get(`${trainNumber.trim()}#${startDate.trim()}`);
    if (!factory) return null;
    const snap = factory(nowIso);
    return { ...snap, label: 'SIMULATED', source: 'simulated' };
  }
}

export interface ScenarioFrame {
  trainNumber: string;
  startDate: string;
  snapshot: TrainSnapshot;
}

/**
 * 3. ScenarioProvider: advances through scripted frames (e.g. SAFE -> WATCH -> AT_RISK -> CRITICAL)
 * using an explicit simulated clock, kept separate from production polling and freshness rules.
 */
export class ScenarioProvider implements SnapshotProvider {
  readonly label: DataLabel = 'SIMULATED';
  readonly name = 'scenario';
  private stepIndex = 0;

  constructor(
    private readonly frames: Array<{
      simulatedNowIso: string;
      snapshots: Record<string, TrainSnapshot>;
    }>
  ) {
    if (frames.length === 0) {
      throw new Error('ScenarioProvider requires at least one frame');
    }
  }

  currentStep(): number {
    return this.stepIndex;
  }

  currentSimulatedNowIso(): string {
    return this.frames[this.stepIndex]!.simulatedNowIso;
  }

  advance(): boolean {
    if (this.stepIndex + 1 < this.frames.length) {
      this.stepIndex += 1;
      return true;
    }
    return false;
  }

  reset(): void {
    this.stepIndex = 0;
  }

  async getSnapshot(trainNumber: string, startDate: string): Promise<TrainSnapshot | null> {
    const frame = this.frames[this.stepIndex]!;
    const key = `${trainNumber.trim()}#${startDate.trim()}`;
    const snap = frame.snapshots[key];
    if (!snap) return null;
    return { ...snap, label: 'SIMULATED', source: 'simulated' };
  }
}

export interface LiveRailRadarProviderOptions {
  baseUrl?: string;
  apiKey?: string;
  enableLiveRailRadar?: boolean;
  budgetRepo: BudgetRepo;
  proofCampaignRepo?: ProofCampaignRepo;
  proofRunId?: string;
  requireProofCampaign?: boolean;
  proofMetadataPath?: string | null;
  requireProofMetadataFile?: boolean;
  requestCategory?: ProofRequestCategory;
  budgetLimit?: number;
  reserveFloor?: number;
  resetDayOfMonth?: number;
  timeoutMs?: number;
  maxRetries?: number;
  retryOn429?: boolean;
  retryBackoffMs?: number;
  minRequestIntervalMs?: number;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  nowMs?: () => number;
}

/**
 * 4. LiveRailRadarProvider: uses native fetch + border normaliser.
 * Atomically reserves budget BEFORE every HTTP attempt (including retries).
 * Never logs Authorization headers or API keys.
 */
export class LiveRailRadarProvider implements SnapshotProvider {
  readonly label: DataLabel = 'LIVE';
  readonly name = 'railradar';

  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly liveEnabled: boolean;
  private readonly budgetRepo: ProofRequestGuard;
  private readonly budgetLimit: number;
  private readonly reserveFloor: number;
  private readonly resetDayOfMonth: number;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryOn429: boolean;
  private readonly retryBackoffMs: number;
  private readonly minRequestIntervalMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleepImpl: (ms: number) => Promise<void>;
  private readonly nowMs: () => number;
  private readonly pacer: InstanceRequestPacer;

  constructor(options: LiveRailRadarProviderOptions) {
    this.baseUrl = (options.baseUrl ?? process.env.RAILRADAR_BASE_URL ?? 'https://api.railradar.in/v1')
      .trim()
      .replace(/\/$/, '');
    this.apiKey = (options.apiKey ?? process.env.RAILRADAR_API_KEY ?? '').trim();
    this.liveEnabled =
      options.enableLiveRailRadar ??
      (process.env.FOGMODE_ENABLE_LIVE_RAILRADAR ?? '').trim().toLowerCase() === 'true';

    if (options.budgetRepo instanceof ProofRequestGuard) {
      if (
        options.proofCampaignRepo &&
        options.budgetRepo.configOptions.proofCampaignRepo !== options.proofCampaignRepo
      ) {
        throw new Error(
          'Conflicting ProofRequestGuard and proofCampaignRepo supplied to LiveRailRadarProvider.'
        );
      }
      if (
        options.proofRunId?.trim() &&
        options.budgetRepo.boundCampaignRunId &&
        options.proofRunId.trim() !== options.budgetRepo.boundCampaignRunId
      ) {
        throw new Error(
          'Conflicting ProofRequestGuard and proofRunId supplied to LiveRailRadarProvider.'
        );
      }
      this.budgetRepo = options.budgetRepo;
    } else {
      this.budgetRepo = new ProofRequestGuard({
        budgetRepo: options.budgetRepo,
        proofCampaignRepo: options.proofCampaignRepo,
        expectedRunId: options.proofRunId,
        requireActiveCampaign: options.requireProofCampaign,
        metadataPath: options.proofMetadataPath ?? null,
        requireMetadataFile: options.requireProofMetadataFile,
        enableLiveRailRadar: this.liveEnabled,
        category: options.requestCategory ?? 'monitoring',
      });
    }

    this.budgetLimit = options.budgetLimit ?? DEFAULT_BUDGET_LIMIT;
    this.reserveFloor = Math.max(
      DEFAULT_RESERVE_FLOOR,
      options.reserveFloor ?? DEFAULT_RESERVE_FLOOR
    );
    this.resetDayOfMonth = options.resetDayOfMonth ?? Number(process.env.RAILRADAR_RESET_DAY ?? 14);
    this.timeoutMs = options.timeoutMs ?? 8000;
    this.maxRetries = options.maxRetries ?? 2;
    this.retryOn429 = options.retryOn429 ?? true;
    this.retryBackoffMs = options.retryBackoffMs ?? 250;
    this.minRequestIntervalMs = Math.max(0, options.minRequestIntervalMs ?? 0);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleepImpl = options.sleepImpl ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.pacer = new InstanceRequestPacer(this.minRequestIntervalMs, this.nowMs, this.sleepImpl);
  }

  async getSnapshot(
    trainNumber: string,
    startDate: string,
    nowIso: string,
    requestOptions?: { signal?: AbortSignal }
  ): Promise<TrainSnapshot | null> {
    const cleanTrain = trainNumber.trim();
    const cleanDate = startDate.trim();
    if (!/^\d{3,10}$/.test(cleanTrain)) {
      throw new Error(`Invalid train number: "${cleanTrain}"`);
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanDate)) {
      throw new Error(`Invalid startDate: "${cleanDate}"`);
    }
    if (!this.liveEnabled) {
      throw new BudgetProtectedError(
        'Live RailRadar opt-in is disabled (FOGMODE_ENABLE_LIVE_RAILRADAR=true required).'
      );
    }
    if (!this.apiKey) {
      throw new UpstreamAuthError(401);
    }

    const url = `${this.baseUrl}/trains/${encodeURIComponent(cleanTrain)}/live?date=${encodeURIComponent(cleanDate)}&haltsOnly=true&geometry=false`;
    const cycleKey = resolveBudgetCycleKey(nowIso, this.resetDayOfMonth);

    let lastErr: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      let controller: AbortController | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onOuterAbort: (() => void) | undefined;

      try {
        // Wait for per-instance serialized pacing BEFORE reserving budget/campaign quota
        // so parallel Promise.all calls cannot burst and cancelled waits consume zero attempts.
        const responsePromise = await this.pacer.runPacedAttempt(
          async () => {
            // Reserve budget atomically BEFORE every HTTP attempt (including retries).
            // Enforces synced dashboard state and minimum protected reserve floor of 150 requests.
            const budget = await this.budgetRepo.tryConsume(
              cycleKey,
              this.budgetLimit,
              this.reserveFloor,
              { requireSynced: true }
            );
            if (!budget.allowed) {
              throw new BudgetProtectedError(
                this.budgetRepo.lastDenialReason
                  ? `API budget or campaign guard blocked request (${this.budgetRepo.lastDenialReason})`
                  : undefined
              );
            }
          },
          () => {
            controller = new AbortController();
            onOuterAbort = () => controller?.abort();
            if (requestOptions?.signal) {
              if (requestOptions.signal.aborted) {
                controller.abort();
              } else {
                requestOptions.signal.addEventListener('abort', onOuterAbort, { once: true });
              }
            }
            timer = setTimeout(() => controller?.abort(), this.timeoutMs);
            return this.fetchImpl(url, {
              method: 'GET',
              redirect: 'manual',
              headers: {
                Authorization: `Bearer ${this.apiKey}`,
                Accept: 'application/json',
              },
              signal: controller.signal,
            });
          },
          requestOptions?.signal
        );

        const response = await responsePromise;

        if (response.status >= 300 && response.status < 400) {
          throw new UpstreamRequestError(
            'RailRadar returned an unexpected redirect',
            response.status,
            false
          );
        }

        if (response.status === 401 || response.status === 403) {
          throw new UpstreamAuthError(response.status);
        }

        if (response.status === 429 && !this.retryOn429) {
          throw new UpstreamRequestError(`RailRadar HTTP 429`, 429, false);
        }

        if (response.status === 429 || response.status >= 500) {
          const retryable = attempt < this.maxRetries;
          lastErr = new UpstreamRequestError(
            `RailRadar HTTP ${response.status}`,
            response.status,
            retryable
          );
          if (retryable) {
            clearTimeout(timer);
            await this.sleepImpl(this.retryBackoffMs * (attempt + 1));
            continue;
          }
          throw lastErr;
        }

        if (!response.ok) {
          throw new UpstreamRequestError(`RailRadar HTTP ${response.status}`, response.status, false);
        }

        // Keep timeout active while draining response body so hung streams still abort cleanly
        let rawJson: unknown;
        try {
          rawJson = await response.json();
        } catch (bodyErr) {
          const isBodyAbort =
            typeof bodyErr === 'object' &&
            bodyErr !== null &&
            (bodyErr as { name?: string }).name === 'AbortError';
          if (isBodyAbort) {
            throw bodyErr;
          }
          throw new UpstreamRequestError('RailRadar returned invalid JSON', response.status, false);
        }

        let normalised: TrainSnapshot;
        try {
          normalised = normaliseRailRadarResponse(rawJson, {
            label: 'LIVE',
            source: 'railradar',
            fetchedAt: toIstIso(nowIso),
          });
        } catch {
          throw new UpstreamRequestError(
            'RailRadar response failed schema validation',
            response.status,
            false
          );
        }

        if (normalised.trainNumber !== cleanTrain || normalised.startDate !== cleanDate) {
          throw new UpstreamRequestError(
            'RailRadar response train number or start date mismatch',
            response.status,
            false
          );
        }

        return normalised;
      } catch (err) {
        if (timer !== undefined) clearTimeout(timer);
        if (requestOptions?.signal?.aborted) {
          throw err;
        }
        if (err instanceof BudgetProtectedError || err instanceof UpstreamAuthError) {
          throw err;
        }
        if (err instanceof UpstreamRequestError && !err.retryable) {
          throw err;
        }
        const isAbort =
          typeof err === 'object' &&
          err !== null &&
          (err as { name?: string }).name === 'AbortError';
        const wrapped =
          err instanceof UpstreamRequestError
            ? err
            : new UpstreamRequestError(
                isAbort ? 'RailRadar request timed out' : 'RailRadar network error',
                undefined,
                attempt < this.maxRetries
              );
        lastErr = wrapped;
        if (attempt < this.maxRetries && wrapped.retryable) {
          await this.sleepImpl(this.retryBackoffMs * (attempt + 1));
          continue;
        }
        throw wrapped;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        if (requestOptions?.signal && onOuterAbort) {
          requestOptions.signal.removeEventListener('abort', onOuterAbort);
        }
      }
    }

    throw lastErr;
  }
}

export interface CoordinatedSnapshotResult {
  snapshot: TrainSnapshot | null;
  origin: 'cache' | 'provider' | 'missing' | 'budget_protected';
}

/**
 * Coordinates shared cache lookup, in-process single-flight deduplication,
 * and monotonic snapshot persistence.
 *
 * Note: single-flight `inFlight` deduplication protects concurrent callers within one worker process.
 * Across separate worker processes, shared DynamoDB cache + journey lease coordination limits duplicates.
 */
export class SnapshotCoordinator {
  private readonly inFlight = new Map<string, Promise<CoordinatedSnapshotResult>>();

  constructor(
    private readonly snapshots: SnapshotRepo,
    private readonly provider: SnapshotProvider,
    private readonly cacheTtlSeconds = 300
  ) {}

  get providerLabel(): DataLabel {
    return this.provider.label;
  }

  private isTrustworthyForCache(snap: TrainSnapshot, nowEpoch: number): boolean {
    if (!snap.sourceUpdatedAt || Number.isNaN(Date.parse(snap.sourceUpdatedAt))) {
      return false;
    }
    if (snap.label === 'LIVE') {
      const maxAllowedMs =
        nowEpoch * 1000 + ENGINE_CONFIG.maxFutureClockSkewMinutes * 60_000;
      if (Date.parse(snap.sourceUpdatedAt) > maxAllowedMs) {
        return false;
      }
    }
    return true;
  }

  async getOrFetch(params: {
    trainNumber: string;
    startDate: string;
    nowIso: string;
    bypassCache?: boolean;
  }): Promise<CoordinatedSnapshotResult> {
    const cleanTrain = params.trainNumber.trim();
    const cleanDate = params.startDate.trim();
    const nowEpoch = Math.floor(Date.parse(params.nowIso) / 1000);

    if (!params.bypassCache) {
      const cached = await this.snapshots.get(
        cleanTrain,
        cleanDate,
        this.provider.label,
        nowEpoch
      );
      if (cached && this.isTrustworthyForCache(cached, nowEpoch)) {
        return { snapshot: cached, origin: 'cache' };
      }
    }

    const flightKey = `${this.provider.label}#${cleanTrain}#${cleanDate}`;
    const existingFlight = this.inFlight.get(flightKey);
    if (existingFlight) {
      return existingFlight;
    }

    const flightPromise = this.fetchAndCache(cleanTrain, cleanDate, params.nowIso, nowEpoch).finally(
      () => {
        this.inFlight.delete(flightKey);
      }
    );

    this.inFlight.set(flightKey, flightPromise);
    return flightPromise;
  }

  private async fetchAndCache(
    trainNumber: string,
    startDate: string,
    nowIso: string,
    nowEpoch: number
  ): Promise<CoordinatedSnapshotResult> {
    try {
      const snap = await this.provider.getSnapshot(trainNumber, startDate, nowIso);
      if (!snap) {
        return { snapshot: null, origin: 'missing' };
      }

      const stored = await this.snapshots.put(
        snap,
        nowEpoch + this.cacheTtlSeconds,
        nowEpoch
      );

      // Read back authoritatively from store so equal-TTL refreshes preserve existing payload/fetchedAt
      // and rejected invalid/older writes fall back to any valid non-expired stored snapshot.
      const authoritative = await this.snapshots.get(
        trainNumber,
        startDate,
        this.provider.label,
        nowEpoch,
        { consistentRead: true }
      );
      if (authoritative && this.isTrustworthyForCache(authoritative, nowEpoch)) {
        return { snapshot: authoritative, origin: stored ? 'provider' : 'cache' };
      }

      return { snapshot: null, origin: 'missing' };
    } catch (err) {
      if (err instanceof BudgetProtectedError) {
        return { snapshot: null, origin: 'budget_protected' };
      }
      throw err;
    }
  }
}
