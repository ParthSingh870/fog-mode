import { describe, expect, it } from 'vitest';
import type { AlternativeCandidate, Journey } from '../../shared/types';
import {
  createInMemoryRepos,
  InMemoryAlternativesCacheRepo,
  type RepoBundle,
} from '../repositories/inMemoryRepo';
import {
  AlternativesUpstreamError,
  type AlternativesProvider,
} from './alternativesProviders';
import { getJourneyAlternatives } from './alternativesService';
import { createJourney } from './journeyService';

function makeLiveJourneyOverrides(
  overrides: Partial<Journey> = {}
): Partial<Journey> {
  return {
    trainANumber: '12367',
    trainADate: '2026-12-18',
    trainBNumber: '20801',
    trainBDate: '2026-12-18',
    interchangeStation: 'PNBE',
    destinationStation: 'NDLS',
    profilePreset: 'luggage', // 25m
    dataMode: 'LIVE',
    ...overrides,
  };
}

async function seedFreshLiveSnapshots(
  repos: RepoBundle,
  params: {
    nowIso: string;
    sourceUpdatedAt: string;
    arrivalA: string;
    arrivalAProvenance?: 'observed' | 'predicted';
    departureB?: string;
  }
) {
  const nowEpoch = Math.floor(Date.parse(params.nowIso) / 1000);
  const ttl = nowEpoch + 7200;
  await repos.snapshots.put(
    {
      trainNumber: '12367',
      startDate: '2026-12-18',
      calls: [
        {
          stationCode: 'PNBE',
          scheduledArrival: params.arrivalA,
          arrival: {
            at: params.arrivalA,
            provenance: params.arrivalAProvenance ?? 'predicted',
          },
        },
      ],
      sourceUpdatedAt: params.sourceUpdatedAt,
      fetchedAt: params.nowIso,
      label: 'LIVE',
      source: 'railradar',
    },
    ttl,
    nowEpoch
  );
  await repos.snapshots.put(
    {
      trainNumber: '20801',
      startDate: '2026-12-18',
      calls: [
        {
          stationCode: 'PNBE',
          scheduledDeparture: params.departureB ?? '2026-12-18T17:00:00+05:30',
          departure: {
            at: params.departureB ?? '2026-12-18T17:00:00+05:30',
            provenance: 'predicted',
          },
        },
      ],
      sourceUpdatedAt: params.sourceUpdatedAt,
      fetchedAt: params.nowIso,
      label: 'LIVE',
      source: 'railradar',
    },
    ttl,
    nowEpoch
  );
}

describe('B2b alternatives cache, single-flight, cooldown, and midnight search', () => {
  it('shares normalized LIVE cache across journeys, computes cacheAgeSeconds, re-ranks as clock moves, and refreshes at 600s TTL', async () => {
    const repos = createInMemoryRepos();
    await seedFreshLiveSnapshots(repos, {
      nowIso: '2026-12-18T16:40:00+05:30',
      sourceUpdatedAt: '2026-12-18T16:38:00+05:30',
      arrivalA: '2026-12-18T16:50:00+05:30',
    });

    const created25 = await createJourney(
      makeLiveJourneyOverrides({ profilePreset: 'luggage' }) as Parameters<typeof createJourney>[0],
      repos,
      { nowIso: '2026-12-18T16:30:00+05:30' }
    );
    const created45 = await createJourney(
      makeLiveJourneyOverrides({ profilePreset: 'extra_mobility' }) as Parameters<typeof createJourney>[0],
      repos,
      { nowIso: '2026-12-18T16:30:00+05:30' }
    );

    const j25 = (await repos.journeys.getById(created25.journeyId))!;
    const j45 = (await repos.journeys.getById(created45.journeyId))!;

    let providerCalls = 0;
    const provider: AlternativesProvider = {
      label: 'LIVE',
      async fetchCandidates(req) {
        providerCalls += 1;
        return {
          fetchedAt: req.nowIso,
          upstreamRequests: 1,
          rawTrainCount: 3,
          notRunningCount: 1,
          candidates: [
            {
              trainNumber: '12309',
              trainName: 'Rajdhani Exp',
              departureAt: '2026-12-18T17:15:00+05:30',
              departureProvenance: 'predicted',
              arrivalAtDestination: '2026-12-19T05:30:00+05:30',
              arrivalProvenance: 'scheduled',
              fromStation: 'PNBE',
              toStation: 'NDLS',
              boardingDate: '2026-12-18',
              dataLabel: 'LIVE',
            },
            {
              trainNumber: '12393',
              trainName: 'Sampoorna Kranti',
              departureAt: '2026-12-18T19:00:00+05:30',
              departureProvenance: 'predicted',
              arrivalAtDestination: '2026-12-19T07:45:00+05:30',
              arrivalProvenance: 'scheduled',
              fromStation: 'PNBE',
              toStation: 'NDLS',
              boardingDate: '2026-12-18',
              dataLabel: 'LIVE',
            },
          ],
        };
      },
    };

    // 1. First lookup (25m) -> earliestFeasible = 16:50 + 25m = 17:15 -> cache miss -> 1 provider call
    const res1 = await getJourneyAlternatives(j25, repos, {
      nowIso: '2026-12-18T16:40:00+05:30',
      alternativesProviders: { LIVE: provider },
    });
    expect(res1.availability).toBe('OK');
    expect(providerCalls).toBe(1);
    // SAFE (12393) ranks ahead of AT_RISK (12309) even though 12309 departs earlier
    expect(res1.alternatives.map((a) => a.trainNumber)).toEqual(['12393', '12309']);
    expect(res1.cacheAgeSeconds).toBe(0);

    // 2. Second journey (45m) at +120s reuses cached LIVE route -> 0 provider calls & filters out 17:15!
    const res2 = await getJourneyAlternatives(j45, repos, {
      nowIso: '2026-12-18T16:42:00+05:30',
      alternativesProviders: { LIVE: provider },
    });
    expect(res2.availability).toBe('OK');
    expect(providerCalls).toBe(1);
    expect(res2.cacheAgeSeconds).toBe(120);
    // Earliest feasible = 16:50 + 45m = 17:35 -> only 12393 (19:00) is feasible!
    expect(res2.alternatives.map((a) => a.trainNumber)).toEqual(['12393']);

    // 3. Advance clock past 600s TTL (and observed A arrival at 16:50 -> anchor shifts to NOW 16:50:05 + 25m = 17:15:05) -> refreshes once!
    await seedFreshLiveSnapshots(repos, {
      nowIso: '2026-12-18T16:50:05+05:30',
      sourceUpdatedAt: '2026-12-18T16:50:02+05:30',
      arrivalA: '2026-12-18T16:50:00+05:30',
      arrivalAProvenance: 'observed',
    });
    const res3 = await getJourneyAlternatives(j25, repos, {
      nowIso: '2026-12-18T16:50:05+05:30',
      alternativesProviders: { LIVE: provider },
    });
    expect(res3.availability).toBe('OK');
    expect(providerCalls).toBe(2);
    expect(res3.cacheAgeSeconds).toBe(0);
    expect(res3.alternatives.map((a) => a.trainNumber)).toEqual(['12393']);
  });

  it('deduplicates concurrent cache misses with in-process single-flight and enforces monotonic fetchedAt', async () => {
    const cacheRepo = new InMemoryAlternativesCacheRepo();
    const newerSaved = await cacheRepo.put(
      {
        cacheKey: 'LIVE#PNBE#NDLS#2026-12-18#livetrue',
        dataLabel: 'LIVE',
        fromStation: 'PNBE',
        toStation: 'NDLS',
        boardingDate: '2026-12-18',
        variant: 'livetrue',
        candidates: [
          {
            trainNumber: '99901',
            departureAt: '2026-12-18T18:00:00+05:30',
            departureProvenance: 'predicted',
            fromStation: 'PNBE',
            toStation: 'NDLS',
            boardingDate: '2026-12-18',
            dataLabel: 'LIVE',
          },
        ],
        fetchedAt: '2026-12-18T17:10:00+05:30',
        expiresAtEpochSeconds: Math.floor(Date.parse('2026-12-18T17:20:00+05:30') / 1000),
        ttlEpochSeconds: Math.floor(Date.parse('2026-12-18T17:20:00+05:30') / 1000),
      },
      Math.floor(Date.parse('2026-12-18T17:10:00+05:30') / 1000)
    );
    expect(newerSaved).toBe(true);

    // Older fetchedAt cannot overwrite newer entry
    const olderWrite = await cacheRepo.put(
      {
        cacheKey: 'LIVE#PNBE#NDLS#2026-12-18#livetrue',
        dataLabel: 'LIVE',
        fromStation: 'PNBE',
        toStation: 'NDLS',
        boardingDate: '2026-12-18',
        variant: 'livetrue',
        candidates: [],
        fetchedAt: '2026-12-18T17:05:00+05:30',
        expiresAtEpochSeconds: Math.floor(Date.parse('2026-12-18T17:25:00+05:30') / 1000),
        ttlEpochSeconds: Math.floor(Date.parse('2026-12-18T17:25:00+05:30') / 1000),
      },
      Math.floor(Date.parse('2026-12-18T17:11:00+05:30') / 1000)
    );
    expect(olderWrite).toBe(false);

    // Concurrent single-flight on fresh repo
    const repos = createInMemoryRepos();
    await seedFreshLiveSnapshots(repos, {
      nowIso: '2026-12-18T16:40:00+05:30',
      sourceUpdatedAt: '2026-12-18T16:38:00+05:30',
      arrivalA: '2026-12-18T16:50:00+05:30',
    });
    const c1 = await createJourney(
      makeLiveJourneyOverrides() as Parameters<typeof createJourney>[0],
      repos,
      { nowIso: '2026-12-18T16:30:00+05:30' }
    );
    const c2 = await createJourney(
      makeLiveJourneyOverrides({ profilePreset: 'normal' }) as Parameters<typeof createJourney>[0],
      repos,
      { nowIso: '2026-12-18T16:30:00+05:30' }
    );
    const j1 = (await repos.journeys.getById(c1.journeyId))!;
    const j2 = (await repos.journeys.getById(c2.journeyId))!;

    let calls = 0;
    const slowProvider: AlternativesProvider = {
      label: 'LIVE',
      async fetchCandidates(req) {
        calls += 1;
        await new Promise((r) => setTimeout(r, 25));
        return {
          fetchedAt: req.nowIso,
          upstreamRequests: 1,
          candidates: [
            {
              trainNumber: '12309',
              departureAt: '2026-12-18T18:30:00+05:30',
              departureProvenance: 'predicted',
              fromStation: 'PNBE',
              toStation: 'NDLS',
              boardingDate: '2026-12-18',
              dataLabel: 'LIVE',
            },
          ],
        };
      },
    };

    const [a, b] = await Promise.all([
      getJourneyAlternatives(j1, repos, {
        nowIso: '2026-12-18T16:40:00+05:30',
        alternativesProviders: { LIVE: slowProvider },
      }),
      getJourneyAlternatives(j2, repos, {
        nowIso: '2026-12-18T16:40:00+05:30',
        alternativesProviders: { LIVE: slowProvider },
      }),
    ]);

    expect(calls).toBe(1);
    expect(a.availability).toBe('OK');
    expect(b.availability).toBe('OK');
  });

  it('enforces per-journey 60s refresh cooldown, recovers abandoned 30s claims, and does not cache upstream errors', async () => {
    const repos = createInMemoryRepos();
    await seedFreshLiveSnapshots(repos, {
      nowIso: '2026-12-18T16:40:00+05:30',
      sourceUpdatedAt: '2026-12-18T16:38:00+05:30',
      arrivalA: '2026-12-18T16:50:00+05:30',
    });
    const created = await createJourney(
      makeLiveJourneyOverrides() as Parameters<typeof createJourney>[0],
      repos,
      { nowIso: '2026-12-18T16:30:00+05:30' }
    );
    const journey = (await repos.journeys.getById(created.journeyId))!;

    let calls = 0;
    let shouldFail = true;
    const flakyProvider: AlternativesProvider = {
      label: 'LIVE',
      async fetchCandidates(req) {
        calls += 1;
        if (shouldFail) {
          throw new AlternativesUpstreamError('Rate limit', false, 'UPSTREAM_RATE_LIMITED');
        }
        return {
          fetchedAt: req.nowIso,
          upstreamRequests: 1,
          candidates: [
            {
              trainNumber: '12309',
              departureAt: '2026-12-18T18:30:00+05:30',
              departureProvenance: 'predicted',
              fromStation: 'PNBE',
              toStation: 'NDLS',
              boardingDate: '2026-12-18',
              dataLabel: 'LIVE',
            },
          ],
        };
      },
    };

    // 1. Failing 429 attempt does not populate cache and triggers failure cooldown
    const failRes = await getJourneyAlternatives(journey, repos, {
      nowIso: '2026-12-18T16:40:00+05:30',
      alternativesProviders: { LIVE: flakyProvider },
      cacheTtlSeconds: 10,
      refreshCooldownSeconds: 60,
    });
    expect(failRes.availability).toBe('UPSTREAM_UNAVAILABLE');
    expect(failRes.reasonCode).toBe('UPSTREAM_RATE_LIMITED');
    expect(calls).toBe(1);

    // 2. Immediate retry at +15s is blocked by cooldown (0 upstream calls)
    shouldFail = false;
    const cooledRes = await getJourneyAlternatives(journey, repos, {
      nowIso: '2026-12-18T16:40:15+05:30',
      alternativesProviders: { LIVE: flakyProvider },
      cacheTtlSeconds: 10,
      refreshCooldownSeconds: 60,
    });
    expect(cooledRes.reasonCode).toBe('REFRESH_COOLDOWN_ACTIVE');
    expect(cooledRes.refreshCooldownActive).toBe(true);
    expect(calls).toBe(1);

    // 3. After 60s passes (+65s), succeeds cleanly
    const okRes = await getJourneyAlternatives(journey, repos, {
      nowIso: '2026-12-18T16:41:05+05:30',
      alternativesProviders: { LIVE: flakyProvider },
      cacheTtlSeconds: 10,
      refreshCooldownSeconds: 60,
    });
    expect(okRes.availability).toBe('OK');
    expect(calls).toBe(2);

    // 4. Abandoned claim expires after 30s lease & allows clean takeover
    const abClaim1 = await repos.alternativesCache!.tryClaimRefresh({
      claimKey: 'TEST_CLAIM',
      claimToken: 'tok1',
      nowUtcIso: '2026-12-18T12:00:00.000Z',
      claimExpiresAtUtc: '2026-12-18T12:00:30.000Z',
      minCooldownSeconds: 60,
    });
    expect(abClaim1.acquired).toBe(true);
    const conflict = await repos.alternativesCache!.tryClaimRefresh({
      claimKey: 'TEST_CLAIM',
      claimToken: 'tok2',
      nowUtcIso: '2026-12-18T12:00:10.000Z',
      claimExpiresAtUtc: '2026-12-18T12:00:40.000Z',
      minCooldownSeconds: 60,
    });
    expect(conflict.acquired).toBe(false);
    expect(conflict.reason).toBe('IN_FLIGHT_CONFLICT');
    const recovered = await repos.alternativesCache!.tryClaimRefresh({
      claimKey: 'TEST_CLAIM',
      claimToken: 'tok3',
      nowUtcIso: '2026-12-18T12:00:35.000Z',
      claimExpiresAtUtc: '2026-12-18T12:01:05.000Z',
      minCooldownSeconds: 60,
    });
    expect(recovered.acquired).toBe(true);
  });

  it('handles midnight primaryDate shift, second-date partialCoverage (cap=1) vs full coverage (cap=2), and not-running counts', async () => {
    const repos = createInMemoryRepos();
    await seedFreshLiveSnapshots(repos, {
      nowIso: '2026-12-18T23:25:00+05:30',
      sourceUpdatedAt: '2026-12-18T23:22:00+05:30',
      arrivalA: '2026-12-18T23:30:00+05:30',
      arrivalAProvenance: 'predicted',
      departureB: '2026-12-18T23:55:00+05:30',
    });

    const created = await createJourney(
      makeLiveJourneyOverrides({ profilePreset: 'luggage' }) as Parameters<typeof createJourney>[0],
      repos,
      { nowIso: '2026-12-18T23:00:00+05:30' }
    );
    const journey = (await repos.journeys.getById(created.journeyId))!;

    const queriedDates: string[] = [];
    const midnightProvider: AlternativesProvider = {
      label: 'LIVE',
      async fetchCandidates(req) {
        queriedDates.push(req.boardingDate);
        const candidates: AlternativeCandidate[] =
          req.boardingDate === '2026-12-19'
            ? [
                {
                  trainNumber: '12310',
                  trainName: 'Late Night Exp',
                  departureAt: '2026-12-19T01:15:00+05:30',
                  departureProvenance: 'predicted',
                  fromStation: 'PNBE',
                  toStation: 'NDLS',
                  boardingDate: '2026-12-19',
                  dataLabel: 'LIVE',
                },
              ]
            : [];
        return {
          fetchedAt: req.nowIso,
          upstreamRequests: 1,
          rawTrainCount: req.boardingDate === '2026-12-18' ? 2 : 1,
          notRunningCount: req.boardingDate === '2026-12-18' ? 2 : 0,
          candidates,
        };
      },
    };

    // Case 1: now=23:25, etaA=23:25 predicted, transfer=25 -> earliestFeasible = 23:50 on 2026-12-18, horizon crosses 2026-12-19
    // With maxUpstreamRequests = 1 -> queries only 2026-12-18, flags partialCoverage & unsearchedDates=['2026-12-19']
    const resCap1 = await getJourneyAlternatives(journey, repos, {
      nowIso: '2026-12-18T23:25:00+05:30',
      alternativesProviders: { LIVE: midnightProvider },
      maxUpstreamRequests: 1,
    });
    expect(resCap1.reasonCode).toBe('NO_FEASIBLE_OPTIONS');
    expect(queriedDates).toEqual(['2026-12-18']);
    expect(resCap1.availability).toBe('NO_FEASIBLE_OPTIONS'); // not-running existed on 12-18!
    expect(resCap1.partialCoverage).toBe(true);
    expect(resCap1.unsearchedDates).toEqual(['2026-12-19']);

    // Case 2: Fresh journey with maxUpstreamRequests = 2 -> cached 2026-12-18 (0 extra) + queries 2026-12-19 -> finds 12310!
    const created2 = await createJourney(
      makeLiveJourneyOverrides({ profilePreset: 'luggage' }) as Parameters<typeof createJourney>[0],
      repos,
      { nowIso: '2026-12-18T23:00:00+05:30' }
    );
    const journey2 = (await repos.journeys.getById(created2.journeyId))!;
    const resCap2 = await getJourneyAlternatives(journey2, repos, {
      nowIso: '2026-12-18T23:25:00+05:30',
      alternativesProviders: { LIVE: midnightProvider },
      maxUpstreamRequests: 2,
    });
    expect(queriedDates).toEqual(['2026-12-18', '2026-12-19']);
    expect(resCap2.availability).toBe('OK');
    expect(resCap2.alternatives[0]!.trainNumber).toBe('12310');
    expect(resCap2.partialCoverage).toBeUndefined();

    // Case 3: When now=23:50, etaA=23:50 + 25m -> earliestFeasible is already 00:15 on 2026-12-19 -> primaryDate is 2026-12-19!
    queriedDates.length = 0;
    const reposFresh = createInMemoryRepos();
    await seedFreshLiveSnapshots(reposFresh, {
      nowIso: '2026-12-18T23:50:00+05:30',
      sourceUpdatedAt: '2026-12-18T23:45:00+05:30',
      arrivalA: '2026-12-18T23:55:00+05:30',
      arrivalAProvenance: 'predicted',
      departureB: '2026-12-19T00:05:00+05:30',
    });
    const created3 = await createJourney(
      makeLiveJourneyOverrides({ profilePreset: 'luggage' }) as Parameters<typeof createJourney>[0],
      reposFresh,
      { nowIso: '2026-12-18T23:30:00+05:30' }
    );
    const journey3 = (await reposFresh.journeys.getById(created3.journeyId))!;
    const resShift = await getJourneyAlternatives(journey3, reposFresh, {
      nowIso: '2026-12-18T23:50:00+05:30',
      alternativesProviders: { LIVE: midnightProvider },
      maxUpstreamRequests: 1,
    });
    expect(queriedDates).toEqual(['2026-12-19']);
    expect(resShift.availability).toBe('OK');
    expect(resShift.basis?.boardingDate).toBe('2026-12-18');
    expect(resShift.basis?.earliestFeasibleDepartureAt).toBe('2026-12-19T00:20:00+05:30');
  });

  it('preserves rawTrainCount and notRunningCount on cache hits so empty not-running routes do not flip to NO_TRAINS_FOUND', async () => {
    const repos = createInMemoryRepos();
    await seedFreshLiveSnapshots(repos, {
      nowIso: '2026-12-18T10:50:00+05:30',
      sourceUpdatedAt: '2026-12-18T10:45:00+05:30',
      arrivalA: '2026-12-18T11:00:00+05:30',
      arrivalAProvenance: 'predicted',
      departureB: '2026-12-18T11:10:00+05:30',
    });

    const c1 = await createJourney(
      makeLiveJourneyOverrides() as Parameters<typeof createJourney>[0],
      repos,
      { nowIso: '2026-12-18T10:40:00+05:30' }
    );
    const c2 = await createJourney(
      makeLiveJourneyOverrides({ profilePreset: 'normal' }) as Parameters<typeof createJourney>[0],
      repos,
      { nowIso: '2026-12-18T10:40:00+05:30' }
    );
    const j1 = (await repos.journeys.getById(c1.journeyId))!;
    const j2 = (await repos.journeys.getById(c2.journeyId))!;

    let upstreamCalls = 0;
    const allNotRunningProvider: AlternativesProvider = {
      label: 'LIVE',
      async fetchCandidates(req) {
        upstreamCalls += 1;
        return {
          fetchedAt: req.nowIso,
          upstreamRequests: 1,
          rawTrainCount: 5,
          notRunningCount: 5,
          timingUnavailableCount: 0,
          unknownStatusCount: 0,
          candidates: [],
        };
      },
    };

    const resMiss = await getJourneyAlternatives(j1, repos, {
      nowIso: '2026-12-18T10:50:00+05:30',
      alternativesProviders: { LIVE: allNotRunningProvider },
      maxUpstreamRequests: 1,
    });
    expect(upstreamCalls).toBe(1);
    expect(resMiss.availability).toBe('NO_FEASIBLE_OPTIONS');

    const resHit = await getJourneyAlternatives(j2, repos, {
      nowIso: '2026-12-18T10:51:00+05:30',
      alternativesProviders: { LIVE: allNotRunningProvider },
      maxUpstreamRequests: 1,
    });
    expect(upstreamCalls).toBe(1);
    expect(resHit.availability).toBe('NO_FEASIBLE_OPTIONS');
    expect(resHit.reasonCode).toBe('NO_FEASIBLE_OPTIONS');
  });

  it('re-checks route cache after acquiring ROUTE# lock (0 upstream calls) and releases only owned claims (Task 1A)', async () => {
    const repos = createInMemoryRepos();
    const nowIso = '2026-12-18T16:40:00+05:30';
    const epoch = Math.floor(Date.parse(nowIso) / 1000);
    await seedFreshLiveSnapshots(repos, {
      nowIso,
      sourceUpdatedAt: '2026-12-18T16:38:00+05:30',
      arrivalA: '2026-12-18T16:50:00+05:30',
      arrivalAProvenance: 'predicted',
      departureB: '2026-12-18T16:55:00+05:30',
    });

    const c1 = await createJourney(
      makeLiveJourneyOverrides() as Parameters<typeof createJourney>[0],
      repos,
      { nowIso: '2026-12-18T16:30:00+05:30' }
    );
    const j1 = (await repos.journeys.getById(c1.journeyId))!;

    // Seed an unrelated process's active claim to verify we never release another owner's claim.
    await repos.alternativesCache!.tryClaimRefresh({
      claimKey: 'JRN#other_jrn#LIVE#PNBE#NDLS#2026-12-18#livetrue',
      claimToken: 'other-worker-tok',
      nowUtcIso: new Date(epoch * 1000).toISOString(),
      claimExpiresAtUtc: new Date((epoch + 60) * 1000).toISOString(),
      minCooldownSeconds: 0,
    });

    const cache = repos.alternativesCache!;
    const origTryClaim = cache.tryClaimRefresh.bind(cache);
    const origRelease = cache.releaseRefreshClaim.bind(cache);
    const releasedKeys: string[] = [];
    let injectedRace = false;

    cache.tryClaimRefresh = async (params) => {
      if (params.claimKey.startsWith('ROUTE#') && !injectedRace) {
        injectedRace = true;
        // Another worker finished populating the route cache just before we acquired ROUTE# lock.
        await cache.put(
          {
            cacheKey: 'LIVE#PNBE#NDLS#2026-12-18#livetrue',
            dataLabel: 'LIVE',
            fromStation: 'PNBE',
            toStation: 'NDLS',
            boardingDate: '2026-12-18',
            variant: 'livetrue',
            fetchedAt: nowIso,
            expiresAtEpochSeconds: epoch + 600,
            ttlEpochSeconds: epoch + 600,
            candidates: [
              {
                trainNumber: '12393',
                trainName: 'Sampoorna Kranti',
                departureAt: '2026-12-18T19:00:00+05:30',
                departureProvenance: 'predicted',
                fromStation: 'PNBE',
                toStation: 'NDLS',
                boardingDate: '2026-12-18',
                dataLabel: 'LIVE',
              },
            ],
          },
          epoch
        );
      }
      return origTryClaim(params);
    };

    cache.releaseRefreshClaim = async (params) => {
      releasedKeys.push(params.claimKey);
      return origRelease(params);
    };

    let upstreamCalls = 0;
    const provider: AlternativesProvider = {
      label: 'LIVE',
      async fetchCandidates() {
        upstreamCalls += 1;
        throw new Error('Provider MUST NOT be called when post-lock cache hit exists');
      },
    };

    const res = await getJourneyAlternatives(j1, repos, {
      nowIso,
      alternativesProviders: { LIVE: provider },
    });

    expect(res.availability).toBe('OK');
    expect(upstreamCalls).toBe(0);
    expect(res.alternatives.map((a) => a.trainNumber)).toEqual(['12393']);
    expect(releasedKeys).toContain(`JRN#${j1.journeyId}#LIVE#PNBE#NDLS#2026-12-18#livetrue`);
    expect(releasedKeys).toContain('ROUTE#LIVE#PNBE#NDLS#2026-12-18#livetrue');

    // Unrelated active claim MUST remain owned by other worker.
    const otherBlocked = await cache.tryClaimRefresh({
      claimKey: 'JRN#other_jrn#LIVE#PNBE#NDLS#2026-12-18#livetrue',
      claimToken: 'attacker-tok',
      nowUtcIso: new Date((epoch + 10) * 1000).toISOString(),
      claimExpiresAtUtc: new Date((epoch + 60) * 1000).toISOString(),
      minCooldownSeconds: 0,
    });
    expect(otherBlocked.acquired).toBe(false);
  });
});
