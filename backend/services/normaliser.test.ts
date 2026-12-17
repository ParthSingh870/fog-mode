import { describe, expect, it } from 'vitest';
import { normaliseRailRadarResponse, toIstIso } from './normaliser';

describe('toIstIso', () => {
  it('preserves explicit +05:30 timestamps', () => {
    expect(toIstIso('2026-12-10T17:27:48+05:30')).toBe('2026-12-10T17:27:48+05:30');
  });

  it('converts UTC Z timestamps to +05:30 IST', () => {
    expect(toIstIso('2026-12-10T11:57:48Z')).toBe('2026-12-10T17:27:48+05:30');
  });

  it('throws on invalid ISO timestamps', () => {
    expect(() => toIstIso('not-a-timestamp')).toThrow(/Invalid ISO timestamp/);
  });
});

describe('normaliseRailRadarResponse (synthetic fixtures)', () => {
  it('trims whitespace, tolerates extra fields, and filters non-halt stops', () => {
    const raw = {
      success: true,
      extraRootField: 'ignored',
      data: {
        trainNumber: ' 12367\t',
        trainName: ' VIKRAMSHILA EXP ',
        startDate: ' 2026-12-10 ',
        lastUpdatedAt: '2026-12-10T12:00:00Z',
        route: [
          {
            stationCode: 'pass1',
            isHalt: false,
            scheduledDeparture: '2026-12-10T16:00:00+05:30',
          },
          {
            stationCode: ' pnbe ',
            stationName: 'PATNA JN',
            isHalt: true,
            scheduledArrival: '2026-12-10T16:48:00+05:30',
            predictedArrival: '2026-12-10T17:25:00+05:30',
            scheduledDeparture: '2026-12-10T16:55:00+05:30',
            platform: '4',
            delayArrival: 37,
            provenance: 'predicted',
            unknownStopField: 42,
          },
        ],
      },
    };

    const snap = normaliseRailRadarResponse(raw, {
      label: 'SIMULATED',
      source: 'simulated',
      fetchedAt: '2026-12-10T17:30:00+05:30',
    });

    expect(snap.trainNumber).toBe('12367');
    expect(snap.startDate).toBe('2026-12-10');
    expect(snap.sourceUpdatedAt).toBe('2026-12-10T17:30:00+05:30');
    expect(snap.calls).toHaveLength(1);
    expect(snap.calls[0]?.stationCode).toBe('PNBE');
    expect(snap.calls[0]?.arrival).toEqual({
      at: '2026-12-10T17:25:00+05:30',
      provenance: 'predicted',
    });
    expect(snap.calls[0]?.departure).toEqual({
      at: '2026-12-10T16:55:00+05:30',
      provenance: 'scheduled',
    });
  });

  it('normalises observed two-train synthetic payloads and preserves reportedDelayMinutes', () => {
    const rawA = {
      success: true,
      data: {
        trainNumber: '12367',
        startDate: '2026-12-10',
        lastUpdatedAt: '2026-12-10T17:30:00+05:30',
        route: [
          {
            stationCode: 'PNBE',
            isHalt: true,
            status: 'departed',
            scheduledArrival: '2026-12-10T16:48:00+05:30',
            actualArrival: '2026-12-10T17:28:00+05:30',
            delayArrival: 37,
            provenance: 'observed',
            platform: '4',
          },
        ],
      },
    };
    const rawB = {
      success: true,
      data: {
        trainNumber: '20801',
        startDate: '2026-12-10',
        lastUpdatedAt: '2026-12-10T18:10:00+05:30',
        route: [
          {
            stationCode: 'PNBE',
            isHalt: true,
            status: 'departed',
            scheduledDeparture: '2026-12-10T17:30:00+05:30',
            actualDeparture: '2026-12-10T18:08:00+05:30',
            delayDeparture: 38,
            provenance: 'observed',
            platform: '3',
          },
        ],
      },
    };

    const snapA = normaliseRailRadarResponse(rawA, {
      label: 'SIMULATED',
      source: 'simulated',
      fetchedAt: '2026-12-10T18:10:00+05:30',
    });
    const snapB = normaliseRailRadarResponse(rawB, {
      label: 'SIMULATED',
      source: 'simulated',
      fetchedAt: '2026-12-10T18:10:00+05:30',
    });

    expect(snapA.calls[0]?.arrival).toEqual({
      at: '2026-12-10T17:28:00+05:30',
      provenance: 'observed',
    });
    expect(snapA.calls[0]?.reportedArrivalDelayMinutes).toBe(37);
    expect(snapA.calls[0]?.reportedDelayMinutes).toBe(37);
    expect(snapB.calls[0]?.departure).toEqual({
      at: '2026-12-10T18:08:00+05:30',
      provenance: 'observed',
    });
    expect(snapB.calls[0]?.reportedDepartureDelayMinutes).toBe(38);
  });

  it('preserves separate reportedArrivalDelayMinutes and reportedDepartureDelayMinutes when both exist', () => {
    const raw = {
      success: true,
      data: {
        trainNumber: '20801',
        startDate: '2026-12-10',
        lastUpdatedAt: '2026-12-10T18:10:00+05:30',
        route: [
          {
            stationCode: 'PNBE',
            isHalt: true,
            scheduledArrival: '2026-12-10T17:23:00+05:30',
            actualArrival: '2026-12-10T17:49:35+05:30',
            delayArrival: 25,
            scheduledDeparture: '2026-12-10T17:30:00+05:30',
            actualDeparture: '2026-12-10T18:08:43+05:30',
            delayDeparture: 41,
            provenance: 'observed',
          },
        ],
      },
    };

    const snap = normaliseRailRadarResponse(raw, {
      label: 'SIMULATED',
      source: 'simulated',
      fetchedAt: '2026-12-10T18:10:00+05:30',
    });

    expect(snap.calls[0]?.reportedArrivalDelayMinutes).toBe(25);
    expect(snap.calls[0]?.reportedDepartureDelayMinutes).toBe(41);
  });

  it('rejects responses with success=false', () => {
    expect(() =>
      normaliseRailRadarResponse({
        success: false,
        data: { trainNumber: '12367', startDate: '2026-12-10', route: [] },
      })
    ).toThrow(/success=false/);
  });

  it('keeps sourceUpdatedAt undefined when lastUpdatedAt is missing or invalid (never falls back to fetchedAt) (Fix D)', () => {
    const missing = normaliseRailRadarResponse(
      {
        success: true,
        data: {
          trainNumber: '12367',
          startDate: '2026-12-17',
          route: [],
        },
      },
      { fetchedAt: '2026-12-17T18:00:00+05:30' }
    );
    expect(missing.sourceUpdatedAt).toBeUndefined();
    expect(missing.fetchedAt).toBe('2026-12-17T18:00:00+05:30');

    const invalid = normaliseRailRadarResponse(
      {
        success: true,
        data: {
          trainNumber: '12367',
          startDate: '2026-12-17',
          lastUpdatedAt: 'not-a-timestamp',
          route: [],
        },
      },
      { fetchedAt: '2026-12-17T18:00:00+05:30' }
    );
    expect(invalid.sourceUpdatedAt).toBeUndefined();
  });
});
