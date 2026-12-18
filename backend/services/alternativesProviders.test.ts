import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { TrainSnapshot } from '../../shared/types';
import {
  AlternativesUpstreamError,
  RecordedAlternativesProvider,
  SimulatedAlternativesProvider,
  createDefaultAlternativesProviders,
} from './alternativesProviders';

describe('backend/services/alternativesProviders', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeTempDir(): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'fogmode-alt-prov-'));
    tempDirs.push(dir);
    return dir;
  }

  it('SimulatedAlternativesProvider is deterministic, uses SIM-prefixed fake trains, and executes 0 upstream requests', async () => {
    const provider = new SimulatedAlternativesProvider();
    const res1 = await provider.fetchCandidates({
      fromStation: 'pnbe',
      toStation: 'ndls',
      boardingDate: '2026-12-18',
      nowIso: '2026-12-18T16:00:00+05:30',
    });
    const res2 = await provider.fetchCandidates({
      fromStation: 'PNBE',
      toStation: 'NDLS',
      boardingDate: '2026-12-18',
      nowIso: '2026-12-18T16:00:00+05:30',
    });

    expect(res1).toEqual(res2);
    expect(res1.upstreamRequests).toBe(0);
    expect(res1.candidates).toHaveLength(8);
    expect(res1.candidates.every((c) => /^993\d{2}$/.test(c.trainNumber))).toBe(true);
    expect(res1.candidates.every((c) => c.trainName?.startsWith('SIM'))).toBe(true);
    expect(res1.candidates.find((c) => c.trainNumber === '99306')?.cancelled).toBe(true);
    expect(res1.candidates.find((c) => c.trainNumber === '99307')?.departed).toBe(true);
  });

  it('handles D+1 pure UTC calendar rollover across month-end and year-end boundaries', async () => {
    const provider = new SimulatedAlternativesProvider();
    const febEnd = await provider.fetchCandidates({
      fromStation: 'PNBE',
      toStation: 'NDLS',
      boardingDate: '2026-02-28',
      nowIso: '2026-02-28T16:00:00+05:30',
    });
    const decEnd = await provider.fetchCandidates({
      fromStation: 'PNBE',
      toStation: 'NDLS',
      boardingDate: '2026-12-31',
      nowIso: '2026-12-31T16:00:00+05:30',
    });

    expect(febEnd.candidates.find((c) => c.trainNumber === '99308')?.departureAt).toBe(
      '2026-03-01T00:20:00+05:30'
    );
    expect(decEnd.candidates.find((c) => c.trainNumber === '99308')?.departureAt).toBe(
      '2027-01-01T00:20:00+05:30'
    );
    expect(decEnd.candidates.find((c) => c.trainNumber === '99302')?.arrivalAtDestination).toBe(
      '2027-01-01T00:30:00+05:30'
    );
  });

  it('rejects invalid station codes before destination checks and rejects unsupported routes honestly', async () => {
    const provider = new SimulatedAlternativesProvider();
    await expect(
      provider.fetchCandidates({
        fromStation: 'bad\tcode',
        toStation: 'NDLS',
        boardingDate: '2026-12-18',
        nowIso: '2026-12-18T16:00:00+05:30',
      })
    ).rejects.toMatchObject({ reasonCode: 'INVALID_STATION_CODE' });

    await expect(
      provider.fetchCandidates({
        fromStation: 'PNBE',
        toStation: 'HWH',
        boardingDate: '2026-12-18',
        nowIso: '2026-12-18T16:00:00+05:30',
      })
    ).rejects.toBeInstanceOf(AlternativesUpstreamError);
  });

  it('anchors dev simulated schedules to creation clock once without sliding when nowIso advances', async () => {
    const provider = new SimulatedAlternativesProvider({
      anchorBaseIso: '2026-12-18T23:30:00+05:30',
    });
    const read1 = await provider.fetchCandidates({
      fromStation: 'PNBE',
      toStation: 'NDLS',
      boardingDate: '2026-12-19',
      nowIso: '2026-12-19T01:00:00+05:30',
    });
    const read2 = await provider.fetchCandidates({
      fromStation: 'PNBE',
      toStation: 'NDLS',
      boardingDate: '2026-12-19',
      nowIso: '2026-12-19T01:45:00+05:30',
    });

    expect(read1.candidates.map((c) => c.departureAt)).toEqual(
      read2.candidates.map((c) => c.departureAt)
    );
    expect(read1.candidates.find((c) => c.trainNumber === '99301')?.departureAt).toBe(
      '2026-12-19T02:05:00+05:30'
    );
  });

  it('RecordedAlternativesProvider loads valid synthetic snapshots, validates station order & identity, and rejects missing manifest or traversal', async () => {
    const dir = makeTempDir();
    const manifestPath = path.join(dir, 'alternatives-recorded.json');
    writeFileSync(
      manifestPath,
      JSON.stringify({
        routes: [
          {
            from: 'PNBE',
            to: 'NDLS',
            date: '2026-12-10',
            trains: [
              { trainNumber: '99101', startDate: '2026-12-10' },
              { trainNumber: '99102', startDate: '2026-12-10' }, // reversed station order -> dropped
            ],
          },
        ],
      })
    );

    const fakeSnaps: Record<string, TrainSnapshot> = {
      '99101_2026-12-10': {
        trainNumber: '99101',
        trainName: 'SYN RECORDED EXPRESS',
        startDate: '2026-12-10',
        sourceUpdatedAt: '2026-12-10T18:10:00+05:30',
        fetchedAt: '2026-12-10T18:10:00+05:30',
        label: 'RECORDED',
        source: 'recorded',
        calls: [
          {
            stationCode: 'PNBE',
            departure: { at: '2026-12-10T19:30:00+05:30', provenance: 'observed' },
          },
          {
            stationCode: 'NDLS',
            arrival: { at: '2026-12-11T07:30:00+05:30', provenance: 'observed' },
          },
        ],
      },
      '99102_2026-12-10': {
        trainNumber: '99102',
        startDate: '2026-12-10',
        sourceUpdatedAt: '2026-12-10T18:10:00+05:30',
        fetchedAt: '2026-12-10T18:10:00+05:30',
        label: 'RECORDED',
        source: 'recorded',
        calls: [
          {
            stationCode: 'NDLS',
            arrival: { at: '2026-12-10T18:00:00+05:30', provenance: 'observed' },
          },
          {
            stationCode: 'PNBE',
            departure: { at: '2026-12-11T06:00:00+05:30', provenance: 'observed' },
          },
        ],
      },
    };

    const provider = new RecordedAlternativesProvider({
      samplesDir: dir,
      manifestPath,
      allowLocalRecordedFallback: true,
      loadSnapshot: (t, d) => fakeSnaps[`${t}_${d}`] ?? null,
    });

    const out = await provider.fetchCandidates({
      fromStation: 'PNBE',
      toStation: 'NDLS',
      boardingDate: '2026-12-10',
      nowIso: '2026-12-10T17:27:48+05:30',
    });
    expect(out.upstreamRequests).toBe(0);
    expect(out.candidates).toHaveLength(1);
    expect(out.candidates[0]!.trainNumber).toBe('99101');
    expect(out.candidates[0]!.arrivalAtDestination).toBe('2026-12-11T07:30:00+05:30');

    // Missing manifest yields typed unavailable error (not empty OK)
    const missingProvider = new RecordedAlternativesProvider({
      samplesDir: dir,
      manifestPath: path.join(dir, 'missing.json'),
      allowLocalRecordedFallback: true,
    });
    await expect(
      missingProvider.fetchCandidates({
        fromStation: 'PNBE',
        toStation: 'NDLS',
        boardingDate: '2026-12-10',
        nowIso: '2026-12-10T17:27:48+05:30',
      })
    ).rejects.toMatchObject({ reasonCode: 'RECORDED_MANIFEST_MISSING' });
  });

  it('forbids recorded alternatives in prod or when allowLocalRecordedFallback is false, and prod factory returns no SIMULATED/RECORDED providers', async () => {
    expect(
      createDefaultAlternativesProviders({ profile: 'prod', allowLocalRecordedFallback: true })
    ).toEqual({});
    expect(
      Object.keys(createDefaultAlternativesProviders({ profile: 'demo', allowLocalRecordedFallback: false }))
    ).toEqual(['SIMULATED']);

    const disabledRecorded = new RecordedAlternativesProvider({
      allowLocalRecordedFallback: false,
      profile: 'demo',
    });
    await expect(
      disabledRecorded.fetchCandidates({
        fromStation: 'PNBE',
        toStation: 'NDLS',
        boardingDate: '2026-12-10',
        nowIso: '2026-12-10T17:27:48+05:30',
      })
    ).rejects.toMatchObject({ reasonCode: 'RECORDED_FALLBACK_DISABLED' });
  });

  it('RecordedAlternativesProvider rejects path traversal train references in manifest', async () => {
    const dir = makeTempDir();
    const manifestPath = path.join(dir, 'alternatives-recorded.json');
    writeFileSync(
      manifestPath,
      JSON.stringify({
        routes: [
          {
            from: 'PNBE',
            to: 'NDLS',
            date: '2026-12-10',
            trains: [{ trainNumber: '../secret', startDate: '2026-12-10' }],
          },
        ],
      })
    );
    const provider = new RecordedAlternativesProvider({
      samplesDir: dir,
      manifestPath,
      allowLocalRecordedFallback: true,
    });
    await expect(
      provider.fetchCandidates({
        fromStation: 'PNBE',
        toStation: 'NDLS',
        boardingDate: '2026-12-10',
        nowIso: '2026-12-10T17:27:48+05:30',
      })
    ).rejects.toMatchObject({ reasonCode: 'RECORDED_MANIFEST_INVALID' });
  });

  it('RecordedAlternativesProvider validates startDate, label, trainNumber, station order, cancellation, intermediate termination, and destination termination', async () => {
    const dir = makeTempDir();
    const manifestPath = path.join(dir, 'alternatives-recorded.json');
    writeFileSync(
      manifestPath,
      JSON.stringify({
        routes: [
          {
            from: 'PNBE',
            to: 'NDLS',
            date: '2026-12-10',
            trains: [{ trainNumber: '99109', startDate: '2026-12-10' }],
          },
        ],
      })
    );

    const makeBaseSnap = (overrides: Partial<TrainSnapshot> = {}): TrainSnapshot => ({
      trainNumber: '99109',
      trainName: 'SYN RECORDED TEJAS',
      startDate: '2026-12-10',
      sourceUpdatedAt: '2026-12-10T18:10:00+05:30',
      fetchedAt: '2026-12-10T18:10:00+05:30',
      label: 'RECORDED',
      source: 'recorded',
      calls: [
        {
          stationCode: 'PNBE',
          departure: { at: '2026-12-10T19:37:50+05:30', provenance: 'observed' },
        },
        {
          stationCode: 'DDU',
          arrival: { at: '2026-12-10T22:00:00+05:30', provenance: 'observed' },
        },
        {
          stationCode: 'NDLS',
          arrival: { at: '2026-12-11T07:40:00+05:30', provenance: 'observed' },
          terminated: true, // legitimate termination AT destination must still be usable
        },
      ],
      ...overrides,
    });

    const runWithSnap = async (snap: TrainSnapshot) =>
      new RecordedAlternativesProvider({
        samplesDir: dir,
        manifestPath,
        allowLocalRecordedFallback: true,
        loadSnapshot: () => snap,
      }).fetchCandidates({
        fromStation: 'PNBE',
        toStation: 'NDLS',
        boardingDate: '2026-12-10',
        nowIso: '2026-12-10T17:27:48+05:30',
      });

    // 1. Correct startDate + legitimate termination AT destination succeeds cleanly
    const okRes = await runWithSnap(makeBaseSnap());
    expect(okRes.candidates).toHaveLength(1);
    expect(okRes.candidates[0]!.cancelled).toBeUndefined();

    // 2. Wrong startDate -> throws RECORDED_SAMPLE_INVALID (never empty NO_TRAINS_FOUND)
    await expect(runWithSnap(makeBaseSnap({ startDate: '2026-12-09' }))).rejects.toMatchObject({
      reasonCode: 'RECORDED_SAMPLE_INVALID',
    });

    // 3. Incorrect label -> throws RECORDED_SAMPLE_INVALID
    await expect(runWithSnap(makeBaseSnap({ label: 'LIVE' }))).rejects.toMatchObject({
      reasonCode: 'RECORDED_SAMPLE_INVALID',
    });

    // 4. Incorrect trainNumber -> throws RECORDED_SAMPLE_INVALID
    await expect(runWithSnap(makeBaseSnap({ trainNumber: '99999' }))).rejects.toMatchObject({
      reasonCode: 'RECORDED_SAMPLE_INVALID',
    });

    // 5. Destination before interchange -> throws RECORDED_SAMPLE_INVALID
    await expect(
      runWithSnap(
        makeBaseSnap({
          calls: [
            { stationCode: 'NDLS', arrival: { at: '2026-12-10T12:00:00+05:30', provenance: 'observed' } },
            { stationCode: 'PNBE', departure: { at: '2026-12-10T19:37:50+05:30', provenance: 'observed' } },
          ],
        })
      )
    ).rejects.toMatchObject({ reasonCode: 'RECORDED_SAMPLE_INVALID' });

    // 6. Missing destination -> throws RECORDED_SAMPLE_INVALID
    await expect(
      runWithSnap(
        makeBaseSnap({
          calls: [
            { stationCode: 'PNBE', departure: { at: '2026-12-10T19:37:50+05:30', provenance: 'observed' } },
          ],
        })
      )
    ).rejects.toMatchObject({ reasonCode: 'RECORDED_SAMPLE_INVALID' });

    // 7. Cancellation at interchange -> marked cancelled: true (never recommended)
    const cancelRes = await runWithSnap(
      makeBaseSnap({
        calls: [
          {
            stationCode: 'PNBE',
            departure: { at: '2026-12-10T19:37:50+05:30', provenance: 'observed' },
            cancelled: true,
          },
          {
            stationCode: 'NDLS',
            arrival: { at: '2026-12-11T07:40:00+05:30', provenance: 'observed' },
          },
        ],
      })
    );
    expect(cancelRes.candidates[0]!.cancelled).toBe(true);

    // 8. Termination before destination (at intermediate DDU) -> marked cancelled: true (never recommended)
    const earlyTermRes = await runWithSnap(
      makeBaseSnap({
        calls: [
          {
            stationCode: 'PNBE',
            departure: { at: '2026-12-10T19:37:50+05:30', provenance: 'observed' },
          },
          {
            stationCode: 'DDU',
            arrival: { at: '2026-12-10T22:00:00+05:30', provenance: 'observed' },
            terminated: true,
          },
          {
            stationCode: 'NDLS',
            arrival: { at: '2026-12-11T07:40:00+05:30', provenance: 'observed' },
          },
        ],
      })
    );
    expect(earlyTermRes.candidates[0]!.cancelled).toBe(true);
  });
});
