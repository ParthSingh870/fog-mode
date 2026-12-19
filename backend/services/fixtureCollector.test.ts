import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BudgetRepo, ProofCampaignRepo } from '../../shared/types';
import { addDaysYmdUtc } from '../../shared/engine';
import { createInMemoryRepos, InMemoryBudgetRepo } from '../repositories/inMemoryRepo';
import {
  ABSOLUTE_MAX_COLLECTOR_REQUESTS,
  CollectorPreconditionError,
  parseCollectorArgs,
  runFixtureCollection,
} from './fixtureCollector';
import { exportRealHeroBundle } from './heroExporter';
import { beginProofCampaign, endProofCampaign } from './proofCampaign';

const tempDirs: string[] = [];
function makeTempDir(): string {
  const d = mkdtempSync(path.join(os.tmpdir(), 'fogmode-b3-'));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

const CYCLE_KEY = '2026-12-14';
const NOW_ISO = '2026-12-18T18:00:00+05:30';

async function createSyncedBudget(used = 19, limit = 500, reserveFloor = 150) {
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

function makeRawHistoricalTrain(params: {
  trainNumber: string;
  startDate: string;
  pnbeSchedArr?: string;
  pnbeObsArr?: string;
  pnbePredArr?: string;
  pnbeSchedDep?: string;
  pnbeObsDep?: string;
  pnbePredDep?: string;
  prevObsArr?: string;
  prevSchedArr?: string;
  prevStation?: string;
  cancelled?: boolean;
  terminated?: boolean;
  arrivalDay?: number;
  departureDay?: number;
}) {
  const prevStation = params.prevStation ?? (params.trainNumber === '12367' ? 'KIUL' : 'IPR');
  const prevSched = params.prevSchedArr ?? `${params.startDate}T14:50:00+05:30`;
  const prevObs = params.prevObsArr ?? `${params.startDate}T15:15:00+05:30`;

  const route: Array<Record<string, unknown>> = [
    {
      sequence: 1,
      stationCode: prevStation,
      isHalt: true,
      scheduledArrival: prevSched,
      scheduledDeparture: prevSched,
      actualArrival: prevObs,
      actualDeparture: prevObs,
      arrivalDay: 1,
      departureDay: 1,
    },
    {
      sequence: 2,
      stationCode: 'PNBE',
      isHalt: true,
      arrivalDay: params.arrivalDay ?? 1,
      departureDay: params.departureDay ?? 1,
      scheduledArrival: params.pnbeSchedArr ?? `${params.startDate}T16:48:00+05:30`,
      scheduledDeparture: params.pnbeSchedDep ?? `${params.startDate}T17:30:00+05:30`,
      ...(params.pnbeObsArr ? { actualArrival: params.pnbeObsArr } : {}),
      ...(params.pnbePredArr ? { predictedArrival: params.pnbePredArr } : {}),
      ...(params.pnbeObsDep ? { actualDeparture: params.pnbeObsDep } : {}),
      ...(params.pnbePredDep ? { predictedDeparture: params.pnbePredDep } : {}),
      ...(params.cancelled ? { cancelled: true } : {}),
      ...(params.terminated ? { terminated: true } : {}),
    },
  ];

  return {
    success: true,
    data: {
      trainNumber: params.trainNumber,
      trainName: params.trainNumber === '12367' ? 'Vikramshila Exp' : 'Magadh Exp',
      startDate: params.startDate,
      lastUpdatedAt: NOW_ISO,
      status: params.cancelled ? 'Cancelled' : 'Completed',
      isLive: true,
      route,
    },
  };
}

describe('B3 historical fixture collector & real hero exporter', () => {
  it('defaults to strict dry-run (0 HTTP calls, 0 file writes, 0 budget changes) and rejects invalid args or future dates', async () => {
    expect(() =>
      parseCollectorArgs(['--max-requests', String(ABSOLUTE_MAX_COLLECTOR_REQUESTS + 1)])
    ).toThrow();
    expect(() => parseCollectorArgs(['--max-requests', '0'])).toThrow();
    const parsed = parseCollectorArgs(['--max-requests', '2', '--dates', '2026-12-17']);
    expect(parsed.confirm).toBe(false);
    expect(parsed.maxRequests).toBe(2);

    const privateDir = makeTempDir();
    const budgetRepo = await createSyncedBudget(19, 500, 150);
    let fetchCalls = 0;

    const dry = await runFixtureCollection(
      { dates: ['2026-12-17', '2026-12-16'] },
      {
        budgetRepo,
        privateDir,
        now: () => new Date(NOW_ISO),
        fetchImpl: async () => {
          fetchCalls += 1;
          return new Response('{}', { status: 200 });
        },
      }
    );

    expect(dry.dryRun).toBe(true);
    expect(dry.stoppedReason).toBe('DRY_RUN');
    expect(dry.upstreamHttpAttemptsThisRun).toBe(0);
    expect(fetchCalls).toBe(0);
    expect(existsSync(path.join(privateDir, 'fixtures-manifest.json'))).toBe(false);
    expect(existsSync(path.join(privateDir, 'fixtures-ledger.jsonl'))).toBe(false);
    expect((await budgetRepo.get(CYCLE_KEY)).used).toBe(19);

    await expect(
      runFixtureCollection(
        { dates: ['2026-12-19'], confirm: false },
        { budgetRepo, privateDir, now: () => new Date(NOW_ISO) }
      )
    ).rejects.toBeInstanceOf(CollectorPreconditionError);
  });

  it('requires live opt-in & synced budget >= reserve floor, respects rate-limit pacing, enforces pilot maxRequests=2 and cumulative campaignCap=40', async () => {
    const privateDir = makeTempDir();

    // Unsynced budget refused
    const unsynced = new InMemoryBudgetRepo();
    await expect(
      runFixtureCollection(
        { dates: ['2026-12-17'], confirm: true, maxRequests: 2 },
        {
          budgetRepo: unsynced,
          privateDir,
          enableLiveRailRadar: true,
          apiKey: 'fake_collector_key_1234',
          now: () => new Date(NOW_ISO),
        }
      )
    ).rejects.toBeInstanceOf(CollectorPreconditionError);

    // Reserve floor boundary (349 used / effectiveLimit 350 -> 1 allowed, 2nd triggers BUDGET_PROTECTED)
    const tightBudget = await createSyncedBudget(349, 500, 150);
    let tightFetches = 0;
    const tightRes = await runFixtureCollection(
      { dates: ['2026-12-17'], confirm: true, maxRequests: 2, minIntervalMs: 0 },
      {
        budgetRepo: tightBudget,
        privateDir,
        enableLiveRailRadar: true,
        apiKey: 'fake_collector_key_1234',
        now: () => new Date(NOW_ISO),
        fetchImpl: async () => {
          tightFetches += 1;
          return new Response(
            JSON.stringify(
              makeRawHistoricalTrain({
                trainNumber: '12367',
                startDate: '2026-12-17',
                pnbeObsArr: '2026-12-17T17:15:00+05:30',
              })
            ),
            { status: 200 }
          );
        },
      }
    );
    expect(tightFetches).toBe(1);
    expect(tightRes.stoppedReason).toBe('BUDGET_PROTECTED');
    expect((await tightBudget.get(CYCLE_KEY)).usableRemaining).toBe(0);

    // Pilot (maxRequests=2, cumulative campaignCap=4) followed by resume run enforcing campaignCap
    const capDir = makeTempDir();
    const okBudget = await createSyncedBudget(19, 500, 150);
    const sleeps: number[] = [];
    let simClockMs = Date.parse(NOW_ISO);

    const mockFetch: typeof fetch = async (url) => {
      const sUrl = String(url);
      const trainMatch = /\/trains\/(\d+)\/live\?date=(\d{4}-\d{2}-\d{2})/.exec(sUrl);
      expect(sUrl).not.toContain('fake_collector_key_1234');
      const train = trainMatch![1]!;
      const date = trainMatch![2]!;
      const payload =
        train === '12367'
          ? makeRawHistoricalTrain({
              trainNumber: '12367',
              startDate: date,
              pnbeObsArr: `${date}T17:20:00+05:30`,
            })
          : makeRawHistoricalTrain({
              trainNumber: '20801',
              startDate: date,
              pnbeObsDep: `${date}T18:05:00+05:30`,
            });
      return new Response(JSON.stringify(payload), { status: 200 });
    };

    const pilot = await runFixtureCollection(
      {
        dates: ['2026-12-17', '2026-12-16', '2026-12-15'],
        confirm: true,
        maxRequests: 2,
        campaignCap: 4,
        minIntervalMs: 2200,
      },
      {
        budgetRepo: okBudget,
        privateDir: capDir,
        enableLiveRailRadar: true,
        apiKey: 'fake_collector_key_1234',
        now: () => new Date(simClockMs),
        sleepImpl: async (ms) => {
          sleeps.push(ms);
          simClockMs += ms;
        },
        fetchImpl: mockFetch,
      }
    );

    expect(pilot.upstreamHttpAttemptsThisRun).toBe(2);
    expect(pilot.campaignHttpAttemptsUsed).toBe(2);
    expect(pilot.totalCompletePairsCount).toBe(1);
    expect(pilot.stoppedReason).toBe('RUN_REQUEST_CAP_REACHED');
    expect(sleeps).toEqual([2200]);

    // Resume asking for maxRequests=10 stops at cumulative campaignCap=4 (only 2 more HTTP attempts!)
    const resumed = await runFixtureCollection(
      {
        dates: ['2026-12-17', '2026-12-16', '2026-12-15'],
        confirm: true,
        maxRequests: 10,
        campaignCap: 4,
        minIntervalMs: 0,
      },
      {
        budgetRepo: okBudget,
        privateDir: capDir,
        enableLiveRailRadar: true,
        apiKey: 'fake_collector_key_1234',
        now: () => new Date(simClockMs),
        fetchImpl: mockFetch,
      }
    );

    expect(resumed.reusedValidPairsCount).toBe(1); // 2026-12-17 reused from pilot with 0 HTTP calls!
    expect(resumed.newlyCompletedPairsCount).toBe(1); // 2026-12-16 fetched in 2 HTTP calls!
    expect(resumed.upstreamHttpAttemptsThisRun).toBe(2);
    expect(resumed.campaignHttpAttemptsUsed).toBe(4);
    expect(resumed.totalCompletePairsCount).toBe(2);
    expect(resumed.stoppedReason).toBe('CAMPAIGN_CAP_REACHED');
    expect((await okBudget.get(CYCLE_KEY)).used).toBe(23);
  });

  it('aborts safely on 401/429, supports interrupted mid-pair resume, prevents duplicates/overwrites, and never fabricates missing data', async () => {
    const privateDir = makeTempDir();
    const budgetRepo = await createSyncedBudget(19, 500, 150);

    // Pre-seed valid existing 2026-12-10 files (sentinel marker checks ZERO overwrite!)
    const preA = makeRawHistoricalTrain({
      trainNumber: '12367',
      startDate: '2026-12-10',
      pnbeObsArr: '2026-12-10T17:27:48+05:30',
      pnbeSchedArr: '2026-12-10T16:48:00+05:30',
    });
    const preB = makeRawHistoricalTrain({
      trainNumber: '20801',
      startDate: '2026-12-10',
      pnbeObsDep: '2026-12-10T18:08:43+05:30',
      pnbeSchedDep: '2026-12-10T17:30:00+05:30',
    });
    (preA as Record<string, unknown>).sentinelExisting = 'DO_NOT_OVERWRITE';
    writeFileSync(path.join(privateDir, '12367_2026-12-10.json'), JSON.stringify(preA), 'utf8');
    writeFileSync(path.join(privateDir, '20801_2026-12-10.json'), JSON.stringify(preB), 'utf8');

    // Run 1: 2026-12-10 reused, 2026-12-17 hits predicted-only B (incomplete), 2026-12-16 saves A then hits 429 on B!
    const fetchedUrls: string[] = [];
    const run1 = await runFixtureCollection(
      {
        dates: ['2026-12-10', '2026-12-17', '2026-12-16'],
        confirm: true,
        maxRequests: 10,
        minIntervalMs: 0,
      },
      {
        budgetRepo,
        privateDir,
        enableLiveRailRadar: true,
        apiKey: 'fake_collector_key_1234',
        now: () => new Date(NOW_ISO),
        fetchImpl: async (url) => {
          fetchedUrls.push(String(url));
          if (String(url).includes('12367/live?date=2026-12-17')) {
            // Incomplete: only predicted arrival at PNBE (NO actualArrival) -> rejected!
            return new Response(
              JSON.stringify(
                makeRawHistoricalTrain({
                  trainNumber: '12367',
                  startDate: '2026-12-17',
                  pnbePredArr: '2026-12-17T17:20:00+05:30',
                })
              ),
              { status: 200 }
            );
          }
          if (String(url).includes('12367/live?date=2026-12-16')) {
            return new Response(
              JSON.stringify(
                makeRawHistoricalTrain({
                  trainNumber: '12367',
                  startDate: '2026-12-16',
                  pnbeObsArr: '2026-12-16T17:10:00+05:30',
                })
              ),
              { status: 200 }
            );
          }
          if (String(url).includes('20801/live?date=2026-12-16')) {
            return new Response('rate limit', { status: 429 });
          }
          throw new Error(`Unexpected URL ${url}`);
        },
      }
    );

    // Confirm 2026-12-10 sentinel was NEVER overwritten and 2026-12-17 B was short-circuited!
    expect(
      JSON.parse(readFileSync(path.join(privateDir, '12367_2026-12-10.json'), 'utf8'))
        .sentinelExisting
    ).toBe('DO_NOT_OVERWRITE');
    expect(fetchedUrls.some((u) => u.includes('20801/live?date=2026-12-17'))).toBe(false);
    expect(run1.stoppedReason).toBe('UPSTREAM_RATE_LIMITED');
    expect(run1.totalCompletePairsCount).toBe(1);
    expect(existsSync(path.join(privateDir, '12367_2026-12-16.json'))).toBe(true);

    // Run 2 (recovery): skips 2026-12-10 & previously failed 2026-12-17 (0 HTTP calls),
    // reuses saved 12367_2026-12-16.json (0 HTTP calls), and fetches ONLY 20801_2026-12-16.json (1 HTTP call)!
    const run2Urls: string[] = [];
    const run2 = await runFixtureCollection(
      {
        dates: ['2026-12-10', '2026-12-17', '2026-12-16'],
        targetPairs: 5,
        confirm: true,
        maxRequests: 10,
        minIntervalMs: 0,
      },
      {
        budgetRepo,
        privateDir,
        enableLiveRailRadar: true,
        apiKey: 'fake_collector_key_1234',
        now: () => new Date(NOW_ISO),
        fetchImpl: async (url) => {
          run2Urls.push(String(url));
          return new Response(
            JSON.stringify(
              makeRawHistoricalTrain({
                trainNumber: '20801',
                startDate: '2026-12-16',
                pnbeObsDep: '2026-12-16T17:55:00+05:30',
              })
            ),
            { status: 200 }
          );
        },
      }
    );

    expect(run2Urls).toHaveLength(1);
    expect(run2Urls[0]).toContain('20801/live?date=2026-12-16');
    expect(run2.totalCompletePairsCount).toBe(2);
    expect(run2.shortfallReason).toBeDefined(); // Honest report of < targetPairs (2/5)

    // Verify 401 aborts immediately without retry
    const authDir = makeTempDir();
    let authCalls = 0;
    const authRun = await runFixtureCollection(
      { dates: ['2026-12-15', '2026-12-14'], confirm: true, maxRequests: 4, minIntervalMs: 0 },
      {
        budgetRepo,
        privateDir: authDir,
        enableLiveRailRadar: true,
        apiKey: 'fake_collector_key_1234',
        now: () => new Date(NOW_ISO),
        fetchImpl: async () => {
          authCalls += 1;
          return new Response('unauthorized', { status: 401 });
        },
      }
    );
    expect(authCalls).toBe(1);
    expect(authRun.stoppedReason).toBe('UPSTREAM_AUTH_FAILED');
  });

  it('handles distinct train start dates via day offsets, midnight delay alignment, operating-day filtering, and rejects public hero export destinations', async () => {
    const privateDir = makeTempDir();
    const budgetRepo = await createSyncedBudget(19, 500, 150);

    // Interchange date 2026-12-15 with Train B originating on day before (dayOffset=1 -> startDateB = 2026-12-14)
    // and Train A delayed past midnight into 2026-12-16 (scheduled on 2026-12-15 23:45 IST -> midnight spillover)
    const queried: string[] = [];
    const res = await runFixtureCollection(
      {
        dates: ['2026-12-15', '2026-12-14'], // 2026-12-14 skipped cleanly if trainAOperatingDays excludes Monday (day 1)
        trainADayOffset: 0,
        trainBDayOffset: 1,
        trainAOperatingDays: [2], // Tuesday 2026-12-15 only!
        confirm: true,
        maxRequests: 4,
        minIntervalMs: 0,
      },
      {
        budgetRepo,
        privateDir,
        enableLiveRailRadar: true,
        apiKey: 'fake_collector_key_1234',
        now: () => new Date(NOW_ISO),
        fetchImpl: async (url) => {
          const sUrl = String(url);
          queried.push(sUrl);
          if (sUrl.includes('12367/live?date=2026-12-15')) {
            return new Response(
              JSON.stringify(
                makeRawHistoricalTrain({
                  trainNumber: '12367',
                  startDate: '2026-12-15',
                  pnbeSchedArr: '2026-12-15T23:45:00+05:30',
                  pnbeObsArr: '2026-12-16T00:10:00+05:30', // delayed past midnight!
                })
              ),
              { status: 200 }
            );
          }
          if (sUrl.includes('20801/live?date=2026-12-14')) {
            return new Response(
              JSON.stringify(
                makeRawHistoricalTrain({
                  trainNumber: '20801',
                  startDate: addDaysYmdUtc('2026-12-15', -1), // 2026-12-14!
                  arrivalDay: 2,
                  departureDay: 2,
                  pnbeSchedDep: '2026-12-15T23:55:00+05:30',
                  pnbeObsDep: '2026-12-16T00:50:00+05:30', // +40 min gap across midnight!
                })
              ),
              { status: 200 }
            );
          }
          throw new Error(`Unexpected query ${sUrl}`);
        },
      }
    );

    expect(queried).toHaveLength(2);
    expect(queried[0]).toContain('12367/live?date=2026-12-15');
    expect(queried[1]).toContain('20801/live?date=2026-12-14'); // Different startDate verified!
    expect(res.completePairDates).toEqual([
      {
        interchangeDate: '2026-12-15',
        trainAStartDate: '2026-12-15',
        trainBStartDate: '2026-12-14',
        observedGapSeconds: 2400, // 40 min
        replayReady: true,
      },
    ]);

    // Real hero exporter: refuses any public export path (`frontend/`, `fixtures/public/`, `shared/`, `docs/`)
    const rootDir = makeTempDir();
    expect(() =>
      exportRealHeroBundle({
        rootDir,
        privateDir,
        outputPath: path.join(rootDir, 'fixtures/public/hero.json'),
      })
    ).toThrow(/public directory/i);

    // Valid private output works cleanly when synthetic 10-Dec pair exists with exact 2455s gap
    const heroDir = makeTempDir();
    writeFileSync(
      path.join(heroDir, '12367_2026-12-10.json'),
      JSON.stringify(
        makeRawHistoricalTrain({
          trainNumber: '12367',
          startDate: '2026-12-10',
          pnbeSchedArr: '2026-12-10T16:48:00+05:30',
          pnbeObsArr: '2026-12-10T17:27:48+05:30',
        })
      ),
      'utf8'
    );
    writeFileSync(
      path.join(heroDir, '20801_2026-12-10.json'),
      JSON.stringify(
        makeRawHistoricalTrain({
          trainNumber: '20801',
          startDate: '2026-12-10',
          pnbeSchedDep: '2026-12-10T17:30:00+05:30',
          pnbeObsDep: '2026-12-10T18:08:43+05:30',
        })
      ),
      'utf8'
    );
    const outFile = path.join(heroDir, 'hero-10dec-recorded.private.json');
    const exported = exportRealHeroBundle({
      rootDir,
      privateDir: heroDir,
      outputPath: outFile,
      now: () => new Date(NOW_ISO),
      writeFile: true,
    });
    expect(existsSync(outFile)).toBe(true);
    expect(exported.summary.observedGapSeconds).toBe(2455);
    expect(exported.bundle.dataLabel).toBe('RECORDED');
    expect(exported.summary.outcomes).toEqual([
      { requiredTransferMinutes: 15, fogModeLevel: 'WATCH', naiveLevel: 'CRITICAL' },
      { requiredTransferMinutes: 25, fogModeLevel: 'WATCH', naiveLevel: 'CRITICAL' },
      { requiredTransferMinutes: 35, fogModeLevel: 'AT_RISK', naiveLevel: 'CRITICAL' },
      { requiredTransferMinutes: 45, fogModeLevel: 'CRITICAL', naiveLevel: 'CRITICAL' },
    ]);
  });

  it('Fix A (A1/A2/A5): permits collection outside OPEN B4, preserves dry-run during OPEN B4, and rejects live collection during OPEN B4 with 0 HTTP/budget/campaign impact', async () => {
    const repos = createInMemoryRepos();
    await repos.budget.syncFromProvider({
      cycleKey: CYCLE_KEY,
      used: 19,
      limit: 500,
      reserveFloor: 150,
      syncedAtIso: NOW_ISO,
    });

    const mockOkFetch: typeof fetch = async (url) => {
      const sUrl = String(url);
      const isA = sUrl.includes('12367');
      const train = isA ? '12367' : '20801';
      return new Response(
        JSON.stringify(
          makeRawHistoricalTrain({
            trainNumber: train,
            startDate: '2026-12-17',
            ...(isA
              ? { pnbeObsArr: '2026-12-17T17:15:00+05:30' }
              : { pnbeObsDep: '2026-12-17T18:05:00+05:30' }),
          })
        ),
        { status: 200 }
      );
    };

    // A1: Works normally outside active B4 campaign
    const cleanDir = makeTempDir();
    const okRun = await runFixtureCollection(
      { dates: ['2026-12-17'], confirm: true, maxRequests: 2, minIntervalMs: 0 },
      {
        budgetRepo: repos.budget,
        proofCampaignRepo: repos.proofCampaign,
        proofMetadataPath: null,
        privateDir: cleanDir,
        enableLiveRailRadar: true,
        apiKey: 'fake_collector_key_1234',
        now: () => new Date(NOW_ISO),
        fetchImpl: mockOkFetch,
      }
    );
    expect(okRun.upstreamHttpAttemptsThisRun).toBe(2);
    expect(okRun.totalCompletePairsCount).toBe(1);
    expect((await repos.budget.get(CYCLE_KEY)).used).toBe(21);

    // Open B4 campaign
    await beginProofCampaign(
      { cap: 5, confirm: true, runId: 'b4_active_blocks_b3' },
      {
        budgetRepo: repos.budget,
        proofCampaignRepo: repos.proofCampaign!,
        metadataPath: null,
        now: () => new Date(NOW_ISO),
      }
    );

    // A5: Dry-run during OPEN B4 performs 0 HTTP, 0 budget writes, 0 fixture writes
    const dryDir = makeTempDir();
    let dryFetchCalls = 0;
    const dryRes = await runFixtureCollection(
      { dates: ['2026-12-16'], confirm: false, maxRequests: 2 },
      {
        budgetRepo: repos.budget,
        proofCampaignRepo: repos.proofCampaign,
        proofMetadataPath: null,
        privateDir: dryDir,
        now: () => new Date(NOW_ISO),
        fetchImpl: async () => {
          dryFetchCalls += 1;
          return new Response('{}', { status: 200 });
        },
      }
    );
    expect(dryRes.dryRun).toBe(true);
    expect(dryRes.stoppedReason).toBe('DRY_RUN');
    expect(dryFetchCalls).toBe(0);
    expect(existsSync(path.join(dryDir, 'fixtures-manifest.json'))).toBe(false);
    expect((await repos.budget.get(CYCLE_KEY)).used).toBe(21);

    // A2: Confirmed live historical collection during OPEN B4 is rejected (both with and without proofCampaignRepo passed)
    const blockedDir = makeTempDir();
    let blockedFetchCalls = 0;
    const blockedFetch: typeof fetch = async () => {
      blockedFetchCalls += 1;
      return new Response('{}', { status: 200 });
    };

    await expect(
      runFixtureCollection(
        { dates: ['2026-12-16'], confirm: true, maxRequests: 2, minIntervalMs: 0 },
        {
          budgetRepo: repos.budget,
          proofCampaignRepo: repos.proofCampaign,
          proofMetadataPath: null,
          privateDir: blockedDir,
          enableLiveRailRadar: true,
          apiKey: 'fake_collector_key_1234',
          now: () => new Date(NOW_ISO),
          fetchImpl: blockedFetch,
        }
      )
    ).rejects.toBeInstanceOf(CollectorPreconditionError);

    await expect(
      runFixtureCollection(
        { dates: ['2026-12-16'], confirm: true, maxRequests: 2, minIntervalMs: 0 },
        {
          budgetRepo: repos.budget,
          proofMetadataPath: null,
          privateDir: blockedDir,
          enableLiveRailRadar: true,
          apiKey: 'fake_collector_key_1234',
          now: () => new Date(NOW_ISO),
          fetchImpl: blockedFetch,
        }
      )
    ).rejects.toBeInstanceOf(CollectorPreconditionError);

    expect(blockedFetchCalls).toBe(0);
    expect(existsSync(path.join(blockedDir, 'fixtures-manifest.json'))).toBe(false);
    expect(existsSync(path.join(blockedDir, '12367_2026-12-16.json'))).toBe(false);
    expect((await repos.budget.get(CYCLE_KEY)).used).toBe(21);
    expect((await repos.proofCampaign!.get('B4'))?.usedAttempts).toBe(0);

    // A1 again: Closing B4 allows historical collection to proceed cleanly
    await endProofCampaign(
      { confirm: true, runId: 'b4_active_blocks_b3', endReason: 'DONE' },
      { proofCampaignRepo: repos.proofCampaign!, metadataPath: null, now: () => new Date(NOW_ISO) }
    );
    const afterClose = await runFixtureCollection(
      { dates: ['2026-12-16'], confirm: true, maxRequests: 2, minIntervalMs: 0 },
      {
        budgetRepo: repos.budget,
        proofCampaignRepo: repos.proofCampaign,
        proofMetadataPath: null,
        privateDir: makeTempDir(),
        enableLiveRailRadar: true,
        apiKey: 'fake_collector_key_1234',
        now: () => new Date(NOW_ISO),
        fetchImpl: async (url) => {
          const isA = String(url).includes('12367');
          return new Response(
            JSON.stringify(
              makeRawHistoricalTrain({
                trainNumber: isA ? '12367' : '20801',
                startDate: '2026-12-16',
                ...(isA
                  ? { pnbeObsArr: '2026-12-16T17:15:00+05:30' }
                  : { pnbeObsDep: '2026-12-16T18:05:00+05:30' }),
              })
            ),
            { status: 200 }
          );
        },
      }
    );
    expect(afterClose.upstreamHttpAttemptsThisRun).toBe(2);
    expect((await repos.budget.get(CYCLE_KEY)).used).toBe(23);
  });

  it('Fix A (A3): rejects atomically when B4 campaign opens between preflight and reservation with 0 HTTP/budget/fixture writes', async () => {
    const repos = createInMemoryRepos();
    await repos.budget.syncFromProvider({
      cycleKey: CYCLE_KEY,
      used: 19,
      limit: 500,
      reserveFloor: 150,
      syncedAtIso: NOW_ISO,
    });

    const privateDir = makeTempDir();
    let openedDuringRace = false;
    const racingBudgetRepo: BudgetRepo = {
      get: (cycleKey, limit, reserveFloor) => repos.budget.get(cycleKey, limit, reserveFloor),
      isProofCampaignOpen: (key) => repos.budget.isProofCampaignOpen!(key),
      syncFromProvider: (p) => repos.budget.syncFromProvider(p),
      tryConsume: async (cycleKey, limit, reserveFloor, options) => {
        if (!openedDuringRace) {
          openedDuringRace = true;
          await beginProofCampaign(
            { cap: 5, confirm: true, runId: 'b4_opened_before_reserve' },
            {
              budgetRepo: repos.budget,
              proofCampaignRepo: repos.proofCampaign!,
              metadataPath: null,
              now: () => new Date(NOW_ISO),
            }
          );
        }
        return repos.budget.tryConsume(cycleKey, limit, reserveFloor, options);
      },
    };

    let fetchCalls = 0;
    const res = await runFixtureCollection(
      { dates: ['2026-12-16'], confirm: true, maxRequests: 2, minIntervalMs: 0 },
      {
        budgetRepo: racingBudgetRepo,
        proofMetadataPath: null,
        privateDir,
        enableLiveRailRadar: true,
        apiKey: 'fake_collector_key_1234',
        now: () => new Date(NOW_ISO),
        fetchImpl: async () => {
          fetchCalls += 1;
          return new Response('{}', { status: 200 });
        },
      }
    );

    expect(openedDuringRace).toBe(true);
    expect(res.stoppedReason).toBe('PROOF_CAMPAIGN_ACTIVE');
    expect(res.upstreamHttpAttemptsThisRun).toBe(0);
    expect(res.totalCompletePairsCount).toBe(0);
    expect(fetchCalls).toBe(0);
    expect(existsSync(path.join(privateDir, '12367_2026-12-16.json'))).toBe(false);
    expect((await repos.budget.get(CYCLE_KEY)).used).toBe(19);
    const campaign = await repos.proofCampaign!.get('B4');
    expect(campaign?.status).toBe('OPEN');
    expect(campaign?.usedAttempts).toBe(0);
    expect(campaign?.baselineMonthlyUsed).toBe(19);
  });

  it('Fix A (A4/A7): blocks subsequent historical attempts when B4 opens mid-collection and resumes cleanly after B4 closes', async () => {
    const repos = createInMemoryRepos();
    await repos.budget.syncFromProvider({
      cycleKey: CYCLE_KEY,
      used: 19,
      limit: 500,
      reserveFloor: 150,
      syncedAtIso: NOW_ISO,
    });

    const privateDir = makeTempDir();
    const fetchedUrls: string[] = [];
    const partialRes = await runFixtureCollection(
      { dates: ['2026-12-16'], confirm: true, maxRequests: 4, minIntervalMs: 0 },
      {
        budgetRepo: repos.budget,
        proofCampaignRepo: repos.proofCampaign,
        proofMetadataPath: null,
        privateDir,
        enableLiveRailRadar: true,
        apiKey: 'fake_collector_key_1234',
        now: () => new Date(NOW_ISO),
        fetchImpl: async (url) => {
          fetchedUrls.push(String(url));
          if (String(url).includes('12367')) {
            // Campaign opens AFTER Train A's pre-HTTP reservation + response, BEFORE Train B's reservation
            await beginProofCampaign(
              { cap: 5, confirm: true, runId: 'b4_opened_mid_pair' },
              {
                budgetRepo: repos.budget,
                proofCampaignRepo: repos.proofCampaign!,
                metadataPath: null,
                now: () => new Date(NOW_ISO),
              }
            );
            return new Response(
              JSON.stringify(
                makeRawHistoricalTrain({
                  trainNumber: '12367',
                  startDate: '2026-12-16',
                  pnbeObsArr: '2026-12-16T17:15:00+05:30',
                })
              ),
              { status: 200 }
            );
          }
          throw new Error(`Train B HTTP must not execute after B4 opened: ${url}`);
        },
      }
    );

    expect(fetchedUrls).toHaveLength(1);
    expect(fetchedUrls[0]).toContain('12367/live?date=2026-12-16');
    expect(partialRes.stoppedReason).toBe('PROOF_CAMPAIGN_ACTIVE');
    expect(partialRes.upstreamHttpAttemptsThisRun).toBe(1);
    expect(partialRes.totalCompletePairsCount).toBe(0);
    expect(existsSync(path.join(privateDir, '12367_2026-12-16.json'))).toBe(true);
    expect(existsSync(path.join(privateDir, '20801_2026-12-16.json'))).toBe(false);

    const manifest = JSON.parse(
      readFileSync(path.join(privateDir, 'fixtures-manifest.json'), 'utf8')
    );
    expect(manifest.pairs['12367_20801_PNBE_2026-12-16'].status).toBe('PARTIAL_A_ONLY');
    expect((await repos.budget.get(CYCLE_KEY)).used).toBe(20);
    const openCampaign = await repos.proofCampaign!.get('B4');
    expect(openCampaign?.baselineMonthlyUsed).toBe(20);
    expect(openCampaign?.usedAttempts).toBe(0);

    // Close B4 and resume -> reuses Train A (0 HTTP) and fetches Train B only (1 HTTP)
    await endProofCampaign(
      { confirm: true, runId: 'b4_opened_mid_pair', endReason: 'FINISHED' },
      { proofCampaignRepo: repos.proofCampaign!, metadataPath: null, now: () => new Date(NOW_ISO) }
    );

    const resumedUrls: string[] = [];
    const resumed = await runFixtureCollection(
      { dates: ['2026-12-16'], confirm: true, maxRequests: 4, minIntervalMs: 0 },
      {
        budgetRepo: repos.budget,
        proofCampaignRepo: repos.proofCampaign,
        proofMetadataPath: null,
        privateDir,
        enableLiveRailRadar: true,
        apiKey: 'fake_collector_key_1234',
        now: () => new Date(NOW_ISO),
        fetchImpl: async (url) => {
          resumedUrls.push(String(url));
          return new Response(
            JSON.stringify(
              makeRawHistoricalTrain({
                trainNumber: '20801',
                startDate: '2026-12-16',
                pnbeObsDep: '2026-12-16T18:05:00+05:30',
              })
            ),
            { status: 200 }
          );
        },
      }
    );

    expect(resumedUrls).toHaveLength(1);
    expect(resumedUrls[0]).toContain('20801/live?date=2026-12-16');
    expect(resumed.upstreamHttpAttemptsThisRun).toBe(1);
    expect(resumed.campaignHttpAttemptsUsed).toBe(2);
    expect(resumed.totalCompletePairsCount).toBe(1);
    expect((await repos.budget.get(CYCLE_KEY)).used).toBe(21);
  });

  it('Fix A (A6): storage failure fails closed without falling back to unguarded monthly budget consumption', async () => {
    const repos = createInMemoryRepos();
    await repos.budget.syncFromProvider({
      cycleKey: CYCLE_KEY,
      used: 19,
      limit: 500,
      reserveFloor: 150,
      syncedAtIso: NOW_ISO,
    });

    const failingCampaignRepo: ProofCampaignRepo = {
      get: vi.fn(async () => {
        throw new Error('DDB_CAMPAIGN_READ_FAILED');
      }),
      begin: (...a) => repos.proofCampaign!.begin(...a),
      end: (...a) => repos.proofCampaign!.end(...a),
      tryConsumeWithBudget: (...a) => repos.proofCampaign!.tryConsumeWithBudget(...a),
    };

    let fetchCalls = 0;
    await expect(
      runFixtureCollection(
        { dates: ['2026-12-16'], confirm: true, maxRequests: 2, minIntervalMs: 0 },
        {
          budgetRepo: repos.budget,
          proofCampaignRepo: failingCampaignRepo,
          proofMetadataPath: null,
          privateDir: makeTempDir(),
          enableLiveRailRadar: true,
          apiKey: 'fake_collector_key_1234',
          now: () => new Date(NOW_ISO),
          fetchImpl: async () => {
            fetchCalls += 1;
            return new Response('{}', { status: 200 });
          },
        }
      )
    ).rejects.toThrow(/DDB_CAMPAIGN_READ_FAILED/);
    expect(fetchCalls).toBe(0);
    expect((await repos.budget.get(CYCLE_KEY)).used).toBe(19);

    const failingReserveBudget: BudgetRepo = {
      get: (c, l, r) => repos.budget.get(c, l, r),
      isProofCampaignOpen: async () => false,
      syncFromProvider: (p) => repos.budget.syncFromProvider(p),
      tryConsume: vi.fn(async () => {
        throw new Error('DDB_TX_UNAVAILABLE');
      }),
    };

    await expect(
      runFixtureCollection(
        { dates: ['2026-12-16'], confirm: true, maxRequests: 2, minIntervalMs: 0 },
        {
          budgetRepo: failingReserveBudget,
          proofCampaignRepo: repos.proofCampaign,
          proofMetadataPath: null,
          privateDir: makeTempDir(),
          enableLiveRailRadar: true,
          apiKey: 'fake_collector_key_1234',
          now: () => new Date(NOW_ISO),
          fetchImpl: async () => {
            fetchCalls += 1;
            return new Response('{}', { status: 200 });
          },
        }
      )
    ).rejects.toThrow(/DDB_TX_UNAVAILABLE/);
    expect(fetchCalls).toBe(0);
    expect((await repos.budget.get(CYCLE_KEY)).used).toBe(19);
  });
});
