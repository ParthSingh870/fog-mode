import { describe, expect, it, vi } from 'vitest';
import { createInMemoryRepos } from '../repositories/inMemoryRepo';
import { resolveBudgetCycleKey } from '../repositories/timeUtils';
import {
  SmokePreconditionError,
  parseLiveSmokeArgs,
  resolveIstDate,
  runLiveSmoke,
} from './liveSmoke';

function makeMockRailRadarPayload(params: {
  trainNumber: string;
  startDate: string;
  updatedAt: string;
  arrivalAt?: string;
  departureAt?: string;
  provenance?: string;
}) {
  return {
    success: true,
    secretRawFieldShouldNeverLeak: 'RAW_TRACE_MARKER_XYZ',
    data: {
      trainNumber: params.trainNumber,
      startDate: params.startDate,
      lastUpdatedAt: params.updatedAt,
      route: [
        {
          stationCode: 'PNBE',
          isHalt: true,
          scheduledArrival: `${params.startDate}T16:48:00+05:30`,
          scheduledDeparture: `${params.startDate}T17:30:00+05:30`,
          predictedArrival: params.arrivalAt,
          predictedDeparture: params.departureAt,
          provenance: params.provenance ?? 'predicted',
        },
      ],
    },
  };
}

describe('liveSmoke CLI args, timezone, preconditions & mocked execution', () => {
  const nowDate = new Date('2026-12-17T11:30:00.000Z'); // 17:00:00+05:30
  const cycleKey = resolveBudgetCycleKey(nowDate.toISOString(), 14);

  it('parses defaults and overrides and rejects max-requests > 4', () => {
    expect(parseLiveSmokeArgs([])).toEqual({
      trainANumber: '12367',
      trainBNumber: '20801',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      maxRequests: 4,
    });

    expect(
      parseLiveSmokeArgs([
        '--max-requests',
        '3',
        '--dateA',
        '2026-12-17',
        '--dateB',
        '2026-12-18',
        '--transfer',
        '35',
      ])
    ).toEqual({
      trainANumber: '12367',
      trainBNumber: '20801',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 35,
      trainADate: '2026-12-17',
      trainBDate: '2026-12-18',
      maxRequests: 3,
    });

    expect(() => parseLiveSmokeArgs(['--max-requests', '5'])).toThrow();
    expect(() => parseLiveSmokeArgs(['--max-requests', '0'])).toThrow();
  });

  it('resolves Asia/Kolkata calendar date cleanly around IST midnight', () => {
    // 18:25 UTC === 23:55 IST (same day)
    expect(resolveIstDate(new Date('2026-12-17T18:25:00Z'))).toBe('2026-12-17');
    // 18:35 UTC === 00:05 IST next day
    expect(resolveIstDate(new Date('2026-12-17T18:35:00Z'))).toBe('2026-12-18');
  });

  it('refuses execution (0 HTTP calls) when credentials are missing or placeholder', async () => {
    const repos = createInMemoryRepos();
    await repos.budget.syncFromProvider({
      cycleKey,
      used: 15,
      limit: 500,
      reserveFloor: 150,
      syncedAtIso: nowDate.toISOString(),
    });
    const fetchMock = vi.fn();

    await expect(
      runLiveSmoke(
        {},
        {
          budgetRepo: repos.budget,
          enableLiveRailRadar: true,
          apiKey: '',
          now: () => nowDate,
          fetchImpl: fetchMock,
        }
      )
    ).rejects.toBeInstanceOf(SmokePreconditionError);
    await expect(
      runLiveSmoke(
        {},
        {
          budgetRepo: repos.budget,
          enableLiveRailRadar: true,
          apiKey: 'replace_with_your_railradar_key',
          now: () => nowDate,
          fetchImpl: fetchMock,
        }
      )
    ).rejects.toBeInstanceOf(SmokePreconditionError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses execution (0 HTTP calls) when budget is unsynchronized or at reserve floor', async () => {
    const unsyncedRepos = createInMemoryRepos();
    const fetchMock = vi.fn();

    await expect(
      runLiveSmoke(
        {},
        {
          budgetRepo: unsyncedRepos.budget,
          enableLiveRailRadar: true,
          apiKey: 'test-valid-key-1234',
          now: () => nowDate,
          fetchImpl: fetchMock,
        }
      )
    ).rejects.toThrow(/not synchronized/);
    expect(fetchMock).not.toHaveBeenCalled();

    const exhaustedRepos = createInMemoryRepos();
    await exhaustedRepos.budget.syncFromProvider({
      cycleKey,
      used: 350,
      limit: 500,
      reserveFloor: 150,
      syncedAtIso: nowDate.toISOString(),
    });
    await expect(
      runLiveSmoke(
        {},
        {
          budgetRepo: exhaustedRepos.budget,
          enableLiveRailRadar: true,
          apiKey: 'test-valid-key-1234',
          now: () => nowDate,
          fetchImpl: fetchMock,
        }
      )
    ).rejects.toThrow(/reserve floor 150 protected/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([401, 403, 429])(
    'stops immediately without retries on HTTP %s and never leaks API key',
    async (statusCode) => {
      const repos = createInMemoryRepos();
      await repos.budget.syncFromProvider({
        cycleKey,
        used: 15,
        limit: 500,
        reserveFloor: 150,
        syncedAtIso: nowDate.toISOString(),
      });
      const secret = 'secret_key_should_not_appear_in_errors';
      const fetchMock = vi.fn(async () => new Response('Denied', { status: statusCode }));

      let caught: unknown;
      try {
        await runLiveSmoke(
          {},
          {
            budgetRepo: repos.budget,
            enableLiveRailRadar: true,
            apiKey: secret,
            now: () => nowDate,
            fetchImpl: fetchMock as unknown as typeof fetch,
            sleepImpl: async () => {},
          }
        );
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(Error);
      expect(String(caught)).toContain(String(statusCode));
      expect(String(caught)).not.toContain(secret);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      // 1 attempt was atomically reserved before fetch
      expect((await repos.budget.get(cycleKey)).internalUsed).toBe(16);
    }
  );

  it('enforces absolute max 4 HTTP attempts including retries', async () => {
    const repos = createInMemoryRepos();
    await repos.budget.syncFromProvider({
      cycleKey,
      used: 15,
      limit: 500,
      reserveFloor: 150,
      syncedAtIso: nowDate.toISOString(),
    });

    // Train A takes 2 attempts (503 then 200), Train B gets 503 repeatedly -> capped at 4 total
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('Err', { status: 503 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify(
            makeMockRailRadarPayload({
              trainNumber: '12367',
              startDate: '2026-12-17',
              updatedAt: '2026-12-17T16:59:00+05:30',
              arrivalAt: '2026-12-17T17:20:00+05:30',
            })
          ),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(new Response('Err', { status: 503 }))
      .mockResolvedValueOnce(new Response('Err', { status: 503 }))
      .mockResolvedValueOnce(new Response('Should never be called', { status: 200 }));

    await expect(
      runLiveSmoke(
        { maxRequests: 4 },
        {
          budgetRepo: repos.budget,
          enableLiveRailRadar: true,
          apiKey: 'test-valid-key-1234',
          now: () => nowDate,
          fetchImpl: fetchMock as unknown as typeof fetch,
          sleepImpl: async () => {},
        }
      )
    ).rejects.toThrow(/4 request\(s\)|4/);

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect((await repos.budget.get(cycleKey)).internalUsed).toBe(19);
  });

  it('returns complete redacted summary on valid mocked responses and allows UNKNOWN when incomplete', async () => {
    const repos = createInMemoryRepos();
    await repos.budget.syncFromProvider({
      cycleKey,
      used: 15,
      limit: 500,
      reserveFloor: 150,
      syncedAtIso: nowDate.toISOString(),
    });

    const secret = 'secret_key_never_in_summary';
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify(
            makeMockRailRadarPayload({
              trainNumber: '12367',
              startDate: '2026-12-17',
              updatedAt: '2026-12-17T16:59:00+05:30',
              arrivalAt: '2026-12-17T17:25:00+05:30',
              provenance: 'predicted',
            })
          ),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify(
            makeMockRailRadarPayload({
              trainNumber: '20801',
              startDate: '2026-12-17',
              updatedAt: '2026-12-17T16:59:00+05:30',
              departureAt: '2026-12-17T18:06:00+05:30',
              provenance: 'predicted',
            })
          ),
          { status: 200 }
        )
      );

    const summary = await runLiveSmoke(
      {},
      {
        budgetRepo: repos.budget,
        enableLiveRailRadar: true,
        apiKey: secret,
        now: () => nowDate,
        fetchImpl: fetchMock as unknown as typeof fetch,
      }
    );

    const serialized = JSON.stringify(summary);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain('RAW_TRACE_MARKER_XYZ');
    expect(summary.label).toBe('LIVE');
    expect(summary.upstreamHttpAttempts).toBe(2);
    expect(summary.budgetBefore.internalUsed).toBe(15);
    expect(summary.budgetBefore.usableRemaining).toBe(335);
    expect(summary.budgetAfter.internalUsed).toBe(17);
    expect(summary.budgetAfter.usableRemaining).toBe(333);
    expect(summary.timestamps.arrivalA).toBe('2026-12-17T17:25:00+05:30');
    expect(summary.timestamps.departureB).toBe('2026-12-17T18:06:00+05:30');
    expect(summary.connection.availableMinutes).toBe(41);
    expect(summary.risk.level).toBe('AT_RISK'); // 41 - 25 = 16; buffers: 3+3 + 1.25 = 7.25 -> 8.75 -> AT_RISK

    // Also verify UNKNOWN is accepted when a train has scheduled-only / missing live times
    const unknownFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify(
            makeMockRailRadarPayload({
              trainNumber: '12367',
              startDate: '2026-12-17',
              updatedAt: '2026-12-17T16:59:00+05:30',
              provenance: 'scheduled',
            })
          ),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify(
            makeMockRailRadarPayload({
              trainNumber: '20801',
              startDate: '2026-12-17',
              updatedAt: '2026-12-17T16:59:00+05:30',
              provenance: 'scheduled',
            })
          ),
          { status: 200 }
        )
      );

    const unknownSummary = await runLiveSmoke(
      {},
      {
        budgetRepo: repos.budget,
        enableLiveRailRadar: true,
        apiKey: secret,
        now: () => nowDate,
        fetchImpl: unknownFetch as unknown as typeof fetch,
      }
    );
    expect(unknownSummary.risk.level).toBe('UNKNOWN');
    expect(unknownSummary.risk.reasons).toContain('NOT_TRACKED_YET');
  });

  it('reproduces live smoke post-arrival regression: 77m41s gap, 64m08s elapsed, 13m33s left, not SAFE', async () => {
    const evalDate = new Date('2026-12-17T18:12:27+05:30');
    const evalCycleKey = resolveBudgetCycleKey(evalDate.toISOString(), 14);
    const repos = createInMemoryRepos();
    await repos.budget.syncFromProvider({
      cycleKey: evalCycleKey,
      used: 15,
      limit: 500,
      reserveFloor: 150,
      syncedAtIso: evalDate.toISOString(),
    });

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            success: true,
            data: {
              trainNumber: '12367',
              startDate: '2026-12-17',
              lastUpdatedAt: '2026-12-17T18:10:00+05:30',
              route: [
                {
                  stationCode: 'PNBE',
                  isHalt: true,
                  scheduledArrival: '2026-12-17T16:48:00+05:30',
                  actualArrival: '2026-12-17T17:08:19+05:30',
                  provenance: 'observed',
                },
              ],
            },
          }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            success: true,
            data: {
              trainNumber: '20801',
              startDate: '2026-12-17',
              lastUpdatedAt: '2026-12-17T18:10:00+05:30',
              route: [
                {
                  stationCode: 'PNBE',
                  isHalt: true,
                  scheduledDeparture: '2026-12-17T17:30:00+05:30',
                  predictedDeparture: '2026-12-17T18:26:00+05:30',
                  provenance: 'predicted',
                },
              ],
            },
          }),
          { status: 200 }
        )
      );

    const summary = await runLiveSmoke(
      {},
      {
        budgetRepo: repos.budget,
        enableLiveRailRadar: true,
        apiKey: 'mock-valid-key-1234',
        now: () => evalDate,
        fetchImpl: fetchMock as unknown as typeof fetch,
      }
    );

    expect(summary.connection.connectionGapFormatted).toBe('77 min 41 s');
    expect(summary.connection.elapsedSinceArrivalFormatted).toBe('64 min 8 s');
    expect(summary.connection.timeUntilDepartureFormatted).toBe('13 min 33 s');
    expect(summary.risk.transferState).toBe('ARRIVED_PROGRESS_UNKNOWN');
    expect(summary.risk.level).toBe('SAFE');
    expect(summary.risk.reasons).toContain('TRANSFER_PROGRESS_UNKNOWN');
    expect(summary.risk.explanationEn).toContain('13 min 33 s');
    expect(summary.risk.explanationEn).not.toContain('77 min 41 s');
    expect(summary.risk.explanationEn.toLowerCase()).not.toContain('comfortable');
  });

  it('Fix C: blocks liveSmoke immediately with 0 HTTP calls and 0 budget mutations when FOGMODE_ENABLE_LIVE_RAILRADAR is unset or false (even without an active campaign)', async () => {
    const repos = createInMemoryRepos();
    await repos.budget.syncFromProvider({
      cycleKey,
      used: 15,
      limit: 500,
      reserveFloor: 150,
      syncedAtIso: nowDate.toISOString(),
    });
    const fetchMock = vi.fn();

    const prevOptIn = process.env.FOGMODE_ENABLE_LIVE_RAILRADAR;
    try {
      delete process.env.FOGMODE_ENABLE_LIVE_RAILRADAR;
      await expect(
        runLiveSmoke(
          {},
          {
            budgetRepo: repos.budget,
            apiKey: 'test-valid-key-1234',
            now: () => nowDate,
            fetchImpl: fetchMock as unknown as typeof fetch,
          }
        )
      ).rejects.toThrow(/FOGMODE_ENABLE_LIVE_RAILRADAR is not set to true/);
      expect(fetchMock).not.toHaveBeenCalled();
      expect((await repos.budget.get(cycleKey)).used).toBe(15);

      process.env.FOGMODE_ENABLE_LIVE_RAILRADAR = 'false';
      await expect(
        runLiveSmoke(
          {},
          {
            budgetRepo: repos.budget,
            apiKey: 'test-valid-key-1234',
            now: () => nowDate,
            fetchImpl: fetchMock as unknown as typeof fetch,
          }
        )
      ).rejects.toThrow(/FOGMODE_ENABLE_LIVE_RAILRADAR is not set to true/);
      expect(fetchMock).not.toHaveBeenCalled();
      expect((await repos.budget.get(cycleKey)).used).toBe(15);

      // Even explicit false overrides env=true
      process.env.FOGMODE_ENABLE_LIVE_RAILRADAR = 'true';
      await expect(
        runLiveSmoke(
          {},
          {
            budgetRepo: repos.budget,
            enableLiveRailRadar: false,
            apiKey: 'test-valid-key-1234',
            now: () => nowDate,
            fetchImpl: fetchMock as unknown as typeof fetch,
          }
        )
      ).rejects.toBeInstanceOf(SmokePreconditionError);
      expect(fetchMock).not.toHaveBeenCalled();
      expect((await repos.budget.get(cycleKey)).used).toBe(15);
    } finally {
      if (prevOptIn === undefined) delete process.env.FOGMODE_ENABLE_LIVE_RAILRADAR;
      else process.env.FOGMODE_ENABLE_LIVE_RAILRADAR = prevOptIn;
    }
  });
});
