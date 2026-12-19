import {
  DEFAULT_BUDGET_LIMIT,
  DEFAULT_RESERVE_FLOOR,
  type BudgetRepo,
  type DataLabel,
  type ProofCampaignRepo,
} from '../../shared/types';
import { parseStrictIso } from '../../shared/engine';
import { resolveBudgetCycleKey } from '../repositories/timeUtils';
import {
  AlternativesBudgetProtectedError,
  AlternativesUpstreamError,
  type AlternativesFetchRequest,
  type AlternativesFetchResult,
  type AlternativesProvider,
} from './alternativesProviders';
import { toIstIso } from './normaliser';
import { InstanceRequestPacer, ProofRequestGuard } from './proofCampaign';
import { isValidNonPlaceholderApiKey } from './providerFactory';
import {
  TrainsBetweenEnvelopeError,
  normaliseTrainsBetweenResponse,
  type TrainsBetweenNormaliseStats,
} from './trainsBetweenNormaliser';

const TRUSTED_DEFAULT_ORIGIN = 'https://api.railradar.in/v1';
const STATION_CODE_RE = /^[A-Z0-9]{2,10}$/;
const YMD_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_DEFAULT_RESPONSE_BYTES = 1_048_576; // 1 MB upper bound

export interface LiveAlternativesFetchMeta extends AlternativesFetchResult {
  httpStatus?: number;
  quotaHeaders?: {
    remainingMonth?: string;
    remainingMinute?: string;
  };
  normaliseStats?: TrainsBetweenNormaliseStats;
}

export interface LiveAlternativesProviderOptions {
  baseUrl?: string;
  apiKey?: string;
  enableLiveRailRadar?: boolean;
  budgetRepo: BudgetRepo;
  proofCampaignRepo?: ProofCampaignRepo;
  proofRunId?: string;
  requireProofCampaign?: boolean;
  proofMetadataPath?: string | null;
  requireProofMetadataFile?: boolean;
  budgetLimit?: number;
  reserveFloor?: number;
  resetDayOfMonth?: number;
  timeoutMs?: number;
  maxResponseBytes?: number;
  maxOperationRequests?: number;
  minRequestIntervalMs?: number;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  nowMs?: () => number;
}

function validateOriginUrl(rawOrigin: string): string {
  const trimmed = rawOrigin.trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new AlternativesUpstreamError('Invalid RailRadar origin configuration.', false, 'UPSTREAM_UNAVAILABLE');
  }
  const isLoopback =
    parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
  if (parsed.protocol !== 'https:' && !isLoopback) {
    throw new AlternativesUpstreamError(
      'RailRadar origin must use HTTPS.',
      false,
      'UPSTREAM_UNAVAILABLE'
    );
  }
  return trimmed;
}

function extractRedactedQuotaHeaders(
  headers: Headers | undefined
): { remainingMonth?: string; remainingMinute?: string } | undefined {
  if (!headers) return undefined;
  const remMonth =
    headers.get('x-ratelimit-remaining-month') ??
    headers.get('x-remaining-month') ??
    undefined;
  const remMin =
    headers.get('x-ratelimit-remaining-minute') ??
    headers.get('x-ratelimit-remaining') ??
    undefined;
  if (!remMonth && !remMin) return undefined;
  const sanitize = (v?: string) => (v && /^\d{1,8}$/.test(v.trim()) ? v.trim() : undefined);
  const out = {
    remainingMonth: sanitize(remMonth),
    remainingMinute: sanitize(remMin),
  };
  return out.remainingMonth || out.remainingMinute ? out : undefined;
}

/**
 * LIVE RailRadar alternatives provider behind `AlternativesProvider`.
 * - Enforces explicit opt-in (`FOGMODE_ENABLE_LIVE_RAILRADAR=true`) + valid API key
 * - Reserves atomic `BudgetRepo` quota (`requireSynced: true`, reserve >= 150) BEFORE every HTTP attempt
 * - Never puts API keys in URLs, rejects unexpected redirects, caps body size, enforces timeout over
 *   headers + body drain, stops immediately on 401/403/429/5xx without automatic retries, and never leaks raw payloads.
 */
export class LiveAlternativesProvider implements AlternativesProvider {
  public readonly label: DataLabel = 'LIVE';

  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly liveEnabled: boolean;
  private readonly budgetRepo: ProofRequestGuard;
  private readonly budgetLimit: number;
  private readonly reserveFloor: number;
  private readonly resetDayOfMonth: number;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly maxOperationRequests: number;
  private readonly minRequestIntervalMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleepImpl: (ms: number) => Promise<void>;
  private readonly nowMs: () => number;
  private readonly pacer: InstanceRequestPacer;
  private operationAttempts = 0;

  constructor(options: LiveAlternativesProviderOptions) {
    this.baseUrl = validateOriginUrl(options.baseUrl ?? TRUSTED_DEFAULT_ORIGIN);
    this.apiKey = (options.apiKey ?? process.env.RAILRADAR_API_KEY ?? '').trim();
    this.liveEnabled =
      options.enableLiveRailRadar ??
      process.env.FOGMODE_ENABLE_LIVE_RAILRADAR === 'true';

    if (options.budgetRepo instanceof ProofRequestGuard) {
      if (
        options.proofCampaignRepo &&
        options.budgetRepo.configOptions.proofCampaignRepo !== options.proofCampaignRepo
      ) {
        throw new Error(
          'Conflicting ProofRequestGuard and proofCampaignRepo supplied to LiveAlternativesProvider.'
        );
      }
      if (
        options.proofRunId?.trim() &&
        options.budgetRepo.boundCampaignRunId &&
        options.proofRunId.trim() !== options.budgetRepo.boundCampaignRunId
      ) {
        throw new Error(
          'Conflicting ProofRequestGuard and proofRunId supplied to LiveAlternativesProvider.'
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
        category: 'alternatives',
      });
    }

    this.budgetLimit = options.budgetLimit ?? DEFAULT_BUDGET_LIMIT;
    this.reserveFloor = Math.max(
      DEFAULT_RESERVE_FLOOR,
      options.reserveFloor ?? DEFAULT_RESERVE_FLOOR
    );
    this.resetDayOfMonth =
      options.resetDayOfMonth ?? Number(process.env.RAILRADAR_RESET_DAY ?? 14);
    this.timeoutMs = options.timeoutMs ?? 8000;
    this.maxResponseBytes = options.maxResponseBytes ?? MAX_DEFAULT_RESPONSE_BYTES;
    this.maxOperationRequests = Math.min(2, Math.max(1, options.maxOperationRequests ?? 2));
    this.minRequestIntervalMs = Math.max(0, options.minRequestIntervalMs ?? 0);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleepImpl = options.sleepImpl ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.pacer = new InstanceRequestPacer(this.minRequestIntervalMs, this.nowMs, this.sleepImpl);
  }

  getOperationAttemptsUsed(): number {
    return this.operationAttempts;
  }

  resetOperationAttempts(): void {
    this.operationAttempts = 0;
  }

  async fetchCandidates(
    req: AlternativesFetchRequest,
    requestOptions?: { signal?: AbortSignal }
  ): Promise<LiveAlternativesFetchMeta> {
    if (!this.liveEnabled || !isValidNonPlaceholderApiKey(this.apiKey)) {
      throw new AlternativesUpstreamError(
        'Live alternatives lookup requires explicit opt-in and valid credentials.',
        false,
        'LIVE_ALTERNATIVES_NOT_ENABLED'
      );
    }

    const fromStation = typeof req.fromStation === 'string' ? req.fromStation.trim().toUpperCase() : '';
    const toStation = typeof req.toStation === 'string' ? req.toStation.trim().toUpperCase() : '';
    const boardingDate = typeof req.boardingDate === 'string' ? req.boardingDate.trim() : '';

    if (!STATION_CODE_RE.test(fromStation) || !STATION_CODE_RE.test(toStation)) {
      throw new AlternativesUpstreamError(
        'Invalid station code for live alternatives lookup.',
        false,
        'INVALID_STATION_CODE'
      );
    }
    if (!YMD_DATE_RE.test(boardingDate) || !parseStrictIso(`${boardingDate}T00:00:00+05:30`)) {
      throw new AlternativesUpstreamError(
        'Invalid boarding date for live alternatives lookup.',
        false,
        'INVALID_BOARDING_DATE'
      );
    }
    const cycleKey = resolveBudgetCycleKey(req.nowIso, this.resetDayOfMonth);
    const url = `${this.baseUrl}/trains/between/${encodeURIComponent(fromStation)}/${encodeURIComponent(toStation)}?date=${encodeURIComponent(boardingDate)}&live=true`;

    let controller: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onOuterAbort: (() => void) | undefined;

    try {
      const responsePromise = await this.pacer.runPacedAttempt(
        async () => {
          if (this.operationAttempts >= this.maxOperationRequests) {
            throw new AlternativesBudgetProtectedError(
              'Per-operation live alternatives request cap reached.'
            );
          }
          const budget = await this.budgetRepo.tryConsume(
            cycleKey,
            this.budgetLimit,
            this.reserveFloor,
            { requireSynced: true }
          );
          if (!budget.allowed) {
            throw new AlternativesBudgetProtectedError(
              this.budgetRepo.lastDenialReason
                ? `API budget or campaign guard blocked alternatives request (${this.budgetRepo.lastDenialReason})`
                : undefined
            );
          }
          this.operationAttempts += 1;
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

      const quotaHeaders = extractRedactedQuotaHeaders(response.headers);

      if (response.status >= 300 && response.status < 400) {
        throw new AlternativesUpstreamError(
          'Upstream railway provider returned an unexpected redirect.',
          false,
          'UPSTREAM_REDIRECT_REJECTED'
        );
      }
      if (response.status === 401 || response.status === 403) {
        throw new AlternativesUpstreamError(
          `Railway provider authentication rejected (${response.status}).`,
          false,
          'UPSTREAM_AUTH_FAILED'
        );
      }
      if (response.status === 429) {
        throw new AlternativesUpstreamError(
          'Railway provider rate limit reached.',
          false,
          'UPSTREAM_RATE_LIMITED'
        );
      }
      if (!response.ok) {
        throw new AlternativesUpstreamError(
          `Railway provider returned HTTP ${response.status}.`,
          false,
          'UPSTREAM_UNAVAILABLE'
        );
      }

      const contentLengthHeader = response.headers?.get('content-length');
      if (contentLengthHeader) {
        const declared = Number(contentLengthHeader);
        if (Number.isFinite(declared) && declared > this.maxResponseBytes) {
          throw new AlternativesUpstreamError(
            'Railway provider response exceeded maximum size limit.',
            false,
            'UPSTREAM_RESPONSE_TOO_LARGE'
          );
        }
      }

      let bodyText: string;
      try {
        bodyText = await response.text();
      } catch (bodyErr) {
        const isAbort =
          typeof bodyErr === 'object' &&
          bodyErr !== null &&
          (bodyErr as { name?: string }).name === 'AbortError';
        throw new AlternativesUpstreamError(
          isAbort ? 'Railway provider response timed out.' : 'Failed reading upstream response.',
          false,
          isAbort ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_UNAVAILABLE'
        );
      }

      if (Buffer.byteLength(bodyText, 'utf8') > this.maxResponseBytes) {
        throw new AlternativesUpstreamError(
          'Railway provider response exceeded maximum size limit.',
          false,
          'UPSTREAM_RESPONSE_TOO_LARGE'
        );
      }

      let rawJson: unknown;
      try {
        rawJson = JSON.parse(bodyText) as unknown;
      } catch {
        throw new AlternativesUpstreamError(
          'Railway provider returned invalid JSON.',
          false,
          'INVALID_PROVIDER_DATA'
        );
      }

      let normResult;
      try {
        normResult = normaliseTrainsBetweenResponse(rawJson, {
          fromStation,
          toStation,
          boardingDate,
          nowIso: req.nowIso,
        });
      } catch (normErr) {
        const reasonCode =
          normErr instanceof TrainsBetweenEnvelopeError
            ? normErr.reasonCode
            : 'INVALID_PROVIDER_DATA';
        throw new AlternativesUpstreamError(
          'Railway provider response failed schema normalization.',
          false,
          reasonCode
        );
      }

      return {
        candidates: normResult.candidates,
        fetchedAt: toIstIso(req.nowIso),
        upstreamRequests: 1,
        rawTrainCount: normResult.stats.rawTrainCount,
        notRunningCount: normResult.stats.notRunningCount,
        timingUnavailableCount: normResult.stats.timingUnavailableCount,
        unknownStatusCount: normResult.stats.unknownStatusCount,
        httpStatus: response.status,
        quotaHeaders,
        normaliseStats: normResult.stats,
      };
    } catch (err) {
      if (requestOptions?.signal?.aborted) {
        throw err;
      }
      if (
        err instanceof AlternativesBudgetProtectedError ||
        err instanceof AlternativesUpstreamError
      ) {
        throw err;
      }
      const isAbort =
        typeof err === 'object' &&
        err !== null &&
        (err as { name?: string }).name === 'AbortError';
      throw new AlternativesUpstreamError(
        isAbort ? 'Railway provider request timed out.' : 'Railway provider network failure.',
        false,
        isAbort ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_UNAVAILABLE'
      );
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (requestOptions?.signal && onOuterAbort) {
        requestOptions.signal.removeEventListener('abort', onOuterAbort);
      }
    }
  }
}
