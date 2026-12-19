import { randomUUID } from 'node:crypto';
import {
  ALTERNATIVES_CONFIG,
  SEAT_DISCLAIMER,
  addDaysYmdUtc,
  formatIstIsoFromMs,
  parseStrictIso,
  rankAlternatives,
} from '../../shared/engine';
import type {
  AlternativeCandidate,
  AlternativesAvailability,
  AlternativesCacheEntry,
  AlternativesCacheRepo,
  AlternativesResponse,
  DataLabel,
  Journey,
} from '../../shared/types';
import type { RepoBundle } from '../repositories/inMemoryRepo';
import { toUtcIso } from '../repositories/timeUtils';
import {
  AlternativesBudgetProtectedError,
  AlternativesUpstreamError,
  type AlternativesFetchResult,
  type AlternativesProvider,
} from './alternativesProviders';
import { getJourneyRisk } from './journeyService';
import { toIstIso } from './normaliser';

const MS_PER_MINUTE = 60_000;
const DEFAULT_CACHE_TTL_SECONDS = 600; // 10 minutes
const DEFAULT_REFRESH_COOLDOWN_SECONDS = 60;
const DEFAULT_CLAIM_LEASE_SECONDS = 30;
const LIVE_CACHE_VARIANT = 'livetrue';

export interface AlternativesEligibilityResult {
  eligible: boolean;
  reasonCode?: string;
}

/**
 * Pure, deterministic alternatives eligibility check (zero side effects; reusable by B2b Telegram).
 */
export function evaluateAlternativesEligibility(
  journey: Journey,
  nowIso: string,
  profile?: string
): AlternativesEligibilityResult {
  const resolvedProfile = (profile ?? process.env.FOGMODE_PROFILE ?? 'demo')
    .trim()
    .toLowerCase();
  const mode: DataLabel = journey.dataMode ?? 'LIVE';

  if (resolvedProfile === 'prod' && mode !== 'LIVE') {
    return { eligible: false, reasonCode: 'DATA_MODE_NOT_ALLOWED' };
  }

  switch (journey.status) {
    case 'ACTIVE':
      return { eligible: true };
    case 'RESOLVED_MISSED_CONFIRMED': {
      const parsedNow = parseStrictIso(toIstIso(nowIso));
      const closureIso = journey.closedAt ?? journey.lastCheckedAt ?? journey.updatedAt;
      const parsedClosure = parseStrictIso(toIstIso(closureIso));
      if (!parsedNow || !parsedClosure) {
        return { eligible: false, reasonCode: 'TERMINAL_WINDOW_EXPIRED' };
      }
      const elapsedMinutes = (parsedNow.ms - parsedClosure.ms) / MS_PER_MINUTE;
      if (elapsedMinutes < 0 || elapsedMinutes > ALTERNATIVES_CONFIG.terminalWindowMinutes) {
        return { eligible: false, reasonCode: 'TERMINAL_WINDOW_EXPIRED' };
      }
      return { eligible: true };
    }
    case 'RESOLVED_MISSED':
      return { eligible: false, reasonCode: 'UNSUPPORTED_LEGACY_STATUS' };
    case 'COMPLETED_OUTCOME_UNKNOWN':
      return { eligible: false, reasonCode: 'COMPLETED_OUTCOME_UNKNOWN' };
    case 'STOPPED':
    case 'STOPPED_BY_USER':
      return { eligible: false, reasonCode: 'STOPPED_BY_USER' };
    case 'RESOLVED_MADE':
      return { eligible: false, reasonCode: 'CONNECTION_ALREADY_MADE' };
    default:
      return { eligible: false, reasonCode: 'UNSUPPORTED_LEGACY_STATUS' };
  }
}

export interface GetJourneyAlternativesDeps {
  nowIso?: string;
  profile?: string;
  allowLocalRecordedFallback?: boolean;
  allowSimulatedFallback?: boolean;
  privateSamplesDir?: string;
  alternativesProviders?: Partial<Record<DataLabel, AlternativesProvider>>;
  useCache?: boolean;
  cacheTtlSeconds?: number;
  refreshCooldownSeconds?: number;
  maxUpstreamRequests?: number;
  enableSecondDateSearch?: boolean;
}

function unavailableMessage(
  availability: AlternativesAvailability,
  reasonCode: string,
  interchangeStation: string,
  retrospective: boolean
): { en: string; hinglish: string } {
  const retroPrefixEn = retrospective ? '[Historical replay] ' : '';
  const retroPrefixHi = retrospective ? '[Purana recorded data] ' : '';

  switch (availability) {
    case 'NO_DESTINATION':
      if (reasonCode === 'DESTINATION_EQUALS_INTERCHANGE') {
        return {
          en: `Destination station matches the interchange (${interchangeStation}). Choose a final destination different from ${interchangeStation} to see connecting trains.`,
          hinglish: `Destination station aur interchange (${interchangeStation}) ek hi hain. Alternative trains dekhne ke liye ${interchangeStation} ke baad ka aakhiri station chunein.`,
        };
      }
      return {
        en: `No destination station was set for this journey. Add your final destination after ${interchangeStation} to search alternative trains.`,
        hinglish: `Is journey mein destination station set nahi hai. Alternative trains dekhne ke liye ${interchangeStation} ke baad ka apna aakhiri station daalein.`,
      };

    case 'NOT_ELIGIBLE':
      if (reasonCode === 'TERMINAL_WINDOW_EXPIRED') {
        return {
          en: 'Alternative search window (180 min after missed connection closure) has ended for this journey.',
          hinglish: 'Connection miss hone ke 180 min baad alternative search ka samay samapt ho chuka hai.',
        };
      }
      if (reasonCode === 'CONNECTION_ALREADY_MADE') {
        return {
          en: 'This connection is marked as already made, so alternative trains are not shown.',
          hinglish: 'Yeh connection already poora ho chuka hai, isliye alternative trains nahi dikhai jaa rahi hain.',
        };
      }
      if (reasonCode === 'STOPPED_BY_USER') {
        return {
          en: 'Monitoring for this journey was stopped, so alternatives are not active.',
          hinglish: 'Is journey ki monitoring band kar di gayi hai, isliye alternatives active nahi hain.',
        };
      }
      return {
        en: 'Alternative train recommendations are not available for this journey right now.',
        hinglish: 'Abhi is journey ke liye alternative train sujhav uplabdh nahi hain.',
      };

    case 'BUDGET_PROTECTED':
      return {
        en: `${retroPrefixEn}Alternative lookup is temporarily paused to protect the railway API quota reserve.`,
        hinglish: `${retroPrefixHi}Railway API quota reserve bachane ke liye abhi alternative lookup roka gaya hai.`,
      };

    case 'NO_TRAINS_FOUND':
      return {
        en: `${retroPrefixEn}No trains were found from ${interchangeStation} toward your destination for this search window.`,
        hinglish: `${retroPrefixHi}${interchangeStation} se aapke destination ke liye is samay koi train nahi mili.`,
      };

    case 'NO_FEASIBLE_OPTIONS':
      return {
        en: `${retroPrefixEn}Trains were found from ${interchangeStation}, but none depart late enough to meet your required transfer time within the 12-hour window.`,
        hinglish: `${retroPrefixHi}${interchangeStation} se trains mili hain, lekin 12 ghante ke andar aapke transfer samay ke hisaab se koi feasible option nahi hai.`,
      };

    case 'UPSTREAM_UNAVAILABLE':
    default:
      if (reasonCode === 'LIVE_ALTERNATIVES_NOT_ENABLED') {
        return {
          en: 'Live alternative train lookup is not enabled yet in this build (coming in B2b). Check official railway schedules at the station.',
          hinglish: 'Is build mein live alternative train lookup abhi chalu nahi hua hai (B2b mein aayega). Station par official railway schedule check karein.',
        };
      }
      if (
        reasonCode === 'STALE_DATA' ||
        reasonCode === 'RISK_STATE_UNKNOWN' ||
        reasonCode === 'MISSING_ARRIVAL_A' ||
        reasonCode === 'EXPIRED_PREDICTION' ||
        reasonCode === 'UNCONFIRMED_OVERDUE_ETA' ||
        reasonCode === 'INVALID_FUTURE_OBSERVED_ETA' ||
        reasonCode === 'NOT_TRACKED_YET'
      ) {
        return {
          en: `${retroPrefixEn}Incoming train timing is currently uncertain or stale, so alternative margins cannot be verified reliably right now.`,
          hinglish: `${retroPrefixHi}Incoming train ka samay abhi clear ya fresh nahi hai, isliye alternative trains ka margin abhi pakke taur par calculate nahi ho sakta.`,
        };
      }
      if (reasonCode === 'INVALID_PROVIDER_DATA') {
        return {
          en: `${retroPrefixEn}Received malformed or incompatible alternative train data, so options cannot be safely listed right now.`,
          hinglish: `${retroPrefixHi}Alternative trains ka data galat ya adhura mila hai, isliye abhi options safely nahi dikhaye jaa sakte.`,
        };
      }
      if (reasonCode === 'DATA_MODE_MISMATCH') {
        return {
          en: `${retroPrefixEn}Alternative provider mode did not match the journey's data mode.`,
          hinglish: `${retroPrefixHi}Alternative provider ka data mode journey ke mode se match nahi karta.`,
        };
      }
      if (reasonCode === 'REFRESH_COOLDOWN_ACTIVE') {
        return {
          en: `${retroPrefixEn}Alternatives were checked recently. Showing cooldown pause briefly before querying live railway servers again.`,
          hinglish: `${retroPrefixHi}Thodi der pehle hi alternatives check kiye gaye the. Naya live request bhejne se pehle thoda intezaar karein.`,
        };
      }
      if (reasonCode === 'REFRESH_IN_PROGRESS') {
        return {
          en: `${retroPrefixEn}An alternative train lookup is already running for this route. Try again in a few seconds.`,
          hinglish: `${retroPrefixHi}Is route ke liye alternative train lookup abhi chal raha hai. Kuch second baad dobara try karein.`,
        };
      }
      if (reasonCode === 'UPSTREAM_RATE_LIMITED') {
        return {
          en: `${retroPrefixEn}Railway alternatives provider rate limit was reached. Please wait a minute before trying again.`,
          hinglish: `${retroPrefixHi}Railway alternatives provider ki rate limit poori ho gayi hai. Kripya 1 minute baad dobara try karein.`,
        };
      }
      if (reasonCode === 'UPSTREAM_AUTH_FAILED') {
        return {
          en: `${retroPrefixEn}Live alternative lookup could not authenticate with the railway provider.`,
          hinglish: `${retroPrefixHi}Live alternative lookup abhi railway provider se authenticate nahi ho paaya.`,
        };
      }
      return {
        en: `${retroPrefixEn}Alternative train data is temporarily unavailable. Check official railway sources before deciding.`,
        hinglish: `${retroPrefixHi}Alternative trains ka data abhi uplabdh nahi hai. Faisla lene se pehle official railway sources check karein.`,
      };
  }
}

function buildEarlyResponse(params: {
  journey: Journey;
  availability: AlternativesAvailability;
  reasonCode: string;
  evaluatedAt: string;
  dataLabel: DataLabel | null;
  retrospective: boolean;
}): AlternativesResponse {
  return {
    journeyId: params.journey.journeyId,
    availability: params.availability,
    reasonCode: params.reasonCode,
    message: unavailableMessage(
      params.availability,
      params.reasonCode,
      params.journey.interchangeStation,
      params.retrospective
    ),
    dataLabel: params.dataLabel,
    retrospective: params.retrospective,
    evaluatedAt: params.evaluatedAt,
    fetchedAt: null,
    cachedAt: null,
    cacheAgeSeconds: null,
    basis: null,
    counts: null,
    alternatives: [],
    seatDisclaimer: SEAT_DISCLAIMER,
  };
}

interface RouteDateFetchOutcome {
  ok: true;
  fromCache: boolean;
  upstreamAttempted: boolean;
  candidates: AlternativeCandidate[];
  fetchedAt: string;
  rawTrainCount?: number;
  notRunningCount?: number;
  timingUnavailableCount?: number;
  unknownStatusCount?: number;
}

interface RouteDateErrorOutcome {
  ok: false;
  upstreamAttempted: boolean;
  availability: AlternativesAvailability;
  reasonCode: string;
  refreshCooldownActive?: boolean;
}

const singleFlightByCacheRepo = new WeakMap<
  AlternativesCacheRepo,
  Map<string, Promise<RouteDateFetchOutcome | RouteDateErrorOutcome>>
>();

function getInFlightMap(
  cacheRepo: AlternativesCacheRepo
): Map<string, Promise<RouteDateFetchOutcome | RouteDateErrorOutcome>> {
  let map = singleFlightByCacheRepo.get(cacheRepo);
  if (!map) {
    map = new Map();
    singleFlightByCacheRepo.set(cacheRepo, map);
  }
  return map;
}

function makeRouteCacheKey(params: {
  mode: DataLabel;
  fromStation: string;
  toStation: string;
  boardingDate: string;
  variant: string;
}): string {
  return `${params.mode}#${params.fromStation}#${params.toStation}#${params.boardingDate}#${params.variant}`;
}

function cacheEntryToOutcome(cached: AlternativesCacheEntry): RouteDateFetchOutcome {
  return {
    ok: true,
    fromCache: true,
    upstreamAttempted: false,
    candidates: cached.candidates,
    fetchedAt: cached.fetchedAt,
    ...(cached.stats
      ? {
          rawTrainCount: cached.stats.rawTrainCount,
          notRunningCount: cached.stats.notRunningCount,
          timingUnavailableCount: cached.stats.timingUnavailableCount,
          unknownStatusCount: cached.stats.unknownStatusCount,
        }
      : {}),
  };
}

async function fetchOrReadRouteDate(params: {
  journeyId: string;
  mode: DataLabel;
  provider: AlternativesProvider;
  cacheRepo: AlternativesCacheRepo | undefined;
  useCache: boolean;
  cacheTtlSeconds: number;
  refreshCooldownSeconds: number;
  fromStation: string;
  toStation: string;
  boardingDate: string;
  nowIso: string;
  variant: string;
}): Promise<RouteDateFetchOutcome | RouteDateErrorOutcome> {
  const {
    journeyId,
    mode,
    provider,
    cacheRepo,
    useCache,
    cacheTtlSeconds,
    refreshCooldownSeconds,
    fromStation,
    toStation,
    boardingDate,
    nowIso,
    variant,
  } = params;

  const parsedNow = parseStrictIso(nowIso)!;
  const nowEpoch = Math.floor(parsedNow.ms / 1000);
  const nowUtc = toUtcIso(nowIso);
  const cacheKey = makeRouteCacheKey({
    mode,
    fromStation,
    toStation,
    boardingDate,
    variant,
  });

  if (useCache && cacheRepo) {
    const cached = await cacheRepo.get(cacheKey, nowEpoch);
    if (cached) {
      return cacheEntryToOutcome(cached);
    }
  }

  const executeUpstreamFetch = async (): Promise<RouteDateFetchOutcome | RouteDateErrorOutcome> => {
    // Re-check cache after waiting on single-flight / before claiming cooldown
    if (useCache && cacheRepo) {
      const rechecked = await cacheRepo.get(cacheKey, nowEpoch);
      if (rechecked) {
        return cacheEntryToOutcome(rechecked);
      }
    }

    let journeyClaimToken: string | undefined;
    const journeyClaimKey = `JRN#${journeyId}#${cacheKey}`;

    if (useCache && cacheRepo) {
      journeyClaimToken = randomUUID();
      const claimExpUtc = toUtcIso(
        new Date(parsedNow.ms + DEFAULT_CLAIM_LEASE_SECONDS * 1000).toISOString()
      );
      const claim = await cacheRepo.tryClaimRefresh({
        claimKey: journeyClaimKey,
        claimToken: journeyClaimToken,
        nowUtcIso: nowUtc,
        claimExpiresAtUtc: claimExpUtc,
        minCooldownSeconds: refreshCooldownSeconds,
      });

      if (!claim.acquired) {
        // Re-check cache in case another concurrent request just populated it
        const afterConflictCache = await cacheRepo.get(cacheKey, nowEpoch);
        if (afterConflictCache) {
          return cacheEntryToOutcome(afterConflictCache);
        }
        return {
          ok: false,
          upstreamAttempted: false,
          availability: 'UPSTREAM_UNAVAILABLE',
          reasonCode:
            claim.reason === 'COOLDOWN_ACTIVE'
              ? 'REFRESH_COOLDOWN_ACTIVE'
              : 'REFRESH_IN_PROGRESS',
          refreshCooldownActive: claim.reason === 'COOLDOWN_ACTIVE',
        };
      }
    }

    let routeLockToken: string | undefined;
    const routeLockKey = `ROUTE#${cacheKey}`;
    if (useCache && cacheRepo) {
      routeLockToken = randomUUID();
      const routeLockExpUtc = toUtcIso(
        new Date(parsedNow.ms + DEFAULT_CLAIM_LEASE_SECONDS * 1000).toISOString()
      );
      const routeLock = await cacheRepo.tryClaimRefresh({
        claimKey: routeLockKey,
        claimToken: routeLockToken,
        nowUtcIso: nowUtc,
        claimExpiresAtUtc: routeLockExpUtc,
        minCooldownSeconds: 0,
      });
      if (!routeLock.acquired) {
        if (journeyClaimToken) {
          await cacheRepo.releaseRefreshClaim({
            claimKey: journeyClaimKey,
            claimToken: journeyClaimToken,
          });
        }
        const concurrentCached = await cacheRepo.get(cacheKey, nowEpoch);
        if (concurrentCached) {
          return cacheEntryToOutcome(concurrentCached);
        }
        return {
          ok: false,
          upstreamAttempted: false,
          availability: 'UPSTREAM_UNAVAILABLE',
          reasonCode: 'REFRESH_IN_PROGRESS',
        };
      }
    }

    try {
      if (useCache && cacheRepo) {
        const postLockCached = await cacheRepo.get(cacheKey, nowEpoch);
        if (postLockCached) {
          if (journeyClaimToken) {
            await cacheRepo.releaseRefreshClaim({
              claimKey: journeyClaimKey,
              claimToken: journeyClaimToken,
            });
          }
          return cacheEntryToOutcome(postLockCached);
        }
      }

      const fetched: AlternativesFetchResult = await provider.fetchCandidates({
        fromStation,
        toStation,
        boardingDate,
        nowIso,
      });

      const fetchedAtIso = toIstIso(fetched.fetchedAt);
      const expEpoch = nowEpoch + cacheTtlSeconds;

      if (useCache && cacheRepo) {
        await cacheRepo.put(
          {
            cacheKey,
            dataLabel: mode,
            fromStation,
            toStation,
            boardingDate,
            variant,
            candidates: fetched.candidates,
            ...(fetched.rawTrainCount !== undefined
              ? {
                  stats: {
                    rawTrainCount: fetched.rawTrainCount,
                    notRunningCount: fetched.notRunningCount ?? 0,
                    unknownStatusCount: fetched.unknownStatusCount ?? 0,
                    timingUnavailableCount: fetched.timingUnavailableCount ?? 0,
                  },
                }
              : {}),
            fetchedAt: fetchedAtIso,
            expiresAtEpochSeconds: expEpoch,
            ttlEpochSeconds: expEpoch,
          },
          nowEpoch
        );
        if (journeyClaimToken) {
          const nextAllowedUtc = toUtcIso(
            new Date(parsedNow.ms + refreshCooldownSeconds * 1000).toISOString()
          );
          await cacheRepo.completeRefreshClaim({
            claimKey: journeyClaimKey,
            claimToken: journeyClaimToken,
            nowUtcIso: nowUtc,
            nextAllowedRefreshAtUtc: nextAllowedUtc,
            ttlEpochSeconds: nowEpoch + Math.max(3600, refreshCooldownSeconds + 300),
          });
        }
      }

      return {
        ok: true,
        fromCache: false,
        upstreamAttempted: fetched.upstreamRequests > 0,
        candidates: fetched.candidates,
        fetchedAt: fetchedAtIso,
        rawTrainCount: fetched.rawTrainCount,
        notRunningCount: fetched.notRunningCount,
        timingUnavailableCount: fetched.timingUnavailableCount,
        unknownStatusCount: fetched.unknownStatusCount,
      };
    } catch (err) {
      if (useCache && cacheRepo && journeyClaimToken) {
        if (err instanceof AlternativesBudgetProtectedError) {
          await cacheRepo.releaseRefreshClaim({
            claimKey: journeyClaimKey,
            claimToken: journeyClaimToken,
          });
        } else {
          // Enforce failure cooldown too so repeated failures do not loop-hammer upstream
          const nextAllowedUtc = toUtcIso(
            new Date(parsedNow.ms + refreshCooldownSeconds * 1000).toISOString()
          );
          await cacheRepo.completeRefreshClaim({
            claimKey: journeyClaimKey,
            claimToken: journeyClaimToken,
            nowUtcIso: nowUtc,
            nextAllowedRefreshAtUtc: nextAllowedUtc,
            ttlEpochSeconds: nowEpoch + Math.max(3600, refreshCooldownSeconds + 300),
          });
        }
      }

      if (err instanceof AlternativesBudgetProtectedError) {
        return {
          ok: false,
          upstreamAttempted: false,
          availability: 'BUDGET_PROTECTED',
          reasonCode: err.reasonCode,
        };
      }
      const reasonCode =
        err instanceof AlternativesUpstreamError ? err.reasonCode : 'UPSTREAM_UNAVAILABLE';
      return {
        ok: false,
        upstreamAttempted:
          reasonCode !== 'LIVE_ALTERNATIVES_NOT_ENABLED' &&
          reasonCode !== 'INVALID_STATION_CODE' &&
          reasonCode !== 'INVALID_BOARDING_DATE',
        availability: 'UPSTREAM_UNAVAILABLE',
        reasonCode,
      };
    } finally {
      if (useCache && cacheRepo && routeLockToken) {
        await cacheRepo
          .releaseRefreshClaim({ claimKey: routeLockKey, claimToken: routeLockToken })
          .catch(() => {});
      }
    }
  };

  if (useCache && cacheRepo) {
    const inFlightMap = getInFlightMap(cacheRepo);
    const existingFlight = inFlightMap.get(cacheKey);
    if (existingFlight) {
      return existingFlight;
    }
    const flight = executeUpstreamFetch().finally(() => {
      inFlightMap.delete(cacheKey);
    });
    inFlightMap.set(cacheKey, flight);
    return flight;
  }

  return executeUpstreamFetch();
}

/**
 * Computes ranked alternative trains from interchange -> destination.
 * Never mutates journey, risk, history, ACK, or alert state.
 * For cacheable modes (LIVE), reads/stores shared normalized route caches, enforces 60s
 * per-journey refresh cooldowns and in-process single-flight, and follows the midnight
 * second-date request cap cleanly.
 */
export async function getJourneyAlternatives(
  journey: Journey,
  repos: RepoBundle,
  deps: GetJourneyAlternativesDeps = {}
): Promise<AlternativesResponse> {
  const nowIso = toIstIso(deps.nowIso ?? new Date().toISOString());
  const profile = (deps.profile ?? process.env.FOGMODE_PROFILE ?? 'demo').trim().toLowerCase();
  const mode: DataLabel = journey.dataMode ?? journey.lastRisk?.dataLabel ?? 'LIVE';
  const useCache = (deps.useCache ?? mode === 'LIVE') && Boolean(repos.alternativesCache);
  const cacheTtlSeconds = deps.cacheTtlSeconds ?? DEFAULT_CACHE_TTL_SECONDS;
  const refreshCooldownSeconds = deps.refreshCooldownSeconds ?? DEFAULT_REFRESH_COOLDOWN_SECONDS;
  const maxUpstreamRequests = Math.min(2, Math.max(1, deps.maxUpstreamRequests ?? 1));
  const variant = mode === 'LIVE' ? LIVE_CACHE_VARIANT : `${mode.toLowerCase()}`;

  // 1. Lifecycle & profile eligibility (0 provider calls)
  const elig = evaluateAlternativesEligibility(journey, nowIso, profile);
  if (!elig.eligible) {
    return buildEarlyResponse({
      journey,
      availability: 'NOT_ELIGIBLE',
      reasonCode: elig.reasonCode ?? 'NOT_ELIGIBLE',
      evaluatedAt: nowIso,
      dataLabel: mode,
      retrospective: false,
    });
  }

  // 2. Destination station presence & distinctness (0 provider calls)
  const dest = journey.destinationStation?.trim().toUpperCase();
  const interchange = journey.interchangeStation.trim().toUpperCase();
  if (!dest) {
    return buildEarlyResponse({
      journey,
      availability: 'NO_DESTINATION',
      reasonCode: 'DESTINATION_MISSING',
      evaluatedAt: nowIso,
      dataLabel: mode,
      retrospective: false,
    });
  }
  if (dest === interchange) {
    return buildEarlyResponse({
      journey,
      availability: 'NO_DESTINATION',
      reasonCode: 'DESTINATION_EQUALS_INTERCHANGE',
      evaluatedAt: nowIso,
      dataLabel: mode,
      retrospective: false,
    });
  }

  // 3. Explicit provider availability + strict label match for requested mode (zero fallback)
  const provider = deps.alternativesProviders?.[mode];
  if (!provider) {
    return buildEarlyResponse({
      journey,
      availability: 'UPSTREAM_UNAVAILABLE',
      reasonCode: mode === 'LIVE' ? 'LIVE_ALTERNATIVES_NOT_ENABLED' : 'PROVIDER_NOT_AVAILABLE',
      evaluatedAt: nowIso,
      dataLabel: mode,
      retrospective: false,
    });
  }
  if (provider.label !== mode) {
    return buildEarlyResponse({
      journey,
      availability: 'UPSTREAM_UNAVAILABLE',
      reasonCode: 'DATA_MODE_MISMATCH',
      evaluatedAt: nowIso,
      dataLabel: mode,
      retrospective: false,
    });
  }

  // 4. Risk / ETA A resolution WITHOUT calling external alternatives provider
  let riskRes: Awaited<ReturnType<typeof getJourneyRisk>>;
  try {
    riskRes = await getJourneyRisk(journey.journeyId, repos, {
      nowIso: deps.nowIso,
      allowLocalRecordedFallback: deps.allowLocalRecordedFallback,
      allowSimulatedFallback: deps.allowSimulatedFallback,
      privateSamplesDir: deps.privateSamplesDir,
      profile,
    });
  } catch {
    return buildEarlyResponse({
      journey,
      availability: 'UPSTREAM_UNAVAILABLE',
      reasonCode: 'RISK_EVALUATION_FAILED',
      evaluatedAt: nowIso,
      dataLabel: mode,
      retrospective: false,
    });
  }

  const evaluation = riskRes.evaluation;
  const retrospective =
    Boolean(riskRes.retrospectiveNote) &&
    evaluation.dataLabel === 'RECORDED' &&
    mode === 'RECORDED' &&
    Boolean(deps.allowLocalRecordedFallback) &&
    profile !== 'prod';

  const effectiveNowIso = retrospective ? toIstIso(evaluation.evaluatedAt) : nowIso;
  const parsedEffectiveNow = parseStrictIso(effectiveNowIso);
  if (!parsedEffectiveNow) {
    return buildEarlyResponse({
      journey,
      availability: 'UPSTREAM_UNAVAILABLE',
      reasonCode: 'INVALID_EVALUATION_CLOCK',
      evaluatedAt: nowIso,
      dataLabel: mode,
      retrospective,
    });
  }

  let etaA = evaluation.etaA;

  if (evaluation.dataLabel !== mode) {
    return buildEarlyResponse({
      journey,
      availability: 'UPSTREAM_UNAVAILABLE',
      reasonCode: 'DATA_MODE_MISMATCH',
      evaluatedAt: effectiveNowIso,
      dataLabel: mode,
      retrospective,
    });
  }

  if (evaluation.stale || evaluation.level === 'UNKNOWN') {
    const lastRisk = journey.lastRisk;
    const lastEta = lastRisk?.etaA;
    const parsedLastEta = lastEta ? parseStrictIso(lastEta.at) : null;
    const hasConfirmedMissedEvidence =
      journey.status === 'RESOLVED_MISSED_CONFIRMED' &&
      lastRisk !== undefined &&
      !lastRisk.stale &&
      lastRisk.dataLabel === mode &&
      lastRisk.level === 'MISSED' &&
      lastRisk.missedCertainty === 'CONFIRMED' &&
      lastEta !== undefined &&
      lastEta.provenance === 'observed' &&
      parsedLastEta !== null &&
      parsedLastEta.ms <= parsedEffectiveNow.ms;

    if (!hasConfirmedMissedEvidence) {
      return buildEarlyResponse({
        journey,
        availability: 'UPSTREAM_UNAVAILABLE',
        reasonCode: evaluation.reasons[0] ?? 'RISK_STATE_UNKNOWN',
        evaluatedAt: effectiveNowIso,
        dataLabel: mode,
        retrospective,
      });
    }
    etaA = lastEta;
  }

  const parsedEtaA = etaA ? parseStrictIso(etaA.at) : null;
  if (!etaA || !parsedEtaA) {
    return buildEarlyResponse({
      journey,
      availability: 'UPSTREAM_UNAVAILABLE',
      reasonCode: 'MISSING_ARRIVAL_A',
      evaluatedAt: effectiveNowIso,
      dataLabel: mode,
      retrospective,
    });
  }

  if (!retrospective && etaA.provenance !== 'observed' && parsedEtaA.ms < parsedEffectiveNow.ms) {
    return buildEarlyResponse({
      journey,
      availability: 'UPSTREAM_UNAVAILABLE',
      reasonCode: 'UNCONFIRMED_OVERDUE_ETA',
      evaluatedAt: effectiveNowIso,
      dataLabel: mode,
      retrospective,
    });
  }

  if (
    !retrospective &&
    etaA.provenance === 'observed' &&
    parsedEtaA.ms >
      parsedEffectiveNow.ms + ALTERNATIVES_CONFIG.maxFutureClockSkewMinutes * MS_PER_MINUTE
  ) {
    return buildEarlyResponse({
      journey,
      availability: 'UPSTREAM_UNAVAILABLE',
      reasonCode: 'INVALID_FUTURE_OBSERVED_ETA',
      evaluatedAt: effectiveNowIso,
      dataLabel: mode,
      retrospective,
    });
  }

  // 5. Midnight second-date policy: prioritize earliest feasible IST departure date
  const anchorMs = Math.max(parsedEffectiveNow.ms, parsedEtaA.ms);
  const earliestFeasibleMs = anchorMs + journey.requiredTransferMinutes * MS_PER_MINUTE;
  const primaryDate = parseStrictIso(formatIstIsoFromMs(earliestFeasibleMs))!.istDate;
  const horizonUntilMs = parsedEffectiveNow.ms + ALTERNATIVES_CONFIG.horizonHours * 3_600_000;
  const horizonIstDate = parseStrictIso(formatIstIsoFromMs(horizonUntilMs))!.istDate;
  const adjacentNextDate = addDaysYmdUtc(primaryDate, 1);
  const horizonCrossesNextDate = adjacentNextDate <= horizonIstDate;

  const primaryOutcome = await fetchOrReadRouteDate({
    journeyId: journey.journeyId,
    mode,
    provider,
    cacheRepo: repos.alternativesCache,
    useCache,
    cacheTtlSeconds,
    refreshCooldownSeconds,
    fromStation: interchange,
    toStation: dest,
    boardingDate: primaryDate,
    nowIso: effectiveNowIso,
    variant,
  });

  if (!primaryOutcome.ok) {
    const res = buildEarlyResponse({
      journey,
      availability: primaryOutcome.availability,
      reasonCode: primaryOutcome.reasonCode,
      evaluatedAt: effectiveNowIso,
      dataLabel: mode,
      retrospective,
    });
    if (primaryOutcome.refreshCooldownActive) {
      res.refreshCooldownActive = true;
    }
    return res;
  }

  let upstreamAttemptsUsed = primaryOutcome.upstreamAttempted ? 1 : 0;
  let combinedCandidates = [...primaryOutcome.candidates];
  let latestFetchedAt = primaryOutcome.fetchedAt;
  let partialCoverage = false;
  let unsearchedDates: string[] | undefined;

  let totalRawTrains = primaryOutcome.rawTrainCount;
  let totalNotRunning = primaryOutcome.notRunningCount ?? 0;
  let totalTimingUnavailable = primaryOutcome.timingUnavailableCount ?? 0;
  let totalUnknownStatus = primaryOutcome.unknownStatusCount ?? 0;

  let ranked = rankAlternatives({
    candidates: combinedCandidates,
    nowIso: effectiveNowIso,
    etaA,
    requiredTransferMinutes: journey.requiredTransferMinutes,
    fromStation: interchange,
    toStation: dest,
    excludeTrainNumbers: [journey.trainANumber, journey.trainBNumber],
    dataLabel: mode,
    retrospective,
  });

  // Check midnight second-date policy when horizon crosses into adjacentNextDate and options insufficient
  const shouldConsiderSecondDate =
    horizonCrossesNextDate &&
    ranked.alternatives.length === 0 &&
    (mode === 'LIVE' || deps.enableSecondDateSearch === true);

  if (shouldConsiderSecondDate) {
    const cacheKey2 = makeRouteCacheKey({
      mode,
      fromStation: interchange,
      toStation: dest,
      boardingDate: adjacentNextDate,
      variant,
    });
    const nowEpoch = Math.floor(parsedEffectiveNow.ms / 1000);
    const cached2 =
      useCache && repos.alternativesCache
        ? await repos.alternativesCache.get(cacheKey2, nowEpoch)
        : null;

    if (cached2) {
      combinedCandidates = [...combinedCandidates, ...cached2.candidates];
      if (cached2.stats) {
        totalRawTrains = (totalRawTrains ?? 0) + cached2.stats.rawTrainCount;
        totalNotRunning += cached2.stats.notRunningCount;
        totalTimingUnavailable += cached2.stats.timingUnavailableCount;
        totalUnknownStatus += cached2.stats.unknownStatusCount;
      }
      ranked = rankAlternatives({
        candidates: combinedCandidates,
        nowIso: effectiveNowIso,
        etaA,
        requiredTransferMinutes: journey.requiredTransferMinutes,
        fromStation: interchange,
        toStation: dest,
        excludeTrainNumbers: [journey.trainANumber, journey.trainBNumber],
        dataLabel: mode,
        retrospective,
      });
    } else if (upstreamAttemptsUsed < maxUpstreamRequests) {
      const secondOutcome = await fetchOrReadRouteDate({
        journeyId: journey.journeyId,
        mode,
        provider,
        cacheRepo: repos.alternativesCache,
        useCache,
        cacheTtlSeconds,
        refreshCooldownSeconds,
        fromStation: interchange,
        toStation: dest,
        boardingDate: adjacentNextDate,
        nowIso: effectiveNowIso,
        variant,
      });

      if (secondOutcome.ok) {
        if (secondOutcome.upstreamAttempted) upstreamAttemptsUsed += 1;
        combinedCandidates = [...combinedCandidates, ...secondOutcome.candidates];
        if (toUtcIso(secondOutcome.fetchedAt) > toUtcIso(latestFetchedAt)) {
          latestFetchedAt = secondOutcome.fetchedAt;
        }
        if (totalRawTrains !== undefined || secondOutcome.rawTrainCount !== undefined) {
          totalRawTrains = (totalRawTrains ?? 0) + (secondOutcome.rawTrainCount ?? 0);
        }
        totalNotRunning += secondOutcome.notRunningCount ?? 0;
        totalTimingUnavailable += secondOutcome.timingUnavailableCount ?? 0;
        totalUnknownStatus += secondOutcome.unknownStatusCount ?? 0;

        ranked = rankAlternatives({
          candidates: combinedCandidates,
          nowIso: effectiveNowIso,
          etaA,
          requiredTransferMinutes: journey.requiredTransferMinutes,
          fromStation: interchange,
          toStation: dest,
          excludeTrainNumbers: [journey.trainANumber, journey.trainBNumber],
          dataLabel: mode,
          retrospective,
        });
      } else {
        partialCoverage = true;
        unsearchedDates = [adjacentNextDate];
      }
    } else {
      partialCoverage = true;
      unsearchedDates = [adjacentNextDate];
    }
  } else if (horizonCrossesNextDate && mode === 'LIVE' && ranked.alternatives.length === 0) {
    partialCoverage = true;
    unsearchedDates = [adjacentNextDate];
  }

  const fetchedAtIso = toIstIso(latestFetchedAt);
  const parsedFetched = parseStrictIso(fetchedAtIso);
  const cacheAgeSeconds = parsedFetched
    ? Math.max(0, Math.round((parsedEffectiveNow.ms - parsedFetched.ms) / 1000))
    : null;

  let availability: AlternativesAvailability;
  let reasonCode: string | null = null;
  let message: { en: string; hinglish: string };

  if (ranked.counts.candidates === 0) {
    if (totalRawTrains !== undefined && totalRawTrains > 0) {
      if (totalUnknownStatus > 0 && totalNotRunning === 0 && totalTimingUnavailable === 0) {
        availability = 'UPSTREAM_UNAVAILABLE';
        reasonCode = 'UNVERIFIED_LIVE_STATUS';
        message = unavailableMessage('UPSTREAM_UNAVAILABLE', reasonCode, interchange, retrospective);
      } else {
        availability = 'NO_FEASIBLE_OPTIONS';
        reasonCode = 'NO_FEASIBLE_OPTIONS';
        message = {
          en: `Trains exist on ${interchange} -> ${dest}, but none have usable running or departure evidence for your transfer window.`,
          hinglish: `${interchange} se ${dest} ke liye trains maujood hain, lekin aapke transfer samay ke liye abhi koi chalne wali ya confirm samay wali train nahi mili.`,
        };
      }
    } else {
      availability = 'NO_TRAINS_FOUND';
      reasonCode = 'NO_TRAINS_FOUND';
      message = partialCoverage
        ? {
            en: `No trains were found for ${primaryDate}; next-day schedules (${(unsearchedDates ?? []).join(', ')}) were not queried due to request limits.`,
            hinglish: `${primaryDate} ke liye koi train nahi mili; request limit ki wajah se agle din (${(unsearchedDates ?? []).join(', ')}) ka schedule check nahi kiya gaya.`,
          }
        : unavailableMessage('NO_TRAINS_FOUND', reasonCode, interchange, retrospective);
    }
  } else if (ranked.alternatives.length === 0) {
    if (ranked.counts.invalid === ranked.counts.candidates) {
      availability = 'UPSTREAM_UNAVAILABLE';
      reasonCode = 'INVALID_PROVIDER_DATA';
      message = unavailableMessage(
        'UPSTREAM_UNAVAILABLE',
        reasonCode,
        interchange,
        retrospective
      );
    } else {
      availability = 'NO_FEASIBLE_OPTIONS';
      reasonCode = 'NO_FEASIBLE_OPTIONS';
      message = unavailableMessage('NO_FEASIBLE_OPTIONS', reasonCode, interchange, retrospective);
    }
  } else {
    availability = 'OK';
    const count = ranked.alternatives.length;
    const labelPrefixEn = retrospective ? `[Historical ${mode}] ` : `[${mode}] `;
    const labelPrefixHi = retrospective ? `[Purana ${mode}] ` : `[${mode}] `;
    message = {
      en: `${labelPrefixEn}Found ${count} feasible alternative ${count === 1 ? 'train' : 'trains'} from ${interchange} to ${dest}. Check platform updates before boarding.`,
      hinglish: `${labelPrefixHi}${interchange} se ${dest} ke liye ${count} alternative ${count === 1 ? 'train' : 'trains'} uplabdh hain. Board karne se pehle platform update zaroor check karein.`,
    };
  }

  return {
    journeyId: journey.journeyId,
    availability,
    reasonCode,
    message,
    dataLabel: mode,
    retrospective,
    evaluatedAt: effectiveNowIso,
    fetchedAt: fetchedAtIso,
    cachedAt: fetchedAtIso,
    cacheAgeSeconds,
    ...(partialCoverage ? { partialCoverage: true, unsearchedDates } : {}),
    basis: ranked.basis,
    counts: ranked.counts,
    alternatives: ranked.alternatives,
    seatDisclaimer: SEAT_DISCLAIMER,
  };
}
