import { describe, expect, it } from 'vitest';
import type { TrainSnapshot } from '../../shared/types';
import { InMemorySnapshotRepo } from './inMemoryRepo';
import { SnapshotCoordinator } from '../services/snapshotProviders';

function makeLiveSnap(
  sourceUpdatedAt: string | undefined,
  fetchedAt = '2026-12-17T18:00:00+05:30',
  trainName = 'Shramjeevi'
): TrainSnapshot {
  return {
    trainNumber: '12391',
    trainName,
    startDate: '2026-12-17',
    calls: [
      {
        stationCode: 'PNBE',
        arrival: { at: '2026-12-17T17:50:00+05:30', provenance: 'observed' },
      },
    ],
    sourceUpdatedAt,
    fetchedAt,
    label: 'LIVE',
    source: 'railradar',
  };
}

describe('SnapshotRepo monotonicity, future timestamp recovery & equal-TTL parity (Fixes 4 & 7)', () => {
  const nowIso = '2026-12-17T18:00:00+05:30';
  const nowEpoch = Math.floor(Date.parse(nowIso) / 1000);

  it('rejects unreasonable future LIVE sourceUpdatedAt, validates clock skew boundary, and preserves older/newer order', async () => {
    const repo = new InMemorySnapshotRepo();

    // 1. Missing sourceUpdatedAt rejected
    expect(await repo.put(makeLiveSnap(undefined), nowEpoch + 300, nowEpoch)).toBe(false);

    // 2. Clock skew boundary: +1m59s allowed, +2m01s & +5h rejected
    expect(
      await repo.put(makeLiveSnap('2026-12-17T18:01:59+05:30'), nowEpoch + 300, nowEpoch)
    ).toBe(true);
    expect(
      await repo.put(makeLiveSnap('2026-12-17T18:02:01+05:30'), nowEpoch + 300, nowEpoch)
    ).toBe(false);
    expect(
      await repo.put(makeLiveSnap('2026-12-17T23:00:00+05:30'), nowEpoch + 300, nowEpoch)
    ).toBe(false);

    // Valid cached 18:01:59 remains intact and cannot be overwritten by older 17:55:00
    expect(
      await repo.put(makeLiveSnap('2026-12-17T17:55:00+05:30'), nowEpoch + 300, nowEpoch)
    ).toBe(false);
    const got = await repo.get('12391', '2026-12-17', 'LIVE', nowEpoch);
    expect(got?.sourceUpdatedAt).toBe('2026-12-17T18:01:59+05:30');
  });

  it('preserves stored payload & original fetchedAt on equal expired sourceUpdatedAt refresh (Fix 7 parity)', async () => {
    const repo = new InMemorySnapshotRepo();
    const original = makeLiveSnap(
      '2026-12-17T17:58:00+05:30',
      '2026-12-17T17:58:05+05:30',
      'OriginalTrustedPayload'
    );
    expect(await repo.put(original, nowEpoch + 60, nowEpoch)).toBe(true);

    // Unexpired equal timestamp rejected
    expect(
      await repo.put(
        makeLiveSnap('2026-12-17T17:58:00+05:30', '2026-12-17T17:59:00+05:30', 'AlteredPayload'),
        nowEpoch + 360,
        nowEpoch + 30
      )
    ).toBe(false);

    // Expired TTL + equal timestamp + altered payload via SnapshotCoordinator:
    // MUST refresh TTL while keeping OriginalTrustedPayload and fetchedAt=17:58:05!
    const alteredProvider = {
      label: 'LIVE' as const,
      name: 'altered-equal',
      async getSnapshot() {
        return makeLiveSnap(
          '2026-12-17T17:58:00+05:30',
          '2026-12-17T18:05:00+05:30',
          'AlteredPayload'
        );
      },
    };
    const coord = new SnapshotCoordinator(repo, alteredProvider, 300);
    const res = await coord.getOrFetch({
      trainNumber: '12391',
      startDate: '2026-12-17',
      nowIso: '2026-12-17T18:05:00+05:30',
    });

    expect(res.snapshot?.trainName).toBe('OriginalTrustedPayload');
    expect(res.snapshot?.fetchedAt).toBe('2026-12-17T17:58:05+05:30');
    // Verify TTL actually refreshed for subsequent reads at 18:06
    const afterRefresh = await repo.get('12391', '2026-12-17', 'LIVE', nowEpoch + 360);
    expect(afterRefresh?.trainName).toBe('OriginalTrustedPayload');
  });

  it('recovers cleanly from a pre-existing poisoned future cache entry without destructive table reset (Fix 4)', async () => {
    const repo = new InMemorySnapshotRepo();
    // Inject pre-existing poisoned future record (23:00 when now is 18:00) using a skewed put clock
    const poisonedEpoch = Math.floor(Date.parse('2026-12-17T23:00:00+05:30') / 1000);
    await repo.put(makeLiveSnap('2026-12-17T23:00:00+05:30'), poisonedEpoch + 3600, poisonedEpoch);

    // At 18:05:00, SnapshotCoordinator must ignore poisoned 23:00 cache entry, fetch legitimate 18:05:00,
    // overwrite poisoned cache entry, and return trustworthy 18:05:00 snapshot!
    const recoveryProvider = {
      label: 'LIVE' as const,
      name: 'legit-recovery',
      async getSnapshot() {
        return makeLiveSnap(
          '2026-12-17T18:05:00+05:30',
          '2026-12-17T18:05:05+05:30',
          'RecoveredLegit'
        );
      },
    };
    const coord = new SnapshotCoordinator(repo, recoveryProvider, 300);
    const recovered = await coord.getOrFetch({
      trainNumber: '12391',
      startDate: '2026-12-17',
      nowIso: '2026-12-17T18:05:05+05:30',
    });
    expect(recovered.origin).toBe('provider');
    expect(recovered.snapshot?.sourceUpdatedAt).toBe('2026-12-17T18:05:00+05:30');
    expect(recovered.snapshot?.trainName).toBe('RecoveredLegit');

    // Subsequent 18:04 older write cannot overwrite the recovered 18:05 record!
    expect(
      await repo.put(
        makeLiveSnap('2026-12-17T18:04:00+05:30'),
        nowEpoch + 600,
        nowEpoch + 305
      )
    ).toBe(false);
  });
});
