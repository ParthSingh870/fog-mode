import { describe, expect, it } from 'vitest';
import {
  normaliseTrainsBetweenResponse,
  TrainsBetweenEnvelopeError,
} from './trainsBetweenNormaliser';

const NOW_ISO = '2026-12-18T17:00:00+05:30';

describe('trainsBetweenNormaliser', () => {
  it('normalises departed, at-station, upcoming (predicted & scheduled), not-running, cancelled, and unknown statuses accurately', () => {
    const payload = {
      success: true,
      data: {
        from: { code: 'PNBE' },
        to: { code: 'NDLS' },
        trains: [
          // 1. departed
          {
            train: { number: '12301', name: 'Howrah Rajdhani' },
            from: { code: 'PNBE', departure: '16:30', day: 1, sequence: 5 },
            to: { code: 'NDLS', arrival: '04:55', day: 2, sequence: 12 },
            live: {
              type: 'departed',
              startDate: '2026-12-18',
              departedAt: '2026-12-18T16:40:00+05:30',
            },
          },
          // 2. at-station with predicted departure across midnight
          {
            train: { number: '12309', name: 'Rajdhani Exp' },
            from: { code: 'PNBE', departure: '23:50', day: 1, sequence: 1 },
            to: { code: 'NDLS', arrival: '11:30', day: 2, sequence: 8 },
            live: {
              type: 'at-station',
              startDate: '2026-12-18',
              expectedDepartureTime: '2026-12-19T00:25:00+05:30',
            },
          },
          // 3. upcoming with predicted departure
          {
            train: { number: '22405', name: 'Garib Rath' },
            from: { code: 'PNBE', departure: '18:00', day: 2, sequence: 4 },
            to: { code: 'NDLS', arrival: '07:10', day: 3, sequence: 15 },
            live: {
              type: 'upcoming',
              startDate: '2026-12-17',
              expectedDepartureTime: '2026-12-18T18:45:00+05:30',
              expectedArrivalTime: '2026-12-18T18:35:00+05:30',
            },
          },
          // 4. upcoming with NO expectedDepartureTime (consistent scheduled departure, arrival < schedDep)
          {
            train: { number: '12393', name: 'Sampoorna Kranti' },
            from: { code: 'PNBE', departure: '19:25', day: 1, sequence: 2 },
            to: { code: 'NDLS', arrival: '07:55', day: 2, sequence: 9 },
            live: {
              type: 'upcoming',
              startDate: '2026-12-18',
              expectedArrivalTime: '2026-12-18T19:15:00+05:30',
            },
          },
          // 5. not-running (excluded conservatively without cancelled=true)
          {
            train: { number: '15483', name: 'Mahananda' },
            from: { code: 'PNBE', departure: '20:00', day: 1, sequence: 3 },
            to: { code: 'NDLS', arrival: '12:00', day: 2, sequence: 20 },
            live: { type: 'not-running', startDate: '2026-12-18' },
          },
          // 6. explicit cancelled
          {
            train: { number: '14055', name: 'Brahmaputra' },
            from: { code: 'PNBE', departure: '21:10', day: 1, sequence: 7 },
            to: { code: 'NDLS', arrival: '14:00', day: 2, sequence: 25 },
            live: { type: 'cancelled', startDate: '2026-12-18', cancelled: true },
          },
          // 7. unknown live type -> omitted conservatively
          {
            train: { number: '19999', name: ' Mystery Exp' },
            from: { code: 'PNBE', departure: '22:00', day: 1, sequence: 2 },
            to: { code: 'NDLS', arrival: '10:00', day: 2, sequence: 10 },
            live: { type: 'some-unrecognized-status' },
          },
        ],
      },
    };

    const { candidates, stats } = normaliseTrainsBetweenResponse(payload, {
      fromStation: 'PNBE',
      toStation: 'NDLS',
      boardingDate: '2026-12-18',
      nowIso: NOW_ISO,
    });

    expect(stats.rawTrainCount).toBe(7);
    expect(stats.departedCount).toBe(1);
    expect(stats.notRunningCount).toBe(1);
    expect(stats.cancelledCount).toBe(1);
    expect(stats.unknownStatusCount).toBe(1);
    expect(candidates).toHaveLength(5);

    const tDeparted = candidates.find((c) => c.trainNumber === '12301')!;
    expect(tDeparted.departed).toBe(true);
    expect(tDeparted.departureProvenance).toBe('observed');

    const tAtStation = candidates.find((c) => c.trainNumber === '12309')!;
    expect(tAtStation.departureAt).toBe('2026-12-19T00:25:00+05:30');
    expect(tAtStation.boardingDate).toBe('2026-12-19'); // rolled over midnight IST
    expect(tAtStation.departureProvenance).toBe('predicted');
    expect(tAtStation.arrivalAtDestination).toBe('2026-12-19T11:30:00+05:30');
    expect(tAtStation.arrivalProvenance).toBe('scheduled');

    const tUpcomingPred = candidates.find((c) => c.trainNumber === '22405')!;
    expect(tUpcomingPred.departureAt).toBe('2026-12-18T18:45:00+05:30');
    expect(tUpcomingPred.departureProvenance).toBe('predicted');
    // Multi-day route (from.day=2, to.day=3) adds (to.day - from.day)=1 day to boardingDate
    expect(tUpcomingPred.arrivalAtDestination).toBe('2026-12-19T07:10:00+05:30');
    expect(tUpcomingPred.arrivalProvenance).toBe('scheduled');

    const tUpcomingSched = candidates.find((c) => c.trainNumber === '12393')!;
    expect(tUpcomingSched.departureAt).toBe('2026-12-18T19:25:00+05:30');
    expect(tUpcomingSched.departureProvenance).toBe('scheduled');

    const tNotRunning = candidates.find((c) => c.trainNumber === '15483');
    expect(tNotRunning).toBeUndefined();

    const tCancelled = candidates.find((c) => c.trainNumber === '14055')!;
    expect(tCancelled.cancelled).toBe(true);
  });

  it('never maps expectedArrivalTime to departureAt and drops overdue/timing-contradictory upcoming and at-station rows', () => {
    const payload = {
      success: true,
      data: {
        from: 'PNBE',
        to: 'NDLS',
        trains: [
          // Upcoming with delayed arrival AFTER scheduled departure and NO expectedDepartureTime
          {
            train: { number: '11111', name: 'Delayed Arrival Only' },
            from: { code: 'PNBE', departure: '18:00', day: 1, sequence: 1 },
            to: { code: 'NDLS', arrival: '06:00', day: 2, sequence: 5 },
            live: {
              type: 'upcoming',
              startDate: '2026-12-18',
              expectedArrivalTime: '2026-12-18T18:20:00+05:30',
            },
          },
          // At-station with predicted departure <= now (overdue)
          {
            train: { number: '22222', name: 'Overdue At Station' },
            from: { code: 'PNBE', departure: '16:40', day: 1, sequence: 1 },
            to: { code: 'NDLS', arrival: '05:00', day: 2, sequence: 5 },
            live: {
              type: 'at-station',
              startDate: '2026-12-18',
              expectedDepartureTime: '2026-12-18T16:55:00+05:30',
            },
          },
          // Upcoming with scheduled departure <= now and no predicted time
          {
            train: { number: '33333', name: 'Overdue Upcoming' },
            from: { code: 'PNBE', departure: '16:50', day: 1, sequence: 1 },
            to: { code: 'NDLS', arrival: '05:00', day: 2, sequence: 5 },
            live: {
              type: 'upcoming',
              startDate: '2026-12-18',
            },
          },
        ],
      },
    };

    const { candidates, stats } = normaliseTrainsBetweenResponse(payload, {
      fromStation: 'PNBE',
      toStation: 'NDLS',
      boardingDate: '2026-12-18',
      nowIso: NOW_ISO,
    });

    expect(candidates).toHaveLength(0);
    expect(stats.timingUnavailableCount).toBe(3);
  });

  it('handles year rollover and leap day (2028-02-29) correctly when calculating day-offset arrival', () => {
    const payloadDec31 = {
      success: true,
      data: {
        from: 'PNBE',
        to: 'NDLS',
        trains: [
          {
            train: { number: '12391', name: 'Shramjeevi' },
            from: { code: 'PNBE', departure: '22:00', day: 1, sequence: 1 },
            to: { code: 'NDLS', arrival: '09:15', day: 2, sequence: 9 },
            live: { type: 'upcoming', startDate: '2026-12-31' },
          },
        ],
      },
    };
    const decRes = normaliseTrainsBetweenResponse(payloadDec31, {
      fromStation: 'PNBE',
      toStation: 'NDLS',
      boardingDate: '2026-12-31',
      nowIso: '2026-12-31T20:00:00+05:30',
    });
    expect(decRes.candidates[0]!.arrivalAtDestination).toBe('2027-01-01T09:15:00+05:30');

    const payloadLeap = {
      success: true,
      data: {
        from: 'PNBE',
        to: 'NDLS',
        trains: [
          {
            train: { number: '12392', name: 'Leap Exp' },
            from: { code: 'PNBE', departure: '23:00', day: 1, sequence: 1 },
            to: { code: 'NDLS', arrival: '08:00', day: 2, sequence: 8 },
            live: { type: 'upcoming', startDate: '2028-02-28' },
          },
        ],
      },
    };
    const leapRes = normaliseTrainsBetweenResponse(payloadLeap, {
      fromStation: 'PNBE',
      toStation: 'NDLS',
      boardingDate: '2028-02-28',
      nowIso: '2028-02-28T20:00:00+05:30',
    });
    expect(leapRes.candidates[0]!.arrivalAtDestination).toBe('2028-02-29T08:00:00+05:30');
  });

  it('rejects invalid startDate, mismatched station codes, bad sequence order, future departedAt skew, and throws on all-invalid payloads', () => {
    // Route mismatch in envelope
    expect(() =>
      normaliseTrainsBetweenResponse(
        { success: true, data: { from: 'HWH', to: 'NDLS', trains: [] } },
        { fromStation: 'PNBE', toStation: 'NDLS', boardingDate: '2026-12-18', nowIso: NOW_ISO }
      )
    ).toThrow(TrainsBetweenEnvelopeError);

    // Non-leap Feb 29 rejected
    expect(() =>
      normaliseTrainsBetweenResponse(
        { success: true, data: { trains: [] } },
        { fromStation: 'PNBE', toStation: 'NDLS', boardingDate: '2026-02-29', nowIso: NOW_ISO }
      )
    ).toThrow(TrainsBetweenEnvelopeError);

    // Valid partial vs all invalid rows
    expect(() =>
      normaliseTrainsBetweenResponse(
        {
          success: true,
          data: {
            trains: [
              // bad sequence order
              {
                train: { number: '10001' },
                from: { code: 'PNBE', departure: '18:00', day: 1, sequence: 5 },
                to: { code: 'NDLS', arrival: '06:00', day: 2, sequence: 4 },
                live: { type: 'upcoming', startDate: '2026-12-18' },
              },
              // impossible future live.startDate (> boardingDate)
              {
                train: { number: '10002' },
                from: { code: 'PNBE', departure: '18:00', day: 1, sequence: 1 },
                to: { code: 'NDLS', arrival: '06:00', day: 2, sequence: 5 },
                live: { type: 'upcoming', startDate: '2026-12-20' },
              },
              // impossible future departedAt (+30 min)
              {
                train: { number: '10003' },
                from: { code: 'PNBE', departure: '18:00', day: 1, sequence: 1 },
                to: { code: 'NDLS', arrival: '06:00', day: 2, sequence: 5 },
                live: {
                  type: 'departed',
                  startDate: '2026-12-18',
                  departedAt: '2026-12-18T17:30:00+05:30',
                },
              },
            ],
          },
        },
        { fromStation: 'PNBE', toStation: 'NDLS', boardingDate: '2026-12-18', nowIso: NOW_ISO }
      )
    ).toThrow(TrainsBetweenEnvelopeError);
  });
});
