import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseProofControlArgs, runProofControl } from '../../scripts/proof-control';
import { B4_PROOF_MAX_CAP, type ProofCampaignRepo } from '../../shared/types';
import { createInMemoryRepos } from '../repositories/inMemoryRepo';
import { resolveBudgetCycleKey } from '../repositories/timeUtils';
import { AlternativesBudgetProtectedError } from './alternativesProviders';
import { runAlternativesSmoke } from './alternativesSmoke';
import { LiveAlternativesProvider } from './liveAlternativesProvider';
import { runLiveSmoke } from './liveSmoke';
import { toIstIso } from './normaliser';
import {
  beginProofCampaign,
  endProofCampaign,
  hasNoForbiddenSecretFields,
  ProofRequestGuard,
  readProofMetadataFile,
  resolveCampaignReopenCounters,
  validatePersistedCampaignRecord,
} from './proofCampaign';
import { resolveSnapshotProvider } from './providerFactory';
import { BudgetProtectedError, LiveRailRadarProvider } from './snapshotProviders';

const tempDirs: string[] = [];

function makeTempMetaPath(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fogmode-proof-test-'));
  tempDirs.push(dir);
  return path.join(dir, 'live-proof-run.json');
}

function makeFakeTrainJson(trainNumber: string, startDate: string, arrIso: string, depIso: string) {
  return {
    success: true,
    data: {
      trainNumber,
      trainName: `Train ${trainNumber}`,
      startDate,
      lastUpdatedAt: '2026-12-18T10:00:00+05:30',
      route: [
        {
          stationCode: 'PNBE',
          isHalt: true,
          scheduledArrival: arrIso,
          actualArrival: arrIso,
          scheduledDeparture: depIso,
          actualDeparture: depIso,
        },
        {
          stationCode: 'NDLS',
          isHalt: true,
          scheduledArrival: '2026-12-19T06:00:00+05:30',
          actualArrival: '2026-12-19T06:00:00+05:30',
        },
      ],
    },
  };
}

function makeFakeTrainsBetweenJson() {
  return {
    success: true,
    data: {
      from: { code: 'PNBE' },
      to: { code: 'NDLS' },
      trains: [
        {
          train: { number: '12309', name: 'Rajdhani Exp' },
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

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('B4 ProofCampaign cap, fail-closed guards, metadata integrity, and pacing (Task 2)', () => {
  it('enforces --confirm, cap 1..40, synced reserve floor, and atomic shared cap across preflight, monitoring, and alternatives', async () => {
    const repos = createInMemoryRepos();
    const metaPath = makeTempMetaPath();
    const nowDate = new Date('2026-12-18T09:00:00.000Z');
    const nowIso = nowDate.toISOString();
    const cycleKey = resolveBudgetCycleKey(toIstIso(nowIso), 14);

    // Requires explicit --confirm and cap <= 40
    await expect(
      beginProofCampaign(
        { cap: 40, confirm: false },
        { budgetRepo: repos.budget, proofCampaignRepo: repos.proofCampaign!, metadataPath: metaPath }
      )
    ).rejects.toThrow(/--confirm/);

    await expect(
      beginProofCampaign(
        { cap: B4_PROOF_MAX_CAP + 1, confirm: true },
        { budgetRepo: repos.budget, proofCampaignRepo: repos.proofCampaign!, metadataPath: metaPath }
      )
    ).rejects.toThrow(/40/);

    // Unsynced budget refuses proof:begin
    await expect(
      beginProofCampaign(
        { cap: 3, confirm: true },
        {
          budgetRepo: repos.budget,
          proofCampaignRepo: repos.proofCampaign!,
          metadataPath: metaPath,
          now: () => nowDate,
        }
      )
    ).rejects.toThrow(/not synchronized/i);

    await repos.budget.syncFromProvider({
      cycleKey,
      used: 58,
      limit: 500,
      reserveFloor: 150,
      syncedAtIso: '2026-12-18T08:55:00.000Z',
    });

    const begun = await beginProofCampaign(
      { cap: 3, confirm: true, runId: 'b4_test_shared_3' },
      {
        budgetRepo: repos.budget,
        proofCampaignRepo: repos.proofCampaign!,
        metadataPath: metaPath,
        now: () => nowDate,
      }
    );
    expect(begun.campaign.cap).toBe(3);
    expect(begun.campaign.baselineMonthlyUsed).toBe(58);
    expect(begun.effectiveAllowance).toBe(3);

    const diskMeta = readProofMetadataFile(metaPath);
    expect(diskMeta.status).toBe('VALID');
    if (diskMeta.status === 'VALID') {
      expect(diskMeta.metadata.runId).toBe('b4_test_shared_3');
      expect(hasNoForbiddenSecretFields(diskMeta.metadata)).toBe(true);
    }

    // Attempting second proof:begin while OPEN fails without resetting cap
    await expect(
      beginProofCampaign(
        { cap: 40, confirm: true },
        {
          budgetRepo: repos.budget,
          proofCampaignRepo: repos.proofCampaign!,
          metadataPath: metaPath,
          now: () => nowDate,
        }
      )
    ).rejects.toThrow(/already OPEN/i);

    let httpCalls = 0;
    const fetchStub = (async (input: string | URL) => {
      httpCalls += 1;
      const url = String(input);
      if (url.includes('/trains/between/')) {
        return new Response(JSON.stringify(makeFakeTrainsBetweenJson()), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      const trainNum = url.includes('12367') ? '12367' : '20801';
      return new Response(
        JSON.stringify(
          makeFakeTrainJson(
            trainNum,
            '2026-12-18',
            '2026-12-18T16:00:00+05:30',
            '2026-12-18T16:40:00+05:30'
          )
        ),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch;

    // 1 + 2: liveSmoke consumes 2 attempts ('preflight') -> total 2/3
    const smokeRes = await runLiveSmoke(
      { trainADate: '2026-12-18', trainBDate: '2026-12-18', maxRequests: 2 },
      {
        budgetRepo: repos.budget,
        proofCampaignRepo: repos.proofCampaign,
        proofRunId: 'b4_test_shared_3',
        requireProofCampaign: true,
        proofMetadataPath: metaPath,
        requireProofMetadataFile: true,
        enableLiveRailRadar: true,
        apiKey: 'fake_live_key_for_offline_test',
        now: () => nowDate,
        fetchImpl: fetchStub,
      }
    );
    expect(smokeRes.upstreamHttpAttempts).toBe(2);
    expect(httpCalls).toBe(2);

    // 3: LiveAlternativesProvider consumes 3rd/final attempt ('alternatives') -> total 3/3
    const altProvider = new LiveAlternativesProvider({
      apiKey: 'fake_live_key_for_offline_test',
      enableLiveRailRadar: true,
      budgetRepo: repos.budget,
      proofCampaignRepo: repos.proofCampaign,
      proofRunId: 'b4_test_shared_3',
      requireProofCampaign: true,
      proofMetadataPath: metaPath,
      requireProofMetadataFile: true,
      fetchImpl: fetchStub,
    });
    const altRes = await altProvider.fetchCandidates({
      fromStation: 'PNBE',
      toStation: 'NDLS',
      boardingDate: '2026-12-18',
      nowIso,
    });
    expect(altRes.upstreamRequests).toBe(1);
    expect(httpCalls).toBe(3);

    // 4: LiveRailRadarProvider ('monitoring') MUST fail closed with 0 extra HTTP requests when cap=3 reached!
    const monProvider = new LiveRailRadarProvider({
      apiKey: 'fake_live_key_for_offline_test',
      enableLiveRailRadar: true,
      budgetRepo: repos.budget,
      proofCampaignRepo: repos.proofCampaign,
      proofRunId: 'b4_test_shared_3',
      requireProofCampaign: true,
      proofMetadataPath: metaPath,
      requireProofMetadataFile: true,
      maxRetries: 0,
      retryOn429: false,
      fetchImpl: fetchStub,
    });
    await expect(monProvider.getSnapshot('12367', '2026-12-18', nowIso)).rejects.toThrow(
      BudgetProtectedError
    );
    expect(httpCalls).toBe(3);

    // Ending campaign updates both repo and private metadata file cleanly
    const ended = await endProofCampaign(
      { confirm: true, runId: 'b4_test_shared_3', endReason: 'CAP_REACHED' },
      { proofCampaignRepo: repos.proofCampaign!, metadataPath: metaPath, now: () => nowDate }
    );
    expect(ended.status).toBe('CLOSED');
    expect(ended.campaign?.usedAttempts).toBe(3);
    expect(ended.campaign?.byPath).toEqual({
      monitoring: 0,
      alternatives: 1,
      preflight: 2,
      other: 0,
    });
    const closedMeta = JSON.parse(readFileSync(metaPath, 'utf8'));
    expect(closedMeta.status).toBe('CLOSED');
    expect(closedMeta.endedAtUtc).toBe(nowIso);
  });

  it('fails closed on every error boundary: missing/closed campaign, runId/metadata/cycle mismatch, baseline reset, reserve floor, and disabled opt-in', async () => {
    const repos = createInMemoryRepos();
    const metaPath = makeTempMetaPath();
    const t0 = new Date('2026-12-18T10:00:00.000Z');
    const nowIso = t0.toISOString();
    const cycleKey = resolveBudgetCycleKey(toIstIso(nowIso), 14);

    // 1. Missing campaign while requireActiveCampaign=true
    const missingGuard = new ProofRequestGuard({
      budgetRepo: repos.budget,
      proofCampaignRepo: repos.proofCampaign,
      requireActiveCampaign: true,
      enableLiveRailRadar: true,
      metadataPath: null,
      category: 'monitoring',
      nowIso: () => nowIso,
    });
    expect((await missingGuard.tryConsume(cycleKey, 500, 150, { requireSynced: true })).allowed).toBe(false);
    expect(missingGuard.lastDenialReason).toBe('PROOF_CAMPAIGN_MISSING');

    await repos.budget.syncFromProvider({
      cycleKey,
      used: 58,
      limit: 500,
      reserveFloor: 150,
      syncedAtIso: '2026-12-18T09:50:00.000Z',
    });
    await beginProofCampaign(
      { cap: 10, confirm: true, runId: 'b4_guard_check' },
      {
        budgetRepo: repos.budget,
        proofCampaignRepo: repos.proofCampaign!,
        metadataPath: metaPath,
        now: () => t0,
      }
    );

    // 2. Disabled live opt-in -> blocks with 0 consumption
    const disabledOptInGuard = new ProofRequestGuard({
      budgetRepo: repos.budget,
      proofCampaignRepo: repos.proofCampaign,
      expectedRunId: 'b4_guard_check',
      enableLiveRailRadar: false,
      metadataPath: metaPath,
      category: 'monitoring',
      nowIso: () => nowIso,
    });
    expect(
      (await disabledOptInGuard.tryConsume(cycleKey, 500, 150, { requireSynced: true })).allowed
    ).toBe(false);
    expect(disabledOptInGuard.lastDenialReason).toBe('LIVE_OPT_IN_DISABLED');

    // 3. runId mismatch
    const wrongIdGuard = new ProofRequestGuard({
      budgetRepo: repos.budget,
      proofCampaignRepo: repos.proofCampaign,
      expectedRunId: 'b4_other_run',
      enableLiveRailRadar: true,
      metadataPath: metaPath,
      category: 'monitoring',
      nowIso: () => nowIso,
    });
    expect((await wrongIdGuard.tryConsume(cycleKey, 500, 150, { requireSynced: true })).allowed).toBe(false);
    expect(wrongIdGuard.lastDenialReason).toBe('PROOF_CAMPAIGN_RUN_ID_MISMATCH');

    // 4. Budget cycle rolled over -> fails closed
    const rolledGuard = new ProofRequestGuard({
      budgetRepo: repos.budget,
      proofCampaignRepo: repos.proofCampaign,
      expectedRunId: 'b4_guard_check',
      enableLiveRailRadar: true,
      metadataPath: metaPath,
      category: 'monitoring',
      nowIso: () => nowIso,
    });
    expect(
      (await rolledGuard.tryConsume('2027-01-14', 500, 150, { requireSynced: true })).allowed
    ).toBe(false);
    expect(rolledGuard.lastDenialReason).toBe('PROOF_CAMPAIGN_CYCLE_MISMATCH');

    // 5. Lower reserve floor below 150 -> fails closed even if campaign has remaining cap
    expect(
      (await rolledGuard.tryConsume(cycleKey, 500, 100, { requireSynced: true })).allowed
    ).toBe(false);
    expect(rolledGuard.lastDenialReason).toBe('BUDGET_RESERVE_VIOLATED');

    // 6. Metadata file tampered (e.g. cap bumped or invalid status) -> fails closed
    const origMeta = readFileSync(metaPath, 'utf8');
    writeFileSync(
      metaPath,
      JSON.stringify({ ...JSON.parse(origMeta), cap: 40 }, null, 2),
      'utf8'
    );
    expect(
      (await rolledGuard.tryConsume(cycleKey, 500, 150, { requireSynced: true })).allowed
    ).toBe(false);
    expect(rolledGuard.lastDenialReason).toBe('PROOF_METADATA_MISMATCH');
    writeFileSync(metaPath, origMeta, 'utf8'); // restore valid metadata

    // 7. Missing metadata when requireMetadataFile=true
    const missingMetaGuard = new ProofRequestGuard({
      budgetRepo: repos.budget,
      proofCampaignRepo: repos.proofCampaign,
      expectedRunId: 'b4_guard_check',
      enableLiveRailRadar: true,
      metadataPath: path.join(path.dirname(metaPath), 'does-not-exist.json'),
      requireMetadataFile: true,
      category: 'monitoring',
      nowIso: () => nowIso,
    });
    expect(
      (await missingMetaGuard.tryConsume(cycleKey, 500, 150, { requireSynced: true })).allowed
    ).toBe(false);
    expect(missingMetaGuard.lastDenialReason).toBe('PROOF_METADATA_MISSING');

    // 8. Budget wiped / reset downward below baselineMonthlyUsed -> fails closed!
    const wipedRepos = createInMemoryRepos();
    await wipedRepos.budget.syncFromProvider({
      cycleKey,
      used: 65,
      limit: 500,
      reserveFloor: 150,
      syncedAtIso: '2026-12-18T09:50:00.000Z',
    });
    await beginProofCampaign(
      { cap: 5, confirm: true, runId: 'b4_reset_check' },
      {
        budgetRepo: wipedRepos.budget,
        proofCampaignRepo: wipedRepos.proofCampaign!,
        metadataPath: null,
        now: () => t0,
      }
    );
    // Simulate fresh wiped budget repo while campaign keeps baselineMonthlyUsed=65
    const freshEmptyBudget = createInMemoryRepos().budget;
    await freshEmptyBudget.syncFromProvider({
      cycleKey,
      used: 10,
      limit: 500,
      reserveFloor: 150,
      syncedAtIso: '2026-12-18T10:01:00.000Z',
    });
    const resetRes = await wipedRepos.proofCampaign!.tryConsumeWithBudget({
      expectedRunId: 'b4_reset_check',
      cycleKey,
      limit: 500,
      reserveFloor: 150,
      category: 'monitoring',
      nowUtcIso: nowIso,
    });
    expect(resetRes.allowed).toBe(true); // control check: same repo allows
    const tamperedGuard = new ProofRequestGuard({
      budgetRepo: freshEmptyBudget,
      proofCampaignRepo: {
        get: () => wipedRepos.proofCampaign!.get('B4'),
        begin: (...a) => wipedRepos.proofCampaign!.begin(...a),
        end: (...a) => wipedRepos.proofCampaign!.end(...a),
        tryConsumeWithBudget: async (p) => {
          const b = await freshEmptyBudget.get(p.cycleKey, p.limit, p.reserveFloor);
          const c = await wipedRepos.proofCampaign!.get('B4');
          if (c && b.used < c.baselineMonthlyUsed) {
            return { allowed: false, reason: 'BUDGET_BASELINE_RESET', budgetState: b, campaign: c };
          }
          return { allowed: false, reason: 'UNEXPECTED', budgetState: b, campaign: c };
        },
      },
      expectedRunId: 'b4_reset_check',
      enableLiveRailRadar: true,
      metadataPath: null,
      category: 'monitoring',
      nowIso: () => nowIso,
    });
    expect(
      (await tamperedGuard.tryConsume(cycleKey, 500, 150, { requireSynced: true })).allowed
    ).toBe(false);
    expect(tamperedGuard.lastDenialReason).toBe('BUDGET_BASELINE_RESET');

    // 9. Closed campaign rejects after proof:end
    await endProofCampaign(
      { confirm: true, runId: 'b4_guard_check' },
      { proofCampaignRepo: repos.proofCampaign!, metadataPath: metaPath, now: () => t0 }
    );
    expect(
      (await rolledGuard.tryConsume(cycleKey, 500, 150, { requireSynced: true })).allowed
    ).toBe(false);
    expect(rolledGuard.lastDenialReason).toBe('PROOF_CAMPAIGN_CLOSED');
  });

  it('enforces zero automatic retries and conservative rate-limit pacing when B4 proof campaign is active', async () => {
    const repos = createInMemoryRepos();
    const nowDate = new Date('2026-12-18T11:00:00.000Z');
    const nowIso = nowDate.toISOString();
    const cycleKey = resolveBudgetCycleKey(toIstIso(nowIso), 14);
    await repos.budget.syncFromProvider({
      cycleKey,
      used: 58,
      limit: 500,
      reserveFloor: 150,
      syncedAtIso: '2026-12-18T10:55:00.000Z',
    });
    await beginProofCampaign(
      { cap: 10, confirm: true, runId: 'b4_pacing_run' },
      {
        budgetRepo: repos.budget,
        proofCampaignRepo: repos.proofCampaign!,
        metadataPath: null,
        now: () => nowDate,
      }
    );

    const provider = await resolveSnapshotProvider({
      providerMode: 'live',
      profile: 'aws-local',
      enableLiveRailRadar: true,
      apiKey: 'fake_live_key_for_offline_test',
      budgetRepo: repos.budget,
      proofCampaignRepo: repos.proofCampaign,
      proofRunId: 'b4_pacing_run',
      proofMetadataPath: null,
      nowIso,
      minRequestIntervalMs: 0,
      fetchImpl: (async () =>
        new Response('rate limited', { status: 429 })) as unknown as typeof fetch,
    });

    // Zero automatic retries on 429 -> consumes ONLY 1 attempt, never retries!
    await expect(provider.getSnapshot('12367', '2026-12-18', nowIso)).rejects.toThrow(/429/);
    expect((await repos.proofCampaign!.get('B4'))?.usedAttempts).toBe(1);

    // Rate-limit pacing sleeps exact interval on back-to-back calls
    const sleptMs: number[] = [];
    let fakeClock = 1_000_000;
    const pacedProvider = new LiveRailRadarProvider({
      apiKey: 'fake_live_key_for_offline_test',
      enableLiveRailRadar: true,
      budgetRepo: repos.budget,
      proofCampaignRepo: repos.proofCampaign,
      proofRunId: 'b4_pacing_run',
      proofMetadataPath: null,
      maxRetries: 0,
      retryOn429: false,
      minRequestIntervalMs: 1100,
      nowMs: () => fakeClock,
      sleepImpl: async (ms) => {
        sleptMs.push(ms);
        fakeClock += ms;
      },
      fetchImpl: (async (url) => {
        const t = String(url).includes('12367') ? '12367' : '20801';
        return new Response(
          JSON.stringify(
            makeFakeTrainJson(
              t,
              '2026-12-18',
              '2026-12-18T16:00:00+05:30',
              '2026-12-18T16:40:00+05:30'
            )
          ),
          { status: 200 }
        );
      }) as typeof fetch,
    });

    await pacedProvider.getSnapshot('12367', '2026-12-18', nowIso);
    fakeClock += 300; // only 300ms elapsed since previous request
    await pacedProvider.getSnapshot('20801', '2026-12-18', nowIso);
    expect(sleptMs).toEqual([800]);
  });

  it('Fix A: carries forward cumulative usedAttempts/byPath within same cycle, clamps allowance, blocks exhausted reopen, rolls back safely on metadata failure, and resets only on new cycle', async () => {
    const repos = createInMemoryRepos();
    const metaPath = makeTempMetaPath();
    const t0 = new Date('2026-12-18T12:00:00.000Z');
    const cycle1 = resolveBudgetCycleKey(toIstIso(t0.toISOString()), 14);

    await repos.budget.syncFromProvider({
      cycleKey: cycle1,
      used: 60,
      limit: 500,
      reserveFloor: 150,
      syncedAtIso: t0.toISOString(),
    });

    // Session 1: cap=40, consume 2 attempts (preflight + monitoring)
    const run1 = await beginProofCampaign(
      { cap: 40, confirm: true, runId: 'b4_cum_run1' },
      {
        budgetRepo: repos.budget,
        proofCampaignRepo: repos.proofCampaign!,
        metadataPath: metaPath,
        now: () => t0,
      }
    );
    expect(run1.effectiveAllowance).toBe(40);

    const g1 = new ProofRequestGuard({
      budgetRepo: repos.budget,
      proofCampaignRepo: repos.proofCampaign,
      expectedRunId: 'b4_cum_run1',
      enableLiveRailRadar: true,
      metadataPath: metaPath,
      category: 'preflight',
      nowIso: () => t0.toISOString(),
    });
    const g2 = new ProofRequestGuard({
      budgetRepo: repos.budget,
      proofCampaignRepo: repos.proofCampaign,
      expectedRunId: 'b4_cum_run1',
      enableLiveRailRadar: true,
      metadataPath: metaPath,
      category: 'monitoring',
      nowIso: () => t0.toISOString(),
    });
    expect((await g1.tryConsume(cycle1, 500, 150, { requireSynced: true })).allowed).toBe(true);
    expect((await g2.tryConsume(cycle1, 500, 150, { requireSynced: true })).allowed).toBe(true);

    await endProofCampaign(
      { confirm: true, runId: 'b4_cum_run1', endReason: 'PAUSE_AFTER_2' },
      { proofCampaignRepo: repos.proofCampaign!, metadataPath: metaPath, now: () => t0 }
    );

    // Session 2 (SAME cycleKey): reopen with cap=40 -> must preserve usedAttempts=2 and effectiveAllowance=38
    const t1 = new Date('2026-12-18T12:15:00.000Z');
    const run2 = await beginProofCampaign(
      { cap: 40, confirm: true, runId: 'b4_cum_run2' },
      {
        budgetRepo: repos.budget,
        proofCampaignRepo: repos.proofCampaign!,
        metadataPath: metaPath,
        now: () => t1,
      }
    );
    expect(run2.campaign.usedAttempts).toBe(2);
    expect(run2.campaign.byPath).toEqual({
      preflight: 1,
      monitoring: 1,
      alternatives: 0,
      other: 0,
    });
    expect(run2.effectiveAllowance).toBe(38);

    // Consume remaining 38 slots -> total usedAttempts === 40 (never 41+)
    const g3 = new ProofRequestGuard({
      budgetRepo: repos.budget,
      proofCampaignRepo: repos.proofCampaign,
      expectedRunId: 'b4_cum_run2',
      enableLiveRailRadar: true,
      metadataPath: metaPath,
      category: 'alternatives',
      nowIso: () => t1.toISOString(),
    });
    for (let i = 0; i < 38; i++) {
      const res = await g3.tryConsume(cycle1, 500, 150, { requireSynced: true });
      expect(res.allowed).toBe(true);
    }
    const slot41 = await g3.tryConsume(cycle1, 500, 150, { requireSynced: true });
    expect(slot41.allowed).toBe(false);
    expect(g3.lastDenialReason).toBe('PROOF_CAMPAIGN_CAP_REACHED');

    const closed40 = await endProofCampaign(
      { confirm: true, runId: 'b4_cum_run2', endReason: 'EXHAUSTED_40' },
      { proofCampaignRepo: repos.proofCampaign!, metadataPath: metaPath, now: () => t1 }
    );
    expect(closed40.campaign?.usedAttempts).toBe(40);

    // Reopening in the SAME cycle after reaching cap=40 MUST fail closed
    await expect(
      beginProofCampaign(
        { cap: 40, confirm: true, runId: 'b4_cum_run3' },
        {
          budgetRepo: repos.budget,
          proofCampaignRepo: repos.proofCampaign!,
          metadataPath: metaPath,
          now: () => t1,
        }
      )
    ).rejects.toThrow(/exhausted|40/i);

    // A3: non-negative effectiveAllowance clamp + corrupt persisted record rejection
    expect(() =>
      validatePersistedCampaignRecord({
        ...closed40.campaign!,
        usedAttempts: -1,
      })
    ).toThrow(/usedAttempts/i);
    expect(() =>
      resolveCampaignReopenCounters({
        existing: {
          ...closed40.campaign!,
          byPath: { monitoring: 10, alternatives: 0, preflight: 0, other: 0 }, // sum 10 != usedAttempts 40
        },
        campaignKey: 'B4',
        requestedCycleKey: cycle1,
        requestedCap: 40,
        currentBudgetUsed: 62,
      })
    ).toThrow(/Inconsistent proof campaign counters/i);

    // A6: metadata write failure during reopen rolls DB campaign back to CLOSED WITHOUT resetting usedAttempts
    const unwritableMetaPath = makeTempMetaPath();
    mkdirSync(unwritableMetaPath, { recursive: true }); // directory in place of file forces write error
    const nextCycle = resolveBudgetCycleKey('2027-01-15T12:00:00+05:30', 14);
    await repos.budget.syncFromProvider({
      cycleKey: nextCycle,
      used: 5,
      limit: 500,
      reserveFloor: 150,
      syncedAtIso: '2027-01-15T06:00:00.000Z',
    });

    await expect(
      beginProofCampaign(
        { cap: 10, confirm: true, runId: 'b4_meta_fail_rollback' },
        {
          budgetRepo: repos.budget,
          proofCampaignRepo: repos.proofCampaign!,
          metadataPath: unwritableMetaPath,
          now: () => new Date('2027-01-15T06:30:00.000Z'),
        }
      )
    ).rejects.toThrow(/closed cleanly/i);
    expect((await repos.proofCampaign!.get('B4'))?.status).toBe('CLOSED');

    // A4: genuinely NEW cycleKey resets counters to 0 cleanly when metadata path works
    const nextMonth = await beginProofCampaign(
      { cap: 10, confirm: true, runId: 'b4_new_cycle_clean' },
      {
        budgetRepo: repos.budget,
        proofCampaignRepo: repos.proofCampaign!,
        metadataPath: metaPath,
        now: () => new Date('2027-01-15T06:35:00.000Z'),
      }
    );
    expect(nextMonth.campaign.usedAttempts).toBe(0);
    expect(nextMonth.campaign.byPath).toEqual({
      monitoring: 0,
      alternatives: 0,
      preflight: 0,
      other: 0,
    });
    expect(nextMonth.effectiveAllowance).toBe(10);

    // endProofCampaign reports clearly if metadata file cannot be written while preserving DB CLOSED + count
    await expect(
      endProofCampaign(
        { confirm: true, runId: 'b4_new_cycle_clean', endReason: 'END_META_FAIL' },
        {
          proofCampaignRepo: repos.proofCampaign!,
          metadataPath: unwritableMetaPath,
          now: () => new Date('2027-01-15T06:40:00.000Z'),
        }
      )
    ).rejects.toThrow(/CLOSED in DB with cumulative attempts preserved/);
    expect((await repos.proofCampaign!.get('B4'))?.status).toBe('CLOSED');
  });

  it('Fix B: eliminates double ProofRequestGuard nesting under real process.env FOGMODE_B4_PROOF=true in both smokes and fail-closes missing repo/runId/cap', async () => {
    const repos = createInMemoryRepos();
    const metaPath = makeTempMetaPath();
    const nowDate = new Date('2026-12-18T11:30:00.000Z');
    const nowIso = nowDate.toISOString();
    const cycleKey = resolveBudgetCycleKey(toIstIso(nowIso), 14);
    const runId = 'b4_env_single_guard';

    await repos.budget.syncFromProvider({
      cycleKey,
      used: 20,
      limit: 500,
      reserveFloor: 150,
      syncedAtIso: '2026-12-18T11:25:00.000Z',
    });
    await beginProofCampaign(
      { cap: 5, confirm: true, runId },
      {
        budgetRepo: repos.budget,
        proofCampaignRepo: repos.proofCampaign!,
        metadataPath: metaPath,
        now: () => nowDate,
      }
    );

    const prevEnv = {
      FOGMODE_B4_PROOF: process.env.FOGMODE_B4_PROOF,
      FOGMODE_B4_PROOF_RUN_ID: process.env.FOGMODE_B4_PROOF_RUN_ID,
      FOGMODE_ENABLE_LIVE_RAILRADAR: process.env.FOGMODE_ENABLE_LIVE_RAILRADAR,
    };

    try {
      process.env.FOGMODE_B4_PROOF = 'true';
      process.env.FOGMODE_B4_PROOF_RUN_ID = runId;
      process.env.FOGMODE_ENABLE_LIVE_RAILRADAR = 'true';

      let upstreamHttp = 0;
      const fetchStub = (async (url: string | URL) => {
        upstreamHttp += 1;
        const s = String(url);
        if (s.includes('/trains/between/')) {
          return new Response(JSON.stringify(makeFakeTrainsBetweenJson()), { status: 200 });
        }
        const t = s.includes('12367') ? '12367' : '20801';
        return new Response(
          JSON.stringify(
            makeFakeTrainJson(
              t,
              '2026-12-18',
              '2026-12-18T16:10:00+05:30',
              '2026-12-18T16:50:00+05:30'
            )
          ),
          { status: 200 }
        );
      }) as typeof fetch;

      // B1: Exact scripts/live-smoke.ts call shape (proofRunId & requireProofCampaign come ONLY from process.env)
      const smokeRes = await runLiveSmoke(
        { trainADate: '2026-12-18', trainBDate: '2026-12-18', maxRequests: 2 },
        {
          budgetRepo: repos.budget,
          proofCampaignRepo: repos.proofCampaign,
          proofMetadataPath: metaPath,
          requireProofMetadataFile: true,
          apiKey: 'fake_live_key_for_offline_test',
          now: () => nowDate,
          fetchImpl: fetchStub,
          sleepImpl: async () => {},
        }
      );
      expect(smokeRes.upstreamHttpAttempts).toBe(2);
      expect(upstreamHttp).toBe(2);
      expect((await repos.proofCampaign!.get('B4'))?.usedAttempts).toBe(2);
      expect((await repos.budget.get(cycleKey)).used).toBe(22);

      // B2: Exact scripts/alternatives-smoke.ts call shape under process.env proof flags -> 1 attempt (not 2!)
      const altRes = await runAlternativesSmoke(
        { boardingDate: '2026-12-18', confirm: true, maxRequests: 2 },
        {
          budgetRepo: repos.budget,
          proofCampaignRepo: repos.proofCampaign,
          proofMetadataPath: metaPath,
          requireProofMetadataFile: true,
          alternativesCacheRepo: repos.alternativesCache!,
          apiKey: 'fake_live_key_for_offline_test',
          now: () => nowDate,
          fetchImpl: fetchStub,
          sleepImpl: async () => {},
        }
      );
      expect(altRes.upstreamHttpAttempts).toBe(1);
      expect(upstreamHttp).toBe(3);
      expect((await repos.proofCampaign!.get('B4'))?.usedAttempts).toBe(3);
      expect((await repos.budget.get(cycleKey)).used).toBe(23);

      // B6: Direct provider without proofCampaignRepo while FOGMODE_B4_PROOF=true MUST fail closed with 0 HTTP calls
      const unconfiguredProvider = new LiveRailRadarProvider({
        apiKey: 'fake_live_key_for_offline_test',
        budgetRepo: repos.budget,
        maxRetries: 0,
        fetchImpl: fetchStub,
      });
      await expect(
        unconfiguredProvider.getSnapshot('12367', '2026-12-18', nowIso)
      ).rejects.toThrow(BudgetProtectedError);
      expect(upstreamHttp).toBe(3);

      // B7: Mismatched runId while campaign=OPEN MUST fail closed BEFORE HTTP
      process.env.FOGMODE_B4_PROOF_RUN_ID = 'b4_wrong_run_id';
      await expect(
        runLiveSmoke(
          { trainADate: '2026-12-18', trainBDate: '2026-12-18', maxRequests: 2 },
          {
            budgetRepo: repos.budget,
            proofCampaignRepo: repos.proofCampaign,
            proofMetadataPath: metaPath,
            requireProofMetadataFile: true,
            apiKey: 'fake_live_key_for_offline_test',
            now: () => nowDate,
            fetchImpl: fetchStub,
            sleepImpl: async () => {},
          }
        )
      ).rejects.toThrow(/PROOF_CAMPAIGN_RUN_ID_MISMATCH/);
      expect(upstreamHttp).toBe(3);

      // B5: Restore runId; maxRequests=4 vs 2 remaining campaign slots -> consumes 2 then stops cleanly at cap=5
      process.env.FOGMODE_B4_PROOF_RUN_ID = runId;
      await repos.proofCampaign!.tryConsumeWithBudget({
        expectedRunId: runId,
        cycleKey,
        limit: 500,
        reserveFloor: 150,
        category: 'monitoring',
        nowUtcIso: nowIso,
      }); // now usedAttempts = 4/5 (1 slot remaining)
      await expect(
        runLiveSmoke(
          { trainADate: '2026-12-18', trainBDate: '2026-12-18', maxRequests: 4 },
          {
            budgetRepo: repos.budget,
            proofCampaignRepo: repos.proofCampaign,
            proofMetadataPath: metaPath,
            requireProofMetadataFile: true,
            apiKey: 'fake_live_key_for_offline_test',
            now: () => nowDate,
            fetchImpl: fetchStub,
            sleepImpl: async () => {},
          }
        )
      ).rejects.toThrow(/PROOF_CAMPAIGN_CAP_REACHED/);
      expect(upstreamHttp).toBe(4); // Train A succeeded (slot 5/5), Train B stopped before HTTP
      expect((await repos.proofCampaign!.get('B4'))?.usedAttempts).toBe(5);
      expect((await repos.budget.get(cycleKey)).used).toBe(25);
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it('Fix B (B1-B5, B8): binds explicit and latched run IDs permanently to campaign A, rejects campaign B even when metadata/env point to B, and preserves cumulative allowance', async () => {
    const repos = createInMemoryRepos();
    const metaPath = makeTempMetaPath();
    const nowDate = new Date('2026-12-18T12:00:00.000Z');
    const nowIso = nowDate.toISOString();
    const cycleKey = resolveBudgetCycleKey(toIstIso(nowIso), 14);

    await repos.budget.syncFromProvider({
      cycleKey,
      used: 20,
      limit: 500,
      reserveFloor: 150,
      syncedAtIso: '2026-12-18T11:55:00.000Z',
    });

    await beginProofCampaign(
      { cap: 5, confirm: true, runId: 'b4_run_A' },
      {
        budgetRepo: repos.budget,
        proofCampaignRepo: repos.proofCampaign!,
        metadataPath: metaPath,
        now: () => nowDate,
      }
    );

    const prevRunIdEnv = process.env.FOGMODE_B4_PROOF_RUN_ID;
    const prevFlagEnv = process.env.FOGMODE_B4_PROOF;
    try {
      delete process.env.FOGMODE_B4_PROOF_RUN_ID;
      delete process.env.FOGMODE_B4_PROOF;

      // B1: Explicit run ID reserves against A
      const guardExplicitA = new ProofRequestGuard({
        budgetRepo: repos.budget,
        proofCampaignRepo: repos.proofCampaign,
        expectedRunId: 'b4_run_A',
        enableLiveRailRadar: true,
        metadataPath: metaPath,
        requireMetadataFile: true,
        category: 'monitoring',
        nowIso: () => nowIso,
      });
      expect((await guardExplicitA.tryConsume(cycleKey, 500, 150, { requireSynced: true })).allowed).toBe(true);
      expect(guardExplicitA.boundCampaignRunId).toBe('b4_run_A');

      // B2: Missing explicit run ID latches A on first valid binding
      const guardLatchedA = new ProofRequestGuard({
        budgetRepo: repos.budget,
        proofCampaignRepo: repos.proofCampaign,
        enableLiveRailRadar: true,
        metadataPath: metaPath,
        requireMetadataFile: true,
        category: 'alternatives',
        nowIso: () => nowIso,
      });
      expect(guardLatchedA.boundCampaignRunId).toBeUndefined();
      expect((await guardLatchedA.tryConsume(cycleKey, 500, 150, { requireSynced: true })).allowed).toBe(true);
      expect(guardLatchedA.boundCampaignRunId).toBe('b4_run_A');

      // Close A and open B in the same cycle; update local metadata AND env to point to B
      await endProofCampaign(
        { confirm: true, runId: 'b4_run_A', endReason: 'SWITCH_TO_B' },
        { proofCampaignRepo: repos.proofCampaign!, metadataPath: metaPath, now: () => nowDate }
      );
      const begunB = await beginProofCampaign(
        { cap: 5, confirm: true, runId: 'b4_run_B' },
        {
          budgetRepo: repos.budget,
          proofCampaignRepo: repos.proofCampaign!,
          metadataPath: metaPath,
          now: () => nowDate,
        }
      );

      // B8: Cumulative allowance survived closing A & reopening B (2 used -> 3 remaining)
      expect(begunB.campaign.usedAttempts).toBe(2);
      expect(begunB.effectiveAllowance).toBe(3);

      // Point env and metadata to B; old guards MUST still reject!
      process.env.FOGMODE_B4_PROOF = 'true';
      process.env.FOGMODE_B4_PROOF_RUN_ID = 'b4_run_B';

      // B3 & B4: Both old guards reject B with 0 budget & 0 B consumption
      const rejExplicit = await guardExplicitA.tryConsume(cycleKey, 500, 150, { requireSynced: true });
      expect(rejExplicit.allowed).toBe(false);
      expect(guardExplicitA.lastDenialReason).toBe('PROOF_CAMPAIGN_RUN_ID_MISMATCH');

      const rejLatched = await guardLatchedA.tryConsume(cycleKey, 500, 150, { requireSynced: true });
      expect(rejLatched.allowed).toBe(false);
      expect(guardLatchedA.lastDenialReason).toBe('PROOF_CAMPAIGN_RUN_ID_MISMATCH');
      expect(guardLatchedA.boundCampaignRunId).toBe('b4_run_A');

      expect((await repos.budget.get(cycleKey)).used).toBe(22);
      expect((await repos.proofCampaign!.get('B4'))?.usedAttempts).toBe(2);

      // B5 & B8: A newly constructed guard operates normally on B up to cumulative cap 5
      delete process.env.FOGMODE_B4_PROOF_RUN_ID;
      const freshGuardB = new ProofRequestGuard({
        budgetRepo: repos.budget,
        proofCampaignRepo: repos.proofCampaign,
        enableLiveRailRadar: true,
        metadataPath: metaPath,
        requireMetadataFile: true,
        category: 'monitoring',
        nowIso: () => nowIso,
      });
      for (let i = 0; i < 3; i++) {
        expect((await freshGuardB.tryConsume(cycleKey, 500, 150, { requireSynced: true })).allowed).toBe(true);
      }
      expect(freshGuardB.boundCampaignRunId).toBe('b4_run_B');
      const overCap = await freshGuardB.tryConsume(cycleKey, 500, 150, { requireSynced: true });
      expect(overCap.allowed).toBe(false);
      expect(freshGuardB.lastDenialReason).toBe('PROOF_CAMPAIGN_CAP_REACHED');
      expect((await repos.budget.get(cycleKey)).used).toBe(25);
      expect((await repos.proofCampaign!.get('B4'))?.usedAttempts).toBe(5);
    } finally {
      if (prevRunIdEnv === undefined) delete process.env.FOGMODE_B4_PROOF_RUN_ID;
      else process.env.FOGMODE_B4_PROOF_RUN_ID = prevRunIdEnv;
      if (prevFlagEnv === undefined) delete process.env.FOGMODE_B4_PROOF;
      else process.env.FOGMODE_B4_PROOF = prevFlagEnv;
    }
  });

  it('Fix B (B6/B7): serializes concurrent first-use binding and fails atomically on mid-flight campaign replacement', async () => {
    const nowDate = new Date('2026-12-18T13:00:00.000Z');
    const nowIso = nowDate.toISOString();
    const cycleKey = resolveBudgetCycleKey(toIstIso(nowIso), 14);

    // B6: Concurrent first-use calls on one guard cannot bind it to different campaigns
    const reposB6 = createInMemoryRepos();
    await reposB6.budget.syncFromProvider({
      cycleKey,
      used: 10,
      limit: 500,
      reserveFloor: 150,
      syncedAtIso: '2026-12-18T12:55:00.000Z',
    });
    await beginProofCampaign(
      { cap: 5, confirm: true, runId: 'b4_conc_A' },
      { budgetRepo: reposB6.budget, proofCampaignRepo: reposB6.proofCampaign!, metadataPath: null, now: () => nowDate }
    );

    let firstTxEnteredResolve!: () => void;
    const firstTxEntered = new Promise<void>((r) => {
      firstTxEnteredResolve = r;
    });
    let allowFirstTxFinishResolve!: () => void;
    const allowFirstTxFinish = new Promise<void>((r) => {
      allowFirstTxFinishResolve = r;
    });

    let txCalls = 0;
    const hookedRepoB6: ProofCampaignRepo = {
      get: (k) => reposB6.proofCampaign!.get(k),
      begin: (p) => reposB6.proofCampaign!.begin(p),
      end: (p) => reposB6.proofCampaign!.end(p),
      tryConsumeWithBudget: async (p) => {
        txCalls += 1;
        if (txCalls === 1) {
          firstTxEnteredResolve();
          await allowFirstTxFinish;
          const res = await reposB6.proofCampaign!.tryConsumeWithBudget(p);
          // Immediately swap A -> B right after Call 1 succeeds on A, BEFORE Call 2 runs
          await reposB6.proofCampaign!.end({ runId: 'b4_conc_A', nowUtcIso: nowIso });
          await reposB6.proofCampaign!.begin({
            cap: 5,
            runId: 'b4_conc_B',
            cycleKey,
            budgetLimit: 500,
            reserveFloor: 150,
            nowUtcIso: nowIso,
          });
          return res;
        }
        return reposB6.proofCampaign!.tryConsumeWithBudget(p);
      },
    };

    const guardB6 = new ProofRequestGuard({
      budgetRepo: reposB6.budget,
      proofCampaignRepo: hookedRepoB6,
      enableLiveRailRadar: true,
      metadataPath: null,
      category: 'monitoring',
      nowIso: () => nowIso,
    });

    const p1 = guardB6.tryConsume(cycleKey, 500, 150, { requireSynced: true });
    await firstTxEntered;
    const p2 = guardB6.tryConsume(cycleKey, 500, 150, { requireSynced: true });
    allowFirstTxFinishResolve();

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.allowed).toBe(true);
    expect(r2.allowed).toBe(false);
    expect(guardB6.boundCampaignRunId).toBe('b4_conc_A');
    expect(guardB6.lastDenialReason).toBe('PROOF_CAMPAIGN_RUN_ID_MISMATCH');
    expect((await reposB6.budget.get(cycleKey)).used).toBe(11);
    expect((await reposB6.proofCampaign!.get('B4'))?.usedAttempts).toBe(1);

    // B7: Campaign replacement between guard validation and authoritative reservation fails atomically
    const reposB7 = createInMemoryRepos();
    const metaB7 = makeTempMetaPath();
    await reposB7.budget.syncFromProvider({
      cycleKey,
      used: 40,
      limit: 500,
      reserveFloor: 150,
      syncedAtIso: '2026-12-18T12:55:00.000Z',
    });
    await beginProofCampaign(
      { cap: 5, confirm: true, runId: 'b4_replace_A' },
      { budgetRepo: reposB7.budget, proofCampaignRepo: reposB7.proofCampaign!, metadataPath: metaB7, now: () => nowDate }
    );

    let swappedBeforeTx = false;
    const hookedRepoB7: ProofCampaignRepo = {
      get: (k) => reposB7.proofCampaign!.get(k),
      begin: (p) => reposB7.proofCampaign!.begin(p),
      end: (p) => reposB7.proofCampaign!.end(p),
      tryConsumeWithBudget: async (p) => {
        if (!swappedBeforeTx) {
          swappedBeforeTx = true;
          await endProofCampaign(
            { confirm: true, runId: 'b4_replace_A', endReason: 'MID_FLIGHT_REPLACE' },
            { proofCampaignRepo: reposB7.proofCampaign!, metadataPath: metaB7, now: () => nowDate }
          );
          await beginProofCampaign(
            { cap: 5, confirm: true, runId: 'b4_replace_B' },
            { budgetRepo: reposB7.budget, proofCampaignRepo: reposB7.proofCampaign!, metadataPath: metaB7, now: () => nowDate }
          );
        }
        return reposB7.proofCampaign!.tryConsumeWithBudget(p);
      },
    };

    const guardB7 = new ProofRequestGuard({
      budgetRepo: reposB7.budget,
      proofCampaignRepo: hookedRepoB7,
      enableLiveRailRadar: true,
      metadataPath: metaB7,
      requireMetadataFile: true,
      category: 'monitoring',
      nowIso: () => nowIso,
    });

    const firstAttempt = await guardB7.tryConsume(cycleKey, 500, 150, { requireSynced: true });
    expect(swappedBeforeTx).toBe(true);
    expect(firstAttempt.allowed).toBe(false);
    expect(guardB7.lastDenialReason).toBe('PROOF_CAMPAIGN_RUN_ID_MISMATCH');
    expect((await reposB7.budget.get(cycleKey)).used).toBe(40);
    expect((await reposB7.proofCampaign!.get('B4'))?.usedAttempts).toBe(0);

    // Repeating on the same guard still rejects B!
    const retryAttempt = await guardB7.tryConsume(cycleKey, 500, 150, { requireSynced: true });
    expect(retryAttempt.allowed).toBe(false);
    expect(guardB7.lastDenialReason).toBe('PROOF_CAMPAIGN_RUN_ID_MISMATCH');
    expect((await reposB7.budget.get(cycleKey)).used).toBe(40);
    expect((await reposB7.proofCampaign!.get('B4'))?.usedAttempts).toBe(0);
  });

  it('Fix B (B9): rejects stale LiveRailRadarProvider and LiveAlternativesProvider instances across campaign A -> B while newly constructed providers succeed on B', async () => {
    const repos = createInMemoryRepos();
    const metaPath = makeTempMetaPath();
    const nowDate = new Date('2026-12-18T14:00:00.000Z');
    const nowIso = nowDate.toISOString();
    const cycleKey = resolveBudgetCycleKey(toIstIso(nowIso), 14);

    await repos.budget.syncFromProvider({
      cycleKey,
      used: 30,
      limit: 500,
      reserveFloor: 150,
      syncedAtIso: '2026-12-18T13:55:00.000Z',
    });

    await beginProofCampaign(
      { cap: 6, confirm: true, runId: 'b4_prov_A' },
      { budgetRepo: repos.budget, proofCampaignRepo: repos.proofCampaign!, metadataPath: metaPath, now: () => nowDate }
    );

    let httpCalls = 0;
    const fetchStub = (async (url: string | URL) => {
      httpCalls += 1;
      const s = String(url);
      if (s.includes('/trains/between/')) {
        return new Response(JSON.stringify(makeFakeTrainsBetweenJson()), { status: 200 });
      }
      const t = s.includes('12367') ? '12367' : '20801';
      return new Response(
        JSON.stringify(
          makeFakeTrainJson(
            t,
            '2026-12-18',
            '2026-12-18T16:00:00+05:30',
            '2026-12-18T16:40:00+05:30'
          )
        ),
        { status: 200 }
      );
    }) as typeof fetch;

    const prevRunIdEnv = process.env.FOGMODE_B4_PROOF_RUN_ID;
    const prevFlagEnv = process.env.FOGMODE_B4_PROOF;
    try {
      delete process.env.FOGMODE_B4_PROOF_RUN_ID;
      delete process.env.FOGMODE_B4_PROOF;

      // 1. Factory-resolved monitoring provider initialized while A is open (no explicit proofRunId passed!)
      const monViaFactoryA = await resolveSnapshotProvider({
        providerMode: 'live',
        profile: 'aws-local',
        enableLiveRailRadar: true,
        apiKey: 'fake_live_key_for_offline_test',
        budgetRepo: repos.budget,
        proofCampaignRepo: repos.proofCampaign,
        proofMetadataPath: metaPath,
        requireProofMetadataFile: true,
        minRequestIntervalMs: 0,
        nowIso,
        fetchImpl: fetchStub,
      });

      // 2. Direct monitoring provider without explicit proofRunId -> latches on first call to A
      const monDirectA = new LiveRailRadarProvider({
        apiKey: 'fake_live_key_for_offline_test',
        enableLiveRailRadar: true,
        budgetRepo: repos.budget,
        proofCampaignRepo: repos.proofCampaign,
        proofMetadataPath: metaPath,
        requireProofMetadataFile: true,
        maxRetries: 0,
        retryOn429: false,
        minRequestIntervalMs: 0,
        fetchImpl: fetchStub,
      });

      // 3. Direct alternatives provider without explicit proofRunId (mirrors long-lived telegramWorker)
      const altDirectA = new LiveAlternativesProvider({
        apiKey: 'fake_live_key_for_offline_test',
        enableLiveRailRadar: true,
        budgetRepo: repos.budget,
        proofCampaignRepo: repos.proofCampaign,
        proofMetadataPath: metaPath,
        requireProofMetadataFile: true,
        minRequestIntervalMs: 0,
        fetchImpl: fetchStub,
      });

      await monDirectA.getSnapshot('12367', '2026-12-18', nowIso);
      await altDirectA.fetchCandidates({
        fromStation: 'PNBE',
        toStation: 'NDLS',
        boardingDate: '2026-12-18',
        nowIso,
      });
      expect(httpCalls).toBe(2);
      expect((await repos.budget.get(cycleKey)).used).toBe(32);

      // End A and open B; set env + metadata to B
      await endProofCampaign(
        { confirm: true, runId: 'b4_prov_A', endReason: 'ROTATE_B' },
        { proofCampaignRepo: repos.proofCampaign!, metadataPath: metaPath, now: () => nowDate }
      );
      await beginProofCampaign(
        { cap: 6, confirm: true, runId: 'b4_prov_B' },
        { budgetRepo: repos.budget, proofCampaignRepo: repos.proofCampaign!, metadataPath: metaPath, now: () => nowDate }
      );
      process.env.FOGMODE_B4_PROOF = 'true';
      process.env.FOGMODE_B4_PROOF_RUN_ID = 'b4_prov_B';

      // All three old providers MUST reject B with 0 HTTP calls and 0 budget/campaign impact
      await expect(monViaFactoryA.getSnapshot('12367', '2026-12-18', nowIso)).rejects.toThrow(
        BudgetProtectedError
      );
      await expect(monDirectA.getSnapshot('12367', '2026-12-18', nowIso)).rejects.toThrow(
        BudgetProtectedError
      );
      await expect(
        altDirectA.fetchCandidates({
          fromStation: 'PNBE',
          toStation: 'NDLS',
          boardingDate: '2026-12-18',
          nowIso,
        })
      ).rejects.toThrow(AlternativesBudgetProtectedError);

      expect(httpCalls).toBe(2);
      expect((await repos.budget.get(cycleKey)).used).toBe(32);
      expect((await repos.proofCampaign!.get('B4'))?.usedAttempts).toBe(2);

      // Newly constructed providers operate normally on B
      const freshMonB = await resolveSnapshotProvider({
        providerMode: 'live',
        profile: 'aws-local',
        enableLiveRailRadar: true,
        apiKey: 'fake_live_key_for_offline_test',
        budgetRepo: repos.budget,
        proofCampaignRepo: repos.proofCampaign,
        proofMetadataPath: metaPath,
        requireProofMetadataFile: true,
        minRequestIntervalMs: 0,
        nowIso,
        fetchImpl: fetchStub,
      });
      const freshAltB = new LiveAlternativesProvider({
        apiKey: 'fake_live_key_for_offline_test',
        enableLiveRailRadar: true,
        budgetRepo: repos.budget,
        proofCampaignRepo: repos.proofCampaign,
        proofMetadataPath: metaPath,
        requireProofMetadataFile: true,
        minRequestIntervalMs: 0,
        fetchImpl: fetchStub,
      });

      const snapB = await freshMonB.getSnapshot('20801', '2026-12-18', nowIso);
      const altB = await freshAltB.fetchCandidates({
        fromStation: 'PNBE',
        toStation: 'NDLS',
        boardingDate: '2026-12-18',
        nowIso,
      });
      expect(snapB?.trainNumber).toBe('20801');
      expect(altB.upstreamRequests).toBe(1);
      expect(httpCalls).toBe(4);
      expect((await repos.budget.get(cycleKey)).used).toBe(34);
      expect((await repos.proofCampaign!.get('B4'))?.usedAttempts).toBe(4);
    } finally {
      if (prevRunIdEnv === undefined) delete process.env.FOGMODE_B4_PROOF_RUN_ID;
      else process.env.FOGMODE_B4_PROOF_RUN_ID = prevRunIdEnv;
      if (prevFlagEnv === undefined) delete process.env.FOGMODE_B4_PROOF;
      else process.env.FOGMODE_B4_PROOF = prevFlagEnv;
    }
  });

  it('N1: proof:begin CLI rejects manual --run-id with 0 DB/metadata writes, generates fresh IDs when omitted, preserves proof:end --run-id, and keeps stale providers blocked', async () => {
    const repos = createInMemoryRepos();
    const metaPath = makeTempMetaPath();
    const nowDate = new Date('2026-12-18T15:00:00.000Z');
    const nowIso = nowDate.toISOString();
    const cycleKey = resolveBudgetCycleKey(toIstIso(nowIso), 14);

    await repos.budget.syncFromProvider({
      cycleKey,
      used: 15,
      limit: 500,
      reserveFloor: 150,
      syncedAtIso: '2026-12-18T14:55:00.000Z',
    });

    // 1. Parser rejects manual --run-id on proof:begin across flag forms
    expect(() =>
      parseProofControlArgs(['begin', '--cap', '5', '--confirm', '--run-id', 'b4_manual_reuse'])
    ).toThrow(/manual --run-id/i);
    expect(() =>
      parseProofControlArgs(['begin', '--cap', '5', '--confirm', '--run-id=b4_manual_reuse'])
    ).toThrow(/manual --run-id/i);
    expect(() =>
      parseProofControlArgs(['begin', '--cap', '5', '--confirm', '--run-id'])
    ).toThrow(/manual --run-id/i);
    expect(() =>
      parseProofControlArgs(['begin', '--cap', '5', '--confirm', '--run-id', ''])
    ).toThrow(/manual --run-id/i);

    // 2. Rejected proof:begin performs ZERO database writes and ZERO metadata writes
    const beginSpy = vi.spyOn(repos.proofCampaign!, 'begin');
    const endSpy = vi.spyOn(repos.proofCampaign!, 'end');
    await expect(
      runProofControl(
        ['begin', '--cap', '5', '--confirm', '--run-id', 'b4_manual_reuse'],
        {
          budgetRepo: repos.budget,
          proofCampaignRepo: repos.proofCampaign!,
          metadataPath: metaPath,
          now: () => nowDate,
        }
      )
    ).rejects.toThrow(/manual --run-id/i);
    expect(beginSpy).not.toHaveBeenCalled();
    expect(endSpy).not.toHaveBeenCalled();
    expect(await repos.proofCampaign!.get('B4')).toBeNull();
    expect(existsSync(metaPath)).toBe(false);

    // 3. proof:begin without --run-id succeeds and generates a fresh b4_... run ID
    const begun1 = await runProofControl(['begin', '--cap', '5', '--confirm'], {
      budgetRepo: repos.budget,
      proofCampaignRepo: repos.proofCampaign!,
      metadataPath: metaPath,
      now: () => nowDate,
    });
    const runA = String(begun1.runId);
    expect(begun1.status).toBe('OPEN');
    expect(runA).toMatch(/^b4_\d{8}T\d{6}Z_[0-9a-f]{6}$/);
    expect(existsSync(metaPath)).toBe(true);

    const staleProviderA = await resolveSnapshotProvider({
      providerMode: 'live',
      profile: 'aws-local',
      enableLiveRailRadar: true,
      apiKey: 'fake_live_key_for_offline_test',
      budgetRepo: repos.budget,
      proofCampaignRepo: repos.proofCampaign,
      proofMetadataPath: metaPath,
      requireProofMetadataFile: true,
      minRequestIntervalMs: 0,
      nowIso,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify(
            makeFakeTrainJson(
              '12367',
              '2026-12-18',
              '2026-12-18T16:00:00+05:30',
              '2026-12-18T16:40:00+05:30'
            )
          ),
          { status: 200 }
        )) as typeof fetch,
    });
    await staleProviderA.getSnapshot('12367', '2026-12-18', nowIso);

    // 4. proof:end preserves explicit --run-id (rejects mismatch, accepts matching ID)
    await expect(
      runProofControl(['end', '--confirm', '--run-id', 'b4_wrong_end_id'], {
        budgetRepo: repos.budget,
        proofCampaignRepo: repos.proofCampaign!,
        metadataPath: metaPath,
        now: () => nowDate,
      })
    ).rejects.toThrow(/mismatch/i);

    const parsedEnd = parseProofControlArgs(['end', '--confirm', `--run-id=${runA}`, '--reason', 'N1_DONE']);
    expect(parsedEnd.action).toBe('end');
    expect(parsedEnd.runId).toBe(runA);

    const ended1 = await runProofControl(
      ['end', '--confirm', '--run-id', runA, '--reason', 'N1_DONE'],
      {
        budgetRepo: repos.budget,
        proofCampaignRepo: repos.proofCampaign!,
        metadataPath: metaPath,
        now: () => nowDate,
      }
    );
    expect(ended1.status).toBe('CLOSED');
    expect(ended1.runId).toBe(runA);

    // 5. Attempting to reopen with historical runA via CLI fails with 0 DB/metadata writes
    const callsBeforeRejectedReopen = beginSpy.mock.calls.length;
    await expect(
      runProofControl(['begin', '--cap', '5', '--confirm', '--run-id', runA], {
        budgetRepo: repos.budget,
        proofCampaignRepo: repos.proofCampaign!,
        metadataPath: metaPath,
        now: () => nowDate,
      })
    ).rejects.toThrow(/manual --run-id/i);
    expect(beginSpy.mock.calls.length).toBe(callsBeforeRejectedReopen);
    expect((await repos.proofCampaign!.get('B4'))?.status).toBe('CLOSED');

    // 6. New proof:begin generates a fresh distinct runB; staleProviderA stays permanently rejected
    const begun2 = await runProofControl(['begin', '--cap', '5', '--confirm'], {
      budgetRepo: repos.budget,
      proofCampaignRepo: repos.proofCampaign!,
      metadataPath: metaPath,
      now: () => nowDate,
    });
    const runB = String(begun2.runId);
    expect(runB).not.toBe(runA);
    expect(begun2.cumulativeUsedAttempts).toBe(1);

    await expect(staleProviderA.getSnapshot('12367', '2026-12-18', nowIso)).rejects.toThrow(
      BudgetProtectedError
    );
    expect((await repos.budget.get(cycleKey)).used).toBe(16);
    expect((await repos.proofCampaign!.get('B4'))?.usedAttempts).toBe(1);
  });
});
