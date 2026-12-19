import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { TrainSnapshot } from '../../shared/types';
import { createInMemoryRepos } from '../repositories/inMemoryRepo';
import { normaliseRailRadarResponse } from './normaliser';
import {
  BudgetProtectedError,
  LiveRailRadarProvider,
  RecordedProvider,
  ScenarioProvider,
  SimulatedProvider,
  SnapshotCoordinator,
  UpstreamAuthError,
  UpstreamRequestError,
} from './snapshotProviders';

function makeValidRailRadarJson(trainNumber: string, updatedAt: string) {
  return {
    success: true,
    data: {
      trainNumber,
      startDate: '2026-12-17',
      lastUpdatedAt: updatedAt,
      route: [
        {
          stationCode: 'PNBE',
          isHalt: true,
          scheduledArrival: '2026-12-17T16:48:00+05:30',
          predictedArrival: '2026-12-17T17:15:00+05:30',
          provenance: 'predicted',
        },
      ],
    },
  };
}

describe('SnapshotProviders & SnapshotCoordinator', () => {
  const nowIso = '2026-12-17T16:00:00+05:30';

  it('deduplicates concurrent in-process requests via single-flight and serves subsequent hits from cache', async () => {
    const repos = createInMemoryRepos();
    let providerCalls = 0;

    const sim = new SimulatedProvider();
    const baseSnap: TrainSnapshot = {
      trainNumber: '12367',
      startDate: '2026-12-17',
      calls: [],
      sourceUpdatedAt: nowIso,
      fetchedAt: nowIso,
      label: 'SIMULATED',
      source: 'simulated',
    };
    const countingProvider = {
      label: 'SIMULATED' as const,
      name: 'counting-sim',
      async getSnapshot(train: string, date: string, ts: string) {
        providerCalls += 1;
        await new Promise((r) => setTimeout(r, 20));
        return sim.getSnapshot(train, date, ts);
      },
    };
    sim.register('12367', '2026-12-17', baseSnap);

    const coord = new SnapshotCoordinator(repos.snapshots, countingProvider, 300);

    // 5 concurrent callers share a single provider call
    const concurrent = await Promise.all(
      Array.from({ length: 5 }, () =>
        coord.getOrFetch({ trainNumber: '12367', startDate: '2026-12-17', nowIso })
      )
    );
    expect(providerCalls).toBe(1);
    expect(concurrent.every((r) => r.snapshot?.trainNumber === '12367')).toBe(true);

    // Subsequent call hits cache with 0 provider calls
    const cached = await coord.getOrFetch({
      trainNumber: '12367',
      startDate: '2026-12-17',
      nowIso: '2026-12-17T16:02:00+05:30',
    });
    expect(cached.origin).toBe('cache');
    expect(providerCalls).toBe(1);

    // Expired cache (> 300s) triggers fresh provider fetch
    const afterExpiry = await coord.getOrFetch({
      trainNumber: '12367',
      startDate: '2026-12-17',
      nowIso: '2026-12-17T16:06:00+05:30',
    });
    expect(afterExpiry.origin).toBe('provider');
    expect(providerCalls).toBe(2);
  });

  it('ScenarioProvider advances through scripted frames with explicit simulated clock', async () => {
    const scenario = new ScenarioProvider([
      {
        simulatedNowIso: '2026-12-17T16:50:00+05:30',
        snapshots: {
          '99201#2026-12-17': {
            trainNumber: '99201',
            startDate: '2026-12-17',
            calls: [],
            sourceUpdatedAt: '2026-12-17T16:50:00+05:30',
            fetchedAt: '2026-12-17T16:50:00+05:30',
            label: 'SIMULATED',
            source: 'simulated',
          },
        },
      },
      {
        simulatedNowIso: '2026-12-17T17:00:00+05:30',
        snapshots: {
          '99201#2026-12-17': {
            trainNumber: '99201',
            startDate: '2026-12-17',
            calls: [],
            sourceUpdatedAt: '2026-12-17T17:00:00+05:30',
            fetchedAt: '2026-12-17T17:00:00+05:30',
            label: 'SIMULATED',
            source: 'simulated',
          },
        },
      },
    ]);

    expect(scenario.currentSimulatedNowIso()).toBe('2026-12-17T16:50:00+05:30');
    expect(scenario.advance()).toBe(true);
    expect(scenario.currentSimulatedNowIso()).toBe('2026-12-17T17:00:00+05:30');
    expect(scenario.advance()).toBe(false);
  });

  it('LiveRailRadarProvider trims inputs, reserves budget, and never exposes API keys on 401/403', async () => {
    const repos = createInMemoryRepos();
    await repos.budget.syncFromProvider({
      cycleKey: '2026-12-14',
      used: 0,
      limit: 500,
      reserveFloor: 150,
      syncedAtIso: nowIso,
    });
    const secretKey = 'super_secret_railradar_token_do_not_leak';
    const fetchMock = vi.fn(async () => new Response('Unauthorized', { status: 401 }));

    const provider = new LiveRailRadarProvider({
      apiKey: secretKey,
      enableLiveRailRadar: true,
      budgetRepo: repos.budget,
      budgetLimit: 500,
      reserveFloor: 150,
      fetchImpl: fetchMock as unknown as typeof fetch,
      sleepImpl: async () => {},
    });

    let thrown: unknown;
    try {
      await provider.getSnapshot(' 12367\t', ' 2026-12-17 ', nowIso);
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(UpstreamAuthError);
    expect(String(thrown)).not.toContain(secretKey);
    // 401 does not retry: exactly 1 HTTP attempt and 1 budget reservation
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((await repos.budget.get('2026-12-14')).used).toBe(1);
  });

  it('LiveRailRadarProvider reserves budget per retry on 429/5xx and stops at reserve floor', async () => {
    const repos = createInMemoryRepos();
    await repos.budget.syncFromProvider({
      cycleKey: '2026-12-14',
      used: 0,
      limit: 200,
      reserveFloor: 150,
      syncedAtIso: nowIso,
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('Rate limited', { status: 429 }))
      .mockResolvedValueOnce(new Response('Server error', { status: 503 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify(makeValidRailRadarJson('12367', nowIso)), { status: 200 })
      );

    const provider = new LiveRailRadarProvider({
      apiKey: 'mock-key',
      enableLiveRailRadar: true,
      budgetRepo: repos.budget,
      budgetLimit: 200,
      reserveFloor: 150,
      maxRetries: 2,
      fetchImpl: fetchMock as unknown as typeof fetch,
      sleepImpl: async () => {},
    });

    const snap = await provider.getSnapshot('12367', '2026-12-17', nowIso);
    expect(snap?.trainNumber).toBe('12367');
    expect(fetchMock).toHaveBeenCalledTimes(3);
    // All 3 HTTP attempts (initial + 2 retries) consumed budget atomically
    expect((await repos.budget.get('2026-12-14', 200, 150)).used).toBe(3);

    // Now test reserve floor block (limit 150, reserve 150 -> 0 usable)
    const blockedBudgetRepo = createInMemoryRepos().budget;
    await blockedBudgetRepo.syncFromProvider({
      cycleKey: '2026-12-14',
      used: 0,
      limit: 150,
      reserveFloor: 150,
      syncedAtIso: nowIso,
    });
    const blockedProvider = new LiveRailRadarProvider({
      apiKey: 'mock-key',
      enableLiveRailRadar: true,
      budgetRepo: blockedBudgetRepo,
      budgetLimit: 150,
      reserveFloor: 150,
      fetchImpl: fetchMock as unknown as typeof fetch,
      sleepImpl: async () => {},
    });
    await expect(blockedProvider.getSnapshot('12367', '2026-12-17', nowIso)).rejects.toBeInstanceOf(
      BudgetProtectedError
    );
    // fetchMock was NOT called a 4th time
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('LiveRailRadarProvider handles timeouts and invalid JSON cleanly', async () => {
    const repos = createInMemoryRepos();
    await repos.budget.syncFromProvider({
      cycleKey: '2026-12-14',
      used: 0,
      limit: 500,
      reserveFloor: 150,
      syncedAtIso: nowIso,
    });
    const timeoutFetch = vi.fn(async () => {
      const err = new Error('Aborted');
      err.name = 'AbortError';
      throw err;
    });
    const timeoutProvider = new LiveRailRadarProvider({
      apiKey: 'mock-key',
      enableLiveRailRadar: true,
      budgetRepo: repos.budget,
      maxRetries: 1,
      fetchImpl: timeoutFetch as unknown as typeof fetch,
      sleepImpl: async () => {},
    });
    await expect(timeoutProvider.getSnapshot('12367', '2026-12-17', nowIso)).rejects.toBeInstanceOf(
      UpstreamRequestError
    );

    const badJsonFetch = vi.fn(async () => new Response('{not-json', { status: 200 }));
    const badJsonBudgetRepo = createInMemoryRepos().budget;
    await badJsonBudgetRepo.syncFromProvider({
      cycleKey: '2026-12-14',
      used: 0,
      limit: 500,
      reserveFloor: 150,
      syncedAtIso: nowIso,
    });
    const badJsonProvider = new LiveRailRadarProvider({
      apiKey: 'mock-key',
      enableLiveRailRadar: true,
      budgetRepo: badJsonBudgetRepo,
      fetchImpl: badJsonFetch as unknown as typeof fetch,
      sleepImpl: async () => {},
    });
    await expect(badJsonProvider.getSnapshot('12367', '2026-12-17', nowIso)).rejects.toThrow(
      /invalid JSON/
    );
  });

  it('SnapshotCoordinator handles rejected writes, TTL expiry monotonicity, and equal timestamps safely (Fix C)', async () => {
    const repos = createInMemoryRepos();
    const t0Epoch = Math.floor(Date.parse('2026-12-17T17:10:00+05:30') / 1000);

    const newerSnap = normaliseRailRadarResponse(
      makeValidRailRadarJson('12367', '2026-12-17T17:10:00+05:30'),
      { label: 'LIVE', source: 'railradar', fetchedAt: '2026-12-17T17:10:05+05:30' }
    );
    const olderSnap = normaliseRailRadarResponse(
      makeValidRailRadarJson('12367', '2026-12-17T17:00:00+05:30'),
      { label: 'LIVE', source: 'railradar', fetchedAt: '2026-12-17T17:11:00+05:30' }
    );

    // Seed unexpired newer snapshot (17:10) with TTL +300s
    expect(await repos.snapshots.put(newerSnap, t0Epoch + 300, t0Epoch)).toBe(true);

    // Provider returns older snapshot (17:00) on bypassCache: coordinator MUST reject write & return cached 17:10
    const olderCoordinator = new SnapshotCoordinator(repos.snapshots, {
      label: 'LIVE',
      name: 'mock-older',
      async getSnapshot() {
        return olderSnap;
      },
    });
    const res1 = await olderCoordinator.getOrFetch({
      trainNumber: '12367',
      startDate: '2026-12-17',
      nowIso: '2026-12-17T17:11:00+05:30',
      bypassCache: true,
    });
    expect(res1.origin).toBe('cache');
    expect(res1.snapshot?.sourceUpdatedAt).toBe('2026-12-17T17:10:00+05:30');

    // Simulate expired logical TTL (t0Epoch + 400) while physical 17:10 record still exists:
    // older 17:00 provider must NOT overwrite it -> returns missing so engine yields UNKNOWN
    const resExpiredOlder = await olderCoordinator.getOrFetch({
      trainNumber: '12367',
      startDate: '2026-12-17',
      nowIso: new Date((t0Epoch + 400) * 1000).toISOString(),
    });
    expect(resExpiredOlder.origin).toBe('missing');
    expect(resExpiredOlder.snapshot).toBeNull();

    // Equal sourceUpdatedAt (17:10) after TTL expiry refreshes TTL while preserving original sourceUpdatedAt
    const equalSnapRefetched = { ...newerSnap, fetchedAt: '2026-12-17T17:17:00+05:30' };
    const equalCoordinator = new SnapshotCoordinator(repos.snapshots, {
      label: 'LIVE',
      name: 'mock-equal',
      async getSnapshot() {
        return equalSnapRefetched;
      },
    });
    const resExpiredEqual = await equalCoordinator.getOrFetch({
      trainNumber: '12367',
      startDate: '2026-12-17',
      nowIso: new Date((t0Epoch + 400) * 1000).toISOString(),
    });
    expect(resExpiredEqual.origin).toBe('provider');
    expect(resExpiredEqual.snapshot?.sourceUpdatedAt).toBe('2026-12-17T17:10:00+05:30');

    // Missing sourceUpdatedAt from provider never overwrites or gets cached
    const missingFreshCoordinator = new SnapshotCoordinator(repos.snapshots, {
      label: 'LIVE',
      name: 'mock-missing-fresh',
      async getSnapshot() {
        return { ...newerSnap, sourceUpdatedAt: undefined };
      },
    });
    const resMissingFresh = await missingFreshCoordinator.getOrFetch({
      trainNumber: '12367',
      startDate: '2026-12-17',
      nowIso: new Date((t0Epoch + 410) * 1000).toISOString(),
      bypassCache: true,
    });
    expect(resMissingFresh.origin).toBe('cache');
    expect(resMissingFresh.snapshot?.sourceUpdatedAt).toBe('2026-12-17T17:10:00+05:30');
  });

  it('LiveRailRadarProvider rejects unsynced budget, hung response body timeout, and train/date mismatches (Fix H)', async () => {
    const unsyncedRepos = createInMemoryRepos();
    const neverCalledFetch = vi.fn();
    const unsyncedProvider = new LiveRailRadarProvider({
      apiKey: 'mock-key',
      enableLiveRailRadar: true,
      budgetRepo: unsyncedRepos.budget,
      fetchImpl: neverCalledFetch as unknown as typeof fetch,
    });
    await expect(unsyncedProvider.getSnapshot('12367', '2026-12-17', nowIso)).rejects.toBeInstanceOf(
      BudgetProtectedError
    );
    expect(neverCalledFetch).not.toHaveBeenCalled();

    // Synced budget tests: body timeout + wrong trainNumber + wrong startDate
    const syncedRepos = createInMemoryRepos();
    await syncedRepos.budget.syncFromProvider({
      cycleKey: '2026-12-14',
      used: 0,
      limit: 500,
      reserveFloor: 150,
      syncedAtIso: nowIso,
    });

    // Delayed body read aborted cleanly while signal stays armed
    const hungBodyFetch = vi.fn((_url: unknown, init?: RequestInit) => {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          new Promise((_, reject) => {
            init?.signal?.addEventListener('abort', () => {
              const e = new Error('Body read aborted');
              e.name = 'AbortError';
              reject(e);
            });
          }),
      } as unknown as Response);
    });
    const hungProvider = new LiveRailRadarProvider({
      apiKey: 'mock-key',
      enableLiveRailRadar: true,
      budgetRepo: syncedRepos.budget,
      timeoutMs: 25,
      maxRetries: 0,
      fetchImpl: hungBodyFetch as unknown as typeof fetch,
    });
    await expect(hungProvider.getSnapshot('12367', '2026-12-17', nowIso)).rejects.toThrow(
      /timed out/
    );

    // Wrong trainNumber returned
    const wrongTrainFetch = vi.fn(async () =>
      new Response(JSON.stringify(makeValidRailRadarJson('99999', nowIso)), { status: 200 })
    );
    const mismatchProvider = new LiveRailRadarProvider({
      apiKey: 'mock-key',
      enableLiveRailRadar: true,
      budgetRepo: syncedRepos.budget,
      maxRetries: 0,
      fetchImpl: wrongTrainFetch as unknown as typeof fetch,
    });
    await expect(mismatchProvider.getSnapshot('12367', '2026-12-17', nowIso)).rejects.toThrow(
      /mismatch/
    );

    // Wrong startDate returned
    const wrongDateJson = makeValidRailRadarJson('12367', nowIso);
    wrongDateJson.data.startDate = '2026-12-16';
    const wrongDateFetch = vi.fn(async () => new Response(JSON.stringify(wrongDateJson), { status: 200 }));
    const wrongDateProvider = new LiveRailRadarProvider({
      apiKey: 'mock-key',
      enableLiveRailRadar: true,
      budgetRepo: syncedRepos.budget,
      maxRetries: 0,
      fetchImpl: wrongDateFetch as unknown as typeof fetch,
    });
    await expect(wrongDateProvider.getSnapshot('12367', '2026-12-17', nowIso)).rejects.toThrow(
      /mismatch/
    );
  });

  it('resolveSnapshotProvider enforces shared worker/Lambda parity and explicit live opt-in gates (Fix G)', async () => {
    const { resolveSnapshotProvider } = await import('./providerFactory');
    const repos = createInMemoryRepos();

    const rec = await resolveSnapshotProvider({
      providerMode: 'recorded',
      profile: 'aws-local',
      budgetRepo: repos.budget,
    });
    expect(rec.label).toBe('RECORDED');

    const sim = await resolveSnapshotProvider({
      providerMode: 'simulated',
      profile: 'demo',
      budgetRepo: repos.budget,
    });
    expect(sim.label).toBe('SIMULATED');

    await expect(
      resolveSnapshotProvider({ providerMode: 'unknown-mode', budgetRepo: repos.budget })
    ).rejects.toThrow(/Unsupported FOGMODE_PROVIDER/);

    await expect(
      resolveSnapshotProvider({ providerMode: 'recorded', profile: 'prod', budgetRepo: repos.budget })
    ).rejects.toThrow(/prohibited when FOGMODE_PROFILE=prod/);

    await expect(
      resolveSnapshotProvider({
        providerMode: 'live',
        enableLiveRailRadar: false,
        apiKey: 'valid-key-123',
        budgetRepo: repos.budget,
      })
    ).rejects.toThrow(/FOGMODE_ENABLE_LIVE_RAILRADAR=true/);

    await expect(
      resolveSnapshotProvider({
        providerMode: 'live',
        enableLiveRailRadar: true,
        apiKey: 'your_railradar_api_key',
        budgetRepo: repos.budget,
      })
    ).rejects.toThrow(/RAILRADAR_API_KEY/);

    await expect(
      resolveSnapshotProvider({
        providerMode: 'live',
        enableLiveRailRadar: true,
        apiKey: 'mock-valid-key-xyz',
        budgetRepo: repos.budget,
        nowIso,
      })
    ).rejects.toThrow(/synchronized API budget/);

    await repos.budget.syncFromProvider({
      cycleKey: '2026-12-14',
      used: 17,
      limit: 500,
      reserveFloor: 150,
      syncedAtIso: nowIso,
    });
    const live = await resolveSnapshotProvider({
      providerMode: 'live',
      enableLiveRailRadar: true,
      apiKey: 'mock-valid-key-xyz',
      budgetRepo: repos.budget,
      nowIso,
    });
    expect(live.label).toBe('LIVE');
  });

  it('Fix C: LiveRailRadarProvider fails closed with 0 HTTP calls and 0 reservations when live opt-in is unset or false (even without an active campaign)', async () => {
    const repos = createInMemoryRepos();
    await repos.budget.syncFromProvider({
      cycleKey: '2026-12-14',
      used: 12,
      limit: 500,
      reserveFloor: 150,
      syncedAtIso: nowIso,
    });
    const fetchMock = vi.fn();

    const prevOptIn = process.env.FOGMODE_ENABLE_LIVE_RAILRADAR;
    try {
      delete process.env.FOGMODE_ENABLE_LIVE_RAILRADAR;
      const unsetProvider = new LiveRailRadarProvider({
        apiKey: 'mock-key',
        budgetRepo: repos.budget,
        fetchImpl: fetchMock as unknown as typeof fetch,
      });
      await expect(unsetProvider.getSnapshot('12367', '2026-12-17', nowIso)).rejects.toThrow(
        /FOGMODE_ENABLE_LIVE_RAILRADAR/
      );
      expect(fetchMock).not.toHaveBeenCalled();
      expect((await repos.budget.get('2026-12-14')).used).toBe(12);

      const falseProvider = new LiveRailRadarProvider({
        apiKey: 'mock-key',
        enableLiveRailRadar: false,
        budgetRepo: repos.budget,
        fetchImpl: fetchMock as unknown as typeof fetch,
      });
      await expect(falseProvider.getSnapshot('12367', '2026-12-17', nowIso)).rejects.toBeInstanceOf(
        BudgetProtectedError
      );
      expect(fetchMock).not.toHaveBeenCalled();
      expect((await repos.budget.get('2026-12-14')).used).toBe(12);
    } finally {
      if (prevOptIn === undefined) delete process.env.FOGMODE_ENABLE_LIVE_RAILRADAR;
      else process.env.FOGMODE_ENABLE_LIVE_RAILRADAR = prevOptIn;
    }
  });

  it('Fix E: uses redirect: manual, rejects 3xx immediately with non-retryable error, consumes 1 slot, and leaks no secret/Location/body', async () => {
    const repos = createInMemoryRepos();
    await repos.budget.syncFromProvider({
      cycleKey: '2026-12-14',
      used: 5,
      limit: 500,
      reserveFloor: 150,
      syncedAtIso: nowIso,
    });
    const secretKey = 'super_secret_redirect_key_do_not_leak';
    const capturedInits: (RequestInit | undefined)[] = [];
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      capturedInits.push(init);
      return new Response('SECRET_REDIRECT_BODY_PAYLOAD', {
        status: 302,
        headers: { Location: 'https://evil-redirect.example/leak?token=abc' },
      });
    });

    const provider = new LiveRailRadarProvider({
      apiKey: secretKey,
      enableLiveRailRadar: true,
      budgetRepo: repos.budget,
      maxRetries: 3, // even with retries configured, 3xx MUST NOT retry
      minRequestIntervalMs: 0,
      fetchImpl: fetchMock as unknown as typeof fetch,
      sleepImpl: async () => {},
    });

    let thrown: unknown;
    try {
      await provider.getSnapshot('12367', '2026-12-17', nowIso);
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(UpstreamRequestError);
    expect((thrown as UpstreamRequestError).statusCode).toBe(302);
    expect((thrown as UpstreamRequestError).retryable).toBe(false);
    expect(String(thrown)).not.toContain(secretKey);
    expect(String(thrown)).not.toContain('evil-redirect.example');
    expect(String(thrown)).not.toContain('SECRET_REDIRECT_BODY_PAYLOAD');
    expect(capturedInits[0]?.redirect).toBe('manual');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((await repos.budget.get('2026-12-14')).used).toBe(6);
  });

  it('Fix F: serializes concurrent Promise.all requests before reservation and consumes 0 reservations when wait is aborted', async () => {
    const repos = createInMemoryRepos();
    await repos.budget.syncFromProvider({
      cycleKey: '2026-12-14',
      used: 10,
      limit: 500,
      reserveFloor: 150,
      syncedAtIso: nowIso,
    });

    let fakeClock = 5_000_000;
    const callTimes: number[] = [];
    const slept: number[] = [];

    const provider = new LiveRailRadarProvider({
      apiKey: 'mock-key',
      enableLiveRailRadar: true,
      budgetRepo: repos.budget,
      minRequestIntervalMs: 2200,
      maxRetries: 0,
      nowMs: () => fakeClock,
      sleepImpl: async (ms) => {
        slept.push(ms);
        fakeClock += ms;
      },
      fetchImpl: (async (url: string | URL) => {
        callTimes.push(fakeClock);
        const t = String(url).includes('12367') ? '12367' : '20801';
        return new Response(JSON.stringify(makeValidRailRadarJson(t, nowIso)), { status: 200 });
      }) as typeof fetch,
    });

    // Concurrent Promise.all MUST serialize with >= 2200ms between request #1 and #2!
    const [a, b] = await Promise.all([
      provider.getSnapshot('12367', '2026-12-17', nowIso),
      provider.getSnapshot('20801', '2026-12-17', nowIso),
    ]);
    expect(a?.trainNumber).toBe('12367');
    expect(b?.trainNumber).toBe('20801');
    expect(callTimes).toHaveLength(2);
    expect(callTimes[1]! - callTimes[0]!).toBeGreaterThanOrEqual(2200);
    expect(slept).toEqual([2200]);
    expect((await repos.budget.get('2026-12-14')).used).toBe(12);

    // Abort queued second request BEFORE its turn completes -> consumes 0 HTTP and 0 reservations!
    const controller = new AbortController();
    const firstPromise = provider.getSnapshot('12367', '2026-12-17', nowIso);
    const secondPromise = provider.getSnapshot('20801', '2026-12-17', nowIso, {
      signal: controller.signal,
    });
    controller.abort();

    const firstSnap = await firstPromise;
    expect(firstSnap?.trainNumber).toBe('12367');
    await expect(secondPromise).rejects.toThrow(/aborted/i);
    // Only the first of the second pair actually consumed a slot (12 -> 13, never 14!)
    expect((await repos.budget.get('2026-12-14')).used).toBe(13);
  });

  it('RecordedProvider blocks traversal outside private directory while loading valid contained samples (including leading zeros)', async () => {
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'fog-mode-rec-prov-'));
    try {
      const privateDir = path.join(tmpRoot, 'private');
      mkdirSync(privateDir, { recursive: true });

      writeFileSync(
        path.join(tmpRoot, 'x_2026-12-10.json'),
        JSON.stringify({
          success: true,
          data: {
            trainNumber: '../x',
            startDate: '2026-12-10',
            lastUpdatedAt: '2026-12-10T18:10:00+05:30',
            route: [
              {
                stationCode: 'PNBE',
                isHalt: true,
                scheduledArrival: '2026-12-10T16:48:00+05:30',
                actualArrival: '2026-12-10T17:27:48+05:30',
              },
            ],
          },
        }),
        'utf8'
      );

      writeFileSync(
        path.join(privateDir, '01234_2026-12-10.json'),
        JSON.stringify({
          success: true,
          data: {
            trainNumber: '01234',
            startDate: '2026-12-10',
            lastUpdatedAt: '2026-12-10T18:10:00+05:30',
            route: [
              {
                stationCode: 'PNBE',
                isHalt: true,
                scheduledArrival: '2026-12-10T16:48:00+05:30',
                actualArrival: '2026-12-10T17:27:48+05:30',
              },
            ],
          },
        }),
        'utf8'
      );

      const provider = new RecordedProvider(privateDir);
      expect(await provider.getSnapshot('../x', '2026-12-10', nowIso)).toBeNull();
      expect(await provider.getSnapshot('..\\x', '2026-12-10', nowIso)).toBeNull();

      const validSnap = await provider.getSnapshot('01234', '2026-12-10', nowIso);
      expect(validSnap).not.toBeNull();
      expect(validSnap?.trainNumber).toBe('01234');
      expect(validSnap?.label).toBe('RECORDED');
      expect(validSnap?.fetchedAt).toBe(nowIso);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
