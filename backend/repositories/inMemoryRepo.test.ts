import { describe, expect, it } from 'vitest';
import type { Journey, RiskEvaluation, TrainSnapshot } from '../../shared/types';
import { resolveSafeLocalDynamoEndpoint } from './dynamoClient';
import { createInMemoryRepos } from './inMemoryRepo';
import { resolveBudgetCycleKey, toUtcIso } from './timeUtils';

function sampleJourney(id = 'jrn_test1'): Journey {
  return {
    journeyId: id,
    tokenHash: 'hash_123',
    trainANumber: '12367',
    trainADate: '2026-12-10',
    trainBNumber: '20801',
    trainBDate: '2026-12-10',
    interchangeStation: 'PNBE',
    requiredTransferMinutes: 25,
    profilePreset: 'luggage',
    language: 'en',
    status: 'ACTIVE',
    nextCheckAt: '2026-12-10T16:00:00+05:30',
    alertState: {
      confirmedLevel: 'UNKNOWN',
      pendingCount: 0,
      lastFreshKey: '',
      reminders: 0,
    },
    createdAt: '2026-12-10T15:00:00+05:30',
    updatedAt: '2026-12-10T15:00:00+05:30',
  };
}

const sampleRisk: RiskEvaluation = {
  level: 'WATCH',
  reasons: ['WATCH_BUFFER_TIGHT'],
  dataLabel: 'SIMULATED',
  evaluatedAt: '2026-12-10T16:01:00+05:30',
  stale: false,
};

describe('timeUtils & local endpoint safety', () => {
  it('normalizes mixed timezone timestamps to UTC ISO for DynamoDB ordering', () => {
    expect(toUtcIso('2026-12-10T16:00:00+05:30')).toBe('2026-12-10T10:30:00.000Z');
  });

  it('computes RailRadar budget cycle keys anchored to day 14 (not calendar day 1)', () => {
    expect(resolveBudgetCycleKey('2026-12-10T12:00:00+05:30', 14)).toBe('2026-11-14');
    expect(resolveBudgetCycleKey('2026-12-17T12:00:00+05:30', 14)).toBe('2026-12-14');
    expect(resolveBudgetCycleKey('2027-01-13T23:59:00+05:30', 14)).toBe('2026-12-14');
    expect(resolveBudgetCycleKey('2027-01-14T00:01:00+05:30', 14)).toBe('2027-01-14');
  });

  it('rejects missing or non-local DynamoDB endpoints unless ALLOW_AWS_CLOUD=true', () => {
    expect(() => resolveSafeLocalDynamoEndpoint('')).toThrow(/DYNAMODB_ENDPOINT is required/);
    expect(() => resolveSafeLocalDynamoEndpoint('https://dynamodb.ap-south-1.amazonaws.com')).toThrow(
      /Refusing non-local/
    );
    expect(resolveSafeLocalDynamoEndpoint('http://127.0.0.1:8000')).toBe('http://127.0.0.1:8000');
    expect(resolveSafeLocalDynamoEndpoint('http://dynamodb-practice:8000')).toBe(
      'http://dynamodb-practice:8000'
    );
  });
});

describe('InMemoryRepo Phase 2 contracts', () => {
  it('issues unique lease tokens, blocks same-worker double claims, and rejects expired updates', async () => {
    const repos = createInMemoryRepos();
    await repos.journeys.create(sampleJourney('j1'));

    const token1 = await repos.journeys.claimLease(
      'j1',
      'worker-1',
      '2026-12-10T16:00:00+05:30',
      '2026-12-10T16:01:00+05:30'
    );
    expect(token1).toBeTruthy();

    // Same worker identity cannot double-claim active lease
    const sameWorkerSecond = await repos.journeys.claimLease(
      'j1',
      'worker-1',
      '2026-12-10T16:00:10+05:30',
      '2026-12-10T16:01:10+05:30'
    );
    expect(sameWorkerSecond).toBeNull();

    // Expired lease cannot update even if no other worker has claimed yet
    const expiredUpdate = await repos.journeys.updateAfterEvaluation('j1', {
      leaseToken: token1!,
      nowIso: '2026-12-10T16:01:05+05:30',
      alertState: { confirmedLevel: 'WATCH', pendingCount: 0, lastFreshKey: 'k', reminders: 0 },
      lastRisk: sampleRisk,
      nextCheckAt: '2026-12-10T16:15:00+05:30',
      updatedAt: '2026-12-10T16:01:05+05:30',
    });
    expect(expiredUpdate).toBe(false);

    // New worker claims after expiry and gets a distinct token
    const token2 = await repos.journeys.claimLease(
      'j1',
      'worker-2',
      '2026-12-10T16:01:05+05:30',
      '2026-12-10T16:02:05+05:30'
    );
    expect(token2).toBeTruthy();
    expect(token2).not.toBe(token1);

    // Old worker cannot overwrite new worker's lease
    const staleOverwrite = await repos.journeys.updateAfterEvaluation('j1', {
      leaseToken: token1!,
      nowIso: '2026-12-10T16:01:20+05:30',
      alertState: { confirmedLevel: 'CRITICAL', pendingCount: 0, lastFreshKey: 'k', reminders: 0 },
      lastRisk: sampleRisk,
      nextCheckAt: '2026-12-10T16:10:00+05:30',
      updatedAt: '2026-12-10T16:01:20+05:30',
    });
    expect(staleOverwrite).toBe(false);
  });

  it('isolates LIVE/RECORDED/SIMULATED snapshots and rejects identical/older sourceUpdatedAt', async () => {
    const repos = createInMemoryRepos();
    const baseSnap: TrainSnapshot = {
      trainNumber: '12367',
      startDate: '2026-12-10',
      calls: [],
      sourceUpdatedAt: '2026-12-10T17:00:00+05:30',
      fetchedAt: '2026-12-10T17:01:00+05:30',
      label: 'LIVE',
      source: 'railradar',
    };
    const ttl = Math.floor(Date.now() / 1000) + 3600;

    expect(await repos.snapshots.put(baseSnap, ttl)).toBe(true);
    // Identical sourceUpdatedAt is not stored as fresh
    expect(await repos.snapshots.put(baseSnap, ttl)).toBe(false);
    // Older sourceUpdatedAt is rejected
    expect(
      await repos.snapshots.put(
        { ...baseSnap, sourceUpdatedAt: '2026-12-10T16:55:00+05:30' },
        ttl
      )
    ).toBe(false);

    // SIMULATED snapshot does not overwrite LIVE
    expect(
      await repos.snapshots.put({ ...baseSnap, label: 'SIMULATED', source: 'simulated' }, ttl)
    ).toBe(true);
    expect((await repos.snapshots.get('12367', '2026-12-10', 'LIVE'))?.label).toBe('LIVE');
    expect((await repos.snapshots.get('12367', '2026-12-10', 'SIMULATED'))?.label).toBe(
      'SIMULATED'
    );
  });

  it('enforces budget reserve floor and zero available budget', async () => {
    const repos = createInMemoryRepos();
    const zero = await repos.budget.tryConsume('2026-12-14', 50, 50);
    expect(zero.allowed).toBe(false);
    expect(zero.state.effectiveLimit).toBe(0);

    const ok1 = await repos.budget.tryConsume('2026-12-14', 10, 8);
    const ok2 = await repos.budget.tryConsume('2026-12-14', 10, 8);
    const blocked = await repos.budget.tryConsume('2026-12-14', 10, 8);
    expect(ok1.allowed).toBe(true);
    expect(ok2.allowed).toBe(true);
    expect(blocked.allowed).toBe(false);
    expect(blocked.state.used).toBe(2);
    expect(blocked.state.remaining).toBe(0);
  });
});
