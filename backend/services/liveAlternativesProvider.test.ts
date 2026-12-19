import { describe, expect, it } from 'vitest';
import {
  InMemoryAlternativesCacheRepo,
  InMemoryBudgetRepo,
} from '../repositories/inMemoryRepo';
import {
  AlternativesBudgetProtectedError,
  AlternativesUpstreamError,
} from './alternativesProviders';
import {
  AlternativesSmokePreconditionError,
  parseAlternativesSmokeArgs,
  runAlternativesSmoke,
} from './alternativesSmoke';
import { LiveAlternativesProvider } from './liveAlternativesProvider';

const NOW_ISO = '2026-12-18T17:00:00+05:30';
const CYCLE_KEY = '2026-12-14';

async function createSyncedBudget(used = 18, limit = 500, reserveFloor = 150) {
  const repo = new InMemoryBudgetRepo();
  await repo.syncFromProvider({
    cycleKey: CYCLE_KEY,
    used,
    limit,
    reserveFloor,
    syncedAtIso: NOW_ISO,
  });
  return repo;
}

function makeOkBetweenResponse() {
  return {
    success: true,
    data: {
      from: { code: 'PNBE' },
      to: { code: 'NDLS' },
      trains: [
        {
          train: { number: '12309', name: 'Rajdhani' },
          from: { code: 'PNBE', departure: '19:10', day: 1, sequence: 1 },
          to: { code: 'NDLS', arrival: '07:40', day: 2, sequence: 6 },
          live: {
            type: 'upcoming',
            startDate: '2026-12-18',
            expectedDepartureTime: '2026-12-18T19:20:00+05:30',
          },
        },
      ],
    },
  };
}

describe('LiveAlternativesProvider & alternativesSmoke hardening', () => {
  it('sends Bearer auth in header only, keeps key out of URL, and extracts redacted quota headers', async () => {
    const budgetRepo = await createSyncedBudget(18, 500, 150);
    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;

    const provider = new LiveAlternativesProvider({
      apiKey: 'fake_live_key_for_test_only',
      enableLiveRailRadar: true,
      budgetRepo,
      fetchImpl: async (url, init) => {
        capturedUrl = String(url);
        capturedInit = init;
        return new Response(JSON.stringify(makeOkBetweenResponse()), {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'x-ratelimit-remaining-month': '481',
            'x-ratelimit-remaining-minute': '29',
            'set-cookie': 'secret=ignored',
          },
        });
      },
    });

    const result = await provider.fetchCandidates({
      fromStation: 'PNBE',
      toStation: 'NDLS',
      boardingDate: '2026-12-18',
      nowIso: NOW_ISO,
    });

    expect(capturedUrl).toBe(
      'https://api.railradar.in/v1/trains/between/PNBE/NDLS?date=2026-12-18&live=true'
    );
    expect(capturedUrl).not.toContain('fake_live_key_for_test_only');
    expect(capturedInit?.redirect).toBe('manual');
    const hdrs = capturedInit?.headers as Record<string, string>;
    expect(hdrs.Authorization).toBe('Bearer fake_live_key_for_test_only');
    expect(result.candidates).toHaveLength(1);
    expect(result.quotaHeaders).toEqual({
      remainingMonth: '481',
      remainingMinute: '29',
    });
    expect((await budgetRepo.get(CYCLE_KEY)).used).toBe(19);
  });

  it('rejects non-HTTPS non-loopback origins and unexpected 3xx redirects', async () => {
    const budgetRepo = await createSyncedBudget(18, 500, 150);

    expect(
      () =>
        new LiveAlternativesProvider({
          baseUrl: 'http://api.railradar.in/v1',
          apiKey: 'fake_live_key_for_test_only',
          enableLiveRailRadar: true,
          budgetRepo,
        })
    ).toThrow(AlternativesUpstreamError);

    const provider = new LiveAlternativesProvider({
      apiKey: 'fake_live_key_for_test_only',
      enableLiveRailRadar: true,
      budgetRepo,
      fetchImpl: async () =>
        new Response('', {
          status: 302,
          headers: { location: 'https://evil.example/' },
        }),
    });

    await expect(
      provider.fetchCandidates({
        fromStation: 'PNBE',
        toStation: 'NDLS',
        boardingDate: '2026-12-18',
        nowIso: NOW_ISO,
      })
    ).rejects.toMatchObject({ reasonCode: 'UPSTREAM_REDIRECT_REJECTED' });
  });

  it('enforces response size limit and timeout across body reads without retrying', async () => {
    const budgetRepo = await createSyncedBudget(18, 500, 150);
    let calls = 0;

    const oversizedProvider = new LiveAlternativesProvider({
      apiKey: 'fake_live_key_for_test_only',
      enableLiveRailRadar: true,
      budgetRepo,
      maxResponseBytes: 128,
      fetchImpl: async () => {
        calls += 1;
        return new Response(JSON.stringify({ big: 'x'.repeat(300) }), { status: 200 });
      },
    });
    await expect(
      oversizedProvider.fetchCandidates({
        fromStation: 'PNBE',
        toStation: 'NDLS',
        boardingDate: '2026-12-18',
        nowIso: NOW_ISO,
      })
    ).rejects.toMatchObject({ reasonCode: 'UPSTREAM_RESPONSE_TOO_LARGE' });
    expect(calls).toBe(1);
    expect((await budgetRepo.get(CYCLE_KEY)).used).toBe(19);

    const timeoutProvider = new LiveAlternativesProvider({
      apiKey: 'fake_live_key_for_test_only',
      enableLiveRailRadar: true,
      budgetRepo,
      timeoutMs: 15,
      fetchImpl: async (_url, init) => {
        calls += 1;
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      },
    });

    await expect(
      timeoutProvider.fetchCandidates({
        fromStation: 'PNBE',
        toStation: 'NDLS',
        boardingDate: '2026-12-18',
        nowIso: NOW_ISO,
      })
    ).rejects.toMatchObject({ reasonCode: 'UPSTREAM_TIMEOUT' });
    expect(calls).toBe(2);
    expect((await budgetRepo.get(CYCLE_KEY)).used).toBe(20);
  });

  it('refuses un-synced budget, enforces 150 reserve floor boundary, prevents concurrent over-spend, and aborts on 401/403/429 without retry', async () => {
    // 1. Un-synced budget blocked with 0 fetch calls
    const unsynced = new InMemoryBudgetRepo();
    let fetchCalls = 0;
    const pUnsynced = new LiveAlternativesProvider({
      apiKey: 'fake_live_key_for_test_only',
      enableLiveRailRadar: true,
      budgetRepo: unsynced,
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response(JSON.stringify(makeOkBetweenResponse()), { status: 200 });
      },
    });
    await expect(
      pUnsynced.fetchCandidates({
        fromStation: 'PNBE',
        toStation: 'NDLS',
        boardingDate: '2026-12-18',
        nowIso: NOW_ISO,
      })
    ).rejects.toBeInstanceOf(AlternativesBudgetProtectedError);
    expect(fetchCalls).toBe(0);

    // 2. Exact reserve floor boundary (349/500 with reserve 150 -> effectiveLimit 350 -> 1 allowed, next blocked)
    const boundaryRepo = await createSyncedBudget(349, 500, 150);
    const pBoundary = new LiveAlternativesProvider({
      apiKey: 'fake_live_key_for_test_only',
      enableLiveRailRadar: true,
      budgetRepo: boundaryRepo,
      maxOperationRequests: 2,
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response(JSON.stringify(makeOkBetweenResponse()), { status: 200 });
      },
    });
    const [r1, r2] = await Promise.allSettled([
      pBoundary.fetchCandidates({
        fromStation: 'PNBE',
        toStation: 'NDLS',
        boardingDate: '2026-12-18',
        nowIso: NOW_ISO,
      }),
      pBoundary.fetchCandidates({
        fromStation: 'PNBE',
        toStation: 'NDLS',
        boardingDate: '2026-12-19',
        nowIso: NOW_ISO,
      }),
    ]);
    expect([r1.status, r2.status].sort()).toEqual(['fulfilled', 'rejected']);
    expect(fetchCalls).toBe(1);
    expect((await boundaryRepo.get(CYCLE_KEY)).used).toBe(350);
    expect((await boundaryRepo.get(CYCLE_KEY)).usableRemaining).toBe(0);

    // 3. 401/403/429 stop immediately with 0 retries (and 5xx/invalid JSON charge 1 attempt, 0 retries)
    for (const status of [401, 403, 429, 500]) {
      const repo = await createSyncedBudget(18, 500, 150);
      let attempts = 0;
      const pErr = new LiveAlternativesProvider({
        apiKey: 'fake_live_key_for_test_only',
        enableLiveRailRadar: true,
        budgetRepo: repo,
        fetchImpl: async () => {
          attempts += 1;
          return new Response('err', { status });
        },
      });
      await expect(
        pErr.fetchCandidates({
          fromStation: 'PNBE',
          toStation: 'NDLS',
          boardingDate: '2026-12-18',
          nowIso: NOW_ISO,
        })
      ).rejects.toBeInstanceOf(AlternativesUpstreamError);
      expect(attempts).toBe(1);
      expect((await repo.get(CYCLE_KEY)).used).toBe(19);
    }
  });

  it('runAlternativesSmoke defaults to dry-run, rejects >2 max-requests, enforces cache hit = 0 HTTP attempts, and works end-to-end with --confirm mock', async () => {
    expect(() => parseAlternativesSmokeArgs(['--max-requests', '3'])).toThrow();
    expect(parseAlternativesSmokeArgs(['--from', 'pnbe', '--to', 'ndls', '--max-requests', '1'])).toMatchObject({
      fromStation: 'PNBE',
      toStation: 'NDLS',
      maxRequests: 1,
      confirm: false,
    });

    const budgetRepo = await createSyncedBudget(18, 500, 150);
    const cacheRepo = new InMemoryAlternativesCacheRepo();
    let httpCalls = 0;

    // 1. Default dry-run makes ZERO fetch calls
    const drySummary = await runAlternativesSmoke(
      { fromStation: 'PNBE', toStation: 'NDLS', boardingDate: '2026-12-18' },
      {
        budgetRepo,
        alternativesCacheRepo: cacheRepo,
        now: () => new Date(NOW_ISO),
        fetchImpl: async () => {
          httpCalls += 1;
          return new Response(JSON.stringify(makeOkBetweenResponse()), { status: 200 });
        },
      }
    );
    expect(drySummary.dryRun).toBe(true);
    expect(drySummary.upstreamHttpAttempts).toBe(0);
    expect(httpCalls).toBe(0);

    // 2. Requires opt-in even with --confirm
    await expect(
      runAlternativesSmoke(
        { fromStation: 'PNBE', toStation: 'NDLS', boardingDate: '2026-12-18', confirm: true },
        {
          budgetRepo,
          alternativesCacheRepo: cacheRepo,
          apiKey: 'fake_live_key_for_test_only',
          enableLiveRailRadar: false,
          now: () => new Date(NOW_ISO),
        }
      )
    ).rejects.toBeInstanceOf(AlternativesSmokePreconditionError);

    // 3. First confirmed run calls fetch once & caches result
    const liveSummary1 = await runAlternativesSmoke(
      { fromStation: 'PNBE', toStation: 'NDLS', boardingDate: '2026-12-18', confirm: true, maxRequests: 2 },
      {
        budgetRepo,
        alternativesCacheRepo: cacheRepo,
        apiKey: 'fake_live_key_for_test_only',
        enableLiveRailRadar: true,
        now: () => new Date(NOW_ISO),
        fetchImpl: async () => {
          httpCalls += 1;
          return new Response(JSON.stringify(makeOkBetweenResponse()), { status: 200 });
        },
      }
    );
    expect(liveSummary1.dryRun).toBe(false);
    expect(liveSummary1.cacheHit).toBe(false);
    expect(liveSummary1.upstreamHttpAttempts).toBe(1);
    expect(liveSummary1.eligibleRankedCount).toBe(1);
    expect(liveSummary1.budgetAfter.used).toBe(19);
    expect(JSON.stringify(liveSummary1)).not.toContain('fake_live_key_for_test_only');

    // 4. Second confirmed run within TTL hits cache -> ZERO upstream requests, ZERO budget charge, & preserves diagnostic stats!
    const liveSummary2 = await runAlternativesSmoke(
      { fromStation: 'PNBE', toStation: 'NDLS', boardingDate: '2026-12-18', confirm: true, maxRequests: 2 },
      {
        budgetRepo,
        alternativesCacheRepo: cacheRepo,
        apiKey: 'fake_live_key_for_test_only',
        enableLiveRailRadar: true,
        now: () => new Date('2026-12-18T17:02:00+05:30'),
        fetchImpl: async () => {
          httpCalls += 1;
          return new Response(JSON.stringify(makeOkBetweenResponse()), { status: 200 });
        },
      }
    );
    expect(liveSummary2.cacheHit).toBe(true);
    expect(liveSummary2.upstreamHttpAttempts).toBe(0);
    expect(httpCalls).toBe(1);
    expect(liveSummary2.budgetAfter.used).toBe(19);
    expect(liveSummary2.diagnosticStatsAvailable).toBe(true);
    expect(liveSummary2.rawTrainCount).toBe(1);
    expect(liveSummary2.cachedCandidateCount).toBe(1);
    expect(liveSummary2.rankCounts?.listed).toBe(1);

    // 5. Preserve exact multi-category normalisation stats across live -> cached, and never misreport legacy cache entries lacking stats
    const legacyEpoch = Math.floor(Date.parse('2026-12-18T12:00:00Z') / 1000);
    const richPayload = {
      success: true,
      data: {
        from: { code: 'PNBE' },
        to: { code: 'NDLS' },
        trains: [
          {
            train: { number: '12301', name: 'Rajdhani Departed' },
            from: { code: 'PNBE', departure: '16:00', day: 1, sequence: 1 },
            to: { code: 'NDLS', arrival: '04:00', day: 2, sequence: 5 },
            live: { type: 'departed', startDate: '2026-12-18', departedAt: '2026-12-18T16:10:00+05:30' },
          },
          {
            train: { number: '12302', name: 'Tight Upcoming' },
            from: { code: 'PNBE', departure: '18:00', day: 1, sequence: 1 },
            to: { code: 'NDLS', arrival: '06:00', day: 2, sequence: 5 },
            live: { type: 'upcoming', startDate: '2026-12-18', expectedDepartureTime: '2026-12-18T18:05:00+05:30' },
          },
          {
            train: { number: '12303', name: 'Overdue Timing' },
            from: { code: 'PNBE', departure: '17:30', day: 1, sequence: 1 },
            to: { code: 'NDLS', arrival: '05:30', day: 2, sequence: 5 },
            live: { type: 'at-station', startDate: '2026-12-18', expectedDepartureTime: '2026-12-18T17:40:00+05:30' },
          },
          {
            train: { number: '12304', name: 'Not Running 1' },
            from: { code: 'PNBE', departure: '19:00', day: 1, sequence: 1 },
            to: { code: 'NDLS', arrival: '07:00', day: 2, sequence: 5 },
            live: { type: 'not-running', startDate: '2026-12-18' },
          },
          {
            train: { number: '12305', name: 'Not Running 2' },
            from: { code: 'PNBE', departure: '20:00', day: 1, sequence: 1 },
            to: { code: 'NDLS', arrival: '08:00', day: 2, sequence: 5 },
            live: { type: 'not-running', startDate: '2026-12-18' },
          },
        ],
      },
    };
    const statsCacheRepo = new InMemoryAlternativesCacheRepo();
    const smokeRich = await runAlternativesSmoke(
      { fromStation: 'PNBE', toStation: 'NDLS', boardingDate: '2026-12-18', confirm: true, maxRequests: 2 },
      {
        budgetRepo,
        alternativesCacheRepo: statsCacheRepo,
        apiKey: 'fake_live_key_for_test_only',
        enableLiveRailRadar: true,
        now: () => new Date('2026-12-18T17:50:00+05:30'),
        fetchImpl: async () => new Response(JSON.stringify(richPayload), { status: 200 }),
      }
    );
    expect(smokeRich.rawTrainCount).toBe(5);
    expect(smokeRich.notRunningCount).toBe(2);
    expect(smokeRich.timingUnavailableCount).toBe(1);
    expect(smokeRich.cachedCandidateCount).toBe(2);
    expect(smokeRich.eligibleRankedCount).toBe(0);
    expect(smokeRich.rankCounts).toMatchObject({ departedOrCancelled: 1, infeasible: 1, listed: 0 });

    const smokeRichCached = await runAlternativesSmoke(
      { fromStation: 'PNBE', toStation: 'NDLS', boardingDate: '2026-12-18', confirm: true, maxRequests: 2 },
      {
        budgetRepo,
        alternativesCacheRepo: statsCacheRepo,
        apiKey: 'fake_live_key_for_test_only',
        enableLiveRailRadar: true,
        now: () => new Date('2026-12-18T17:51:00+05:30'),
      }
    );
    expect(smokeRichCached.cacheHit).toBe(true);
    expect(smokeRichCached.diagnosticStatsAvailable).toBe(true);
    expect(smokeRichCached.rawTrainCount).toBe(5);
    expect(smokeRichCached.notRunningCount).toBe(2);
    expect(smokeRichCached.timingUnavailableCount).toBe(1);
    expect(smokeRichCached.cachedCandidateCount).toBe(2);
    expect(smokeRichCached.rankCounts).toMatchObject({ departedOrCancelled: 1, infeasible: 1, listed: 0 });

    // Legacy cache entry without `.stats`: must report `null` counts instead of pretending `cachedCandidateCount` is `rawTrainCount`
    const legacyRepo = new InMemoryAlternativesCacheRepo();
    await legacyRepo.put(
      {
        cacheKey: 'LIVE#PNBE#NDLS#2026-12-19#livetrue',
        dataLabel: 'LIVE',
        fromStation: 'PNBE',
        toStation: 'NDLS',
        boardingDate: '2026-12-19',
        variant: 'livetrue',
        candidates: [
          {
            trainNumber: '12309',
            departureAt: '2026-12-19T19:00:00+05:30',
            departureProvenance: 'predicted',
            fromStation: 'PNBE',
            toStation: 'NDLS',
            boardingDate: '2026-12-19',
            dataLabel: 'LIVE',
          },
        ],
        fetchedAt: '2026-12-18T17:30:00+05:30',
        expiresAtEpochSeconds: legacyEpoch + 600,
        ttlEpochSeconds: legacyEpoch + 1200,
      },
      legacyEpoch
    );
    const legacyCached = await runAlternativesSmoke(
      { fromStation: 'PNBE', toStation: 'NDLS', boardingDate: '2026-12-19', confirm: true, maxRequests: 2 },
      {
        budgetRepo,
        alternativesCacheRepo: legacyRepo,
        apiKey: 'fake_live_key_for_test_only',
        enableLiveRailRadar: true,
        now: () => new Date('2026-12-18T12:01:00Z'),
      }
    );
    expect(legacyCached.cacheHit).toBe(true);
    expect(legacyCached.diagnosticStatsAvailable).toBe(false);
    expect(legacyCached.rawTrainCount).toBeNull();
    expect(legacyCached.notRunningCount).toBeNull();
    expect(legacyCached.timingUnavailableCount).toBeNull();
    expect(legacyCached.cachedCandidateCount).toBe(1);
  });

  it('Fix F: serializes concurrent Promise.all requests before reservation and consumes 0 slots when wait is aborted', async () => {
    const budgetRepo = await createSyncedBudget(18, 500, 150);
    let fakeClock = 9_000_000;
    const callTimes: number[] = [];
    const slept: number[] = [];

    const provider = new LiveAlternativesProvider({
      apiKey: 'fake_live_key_for_test_only',
      enableLiveRailRadar: true,
      budgetRepo,
      maxOperationRequests: 10,
      minRequestIntervalMs: 2200,
      nowMs: () => fakeClock,
      sleepImpl: async (ms) => {
        slept.push(ms);
        fakeClock += ms;
      },
      fetchImpl: async () => {
        callTimes.push(fakeClock);
        return new Response(JSON.stringify(makeOkBetweenResponse()), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    const [r1, r2] = await Promise.all([
      provider.fetchCandidates({
        fromStation: 'PNBE',
        toStation: 'NDLS',
        boardingDate: '2026-12-18',
        nowIso: NOW_ISO,
      }),
      provider.fetchCandidates({
        fromStation: 'PNBE',
        toStation: 'NDLS',
        boardingDate: '2026-12-19',
        nowIso: NOW_ISO,
      }),
    ]);

    expect(r1.upstreamRequests).toBe(1);
    expect(r2.upstreamRequests).toBe(1);
    expect(callTimes).toHaveLength(2);
    expect(callTimes[1]! - callTimes[0]!).toBeGreaterThanOrEqual(2200);
    expect(slept).toEqual([2200]);
    expect((await budgetRepo.get(CYCLE_KEY)).used).toBe(20);

    // Abort queued second request during pacing wait BEFORE tryConsume -> 0 reservations consumed
    provider.resetOperationAttempts();
    const controller = new AbortController();
    const p1 = provider.fetchCandidates({
      fromStation: 'PNBE',
      toStation: 'NDLS',
      boardingDate: '2026-12-20',
      nowIso: NOW_ISO,
    });
    const p2 = provider.fetchCandidates(
      {
        fromStation: 'PNBE',
        toStation: 'NDLS',
        boardingDate: '2026-12-21',
        nowIso: NOW_ISO,
      },
      { signal: controller.signal }
    );
    controller.abort();

    const [s1, s2] = await Promise.allSettled([p1, p2]);
    expect(s1.status).toBe('fulfilled');
    if (s1.status === 'fulfilled') {
      expect(s1.value.upstreamRequests).toBe(1);
    }
    expect(s2.status).toBe('rejected');
    if (s2.status === 'rejected') {
      expect(String(s2.reason)).toMatch(/aborted/i);
    }
    expect((await budgetRepo.get(CYCLE_KEY)).used).toBe(21);
  });
});
