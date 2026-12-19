import { describe, expect, it } from 'vitest';
import type { DataLabel, Provenance, StationCall, TrainSnapshot } from '../types';
import { evaluate, evaluateNaiveAOnly } from './evaluate';
import { decide } from './policy';
import { buildExplanation, buildPolicyNotificationText, formatTelegramAlertText } from './messages';
import type { AlertState } from '../types';

function makeSnapshot(params: {
  trainNumber: string;
  startDate?: string;
  stationCode?: string;
  scheduledArrival?: string;
  scheduledDeparture?: string;
  arrivalAt?: string;
  arrivalProvenance?: Provenance;
  departureAt?: string;
  departureProvenance?: Provenance;
  platform?: string;
  scheduledPlatform?: string;
  reportedDelayMinutes?: number;
  cancelled?: boolean;
  terminated?: boolean;
  sourceUpdatedAt?: string;
  label?: DataLabel;
}): TrainSnapshot {
  const call: StationCall = {
    stationCode: params.stationCode ?? 'PNBE',
    scheduledArrival: params.scheduledArrival,
    scheduledDeparture: params.scheduledDeparture,
    arrival: params.arrivalAt
      ? { at: params.arrivalAt, provenance: params.arrivalProvenance ?? 'observed' }
      : undefined,
    departure: params.departureAt
      ? { at: params.departureAt, provenance: params.departureProvenance ?? 'observed' }
      : undefined,
    platform: params.platform,
    scheduledPlatform: params.scheduledPlatform,
    reportedDelayMinutes: params.reportedDelayMinutes,
    cancelled: params.cancelled,
    terminated: params.terminated,
  };

  return {
    trainNumber: params.trainNumber,
    startDate: params.startDate ?? '2026-12-10',
    calls: [call],
    sourceUpdatedAt: params.sourceUpdatedAt ?? '2026-12-10T17:20:00+05:30',
    fetchedAt: '2026-12-10T17:20:05+05:30',
    label: params.label ?? 'SIMULATED',
    source: 'simulated',
  };
}

describe('shared/engine evaluate()', () => {
  const now = '2026-12-10T17:25:00+05:30';

  it('classifies exact boundary pessimisticMargin === 30 as SAFE', () => {
    // A arrives 17:00:00 (observed), B departs 17:55:00 (observed), req 25 -> margin 30, buffer 0
    const trainA = makeSnapshot({
      trainNumber: '12367',
      arrivalAt: '2026-12-10T17:00:00+05:30',
      arrivalProvenance: 'observed',
    });
    const trainB = makeSnapshot({
      trainNumber: '20801',
      departureAt: '2026-12-10T17:55:00+05:30',
      departureProvenance: 'observed',
    });
    const res = evaluate({
      trainA,
      trainB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now: '2026-12-10T17:25:00+05:30',
      mode: 'retrospective',
    });
    expect(res.pessimisticMarginMinutes).toBe(30);
    expect(res.level).toBe('SAFE');
  });

  it('does not round 29m59s up to 30m: classifies 1s below SAFE as WATCH', () => {
    const trainA = makeSnapshot({
      trainNumber: '12367',
      arrivalAt: '2026-12-10T17:00:01+05:30',
      arrivalProvenance: 'observed',
    });
    const trainB = makeSnapshot({
      trainNumber: '20801',
      departureAt: '2026-12-10T17:55:00+05:30',
      departureProvenance: 'observed',
    });
    const res = evaluate({
      trainA,
      trainB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now,
      mode: 'retrospective',
    });
    expect(res.pessimisticMarginMinutes).toBeCloseTo(29 + 59 / 60, 6);
    expect(res.level).toBe('WATCH');
  });

  it('classifies exact boundary pessimisticMargin === 10 as WATCH', () => {
    const trainA = makeSnapshot({
      trainNumber: '12367',
      arrivalAt: '2026-12-10T17:00:00+05:30',
      arrivalProvenance: 'observed',
    });
    const trainB = makeSnapshot({
      trainNumber: '20801',
      departureAt: '2026-12-10T17:35:00+05:30',
      departureProvenance: 'observed',
    });
    const res = evaluate({
      trainA,
      trainB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now,
      mode: 'retrospective',
    });
    expect(res.pessimisticMarginMinutes).toBe(10);
    expect(res.level).toBe('WATCH');
  });

  it('does not round 9m59s up to 10m: classifies 1s below WATCH as AT_RISK', () => {
    const trainA = makeSnapshot({
      trainNumber: '12367',
      arrivalAt: '2026-12-10T17:00:01+05:30',
      arrivalProvenance: 'observed',
    });
    const trainB = makeSnapshot({
      trainNumber: '20801',
      departureAt: '2026-12-10T17:35:00+05:30',
      departureProvenance: 'observed',
    });
    const res = evaluate({
      trainA,
      trainB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now,
      mode: 'retrospective',
    });
    expect(res.level).toBe('AT_RISK');
  });

  it('classifies exact zero margin (0 buffer) as AT_RISK', () => {
    const trainA = makeSnapshot({
      trainNumber: '12367',
      arrivalAt: '2026-12-10T17:00:00+05:30',
      arrivalProvenance: 'observed',
    });
    const trainB = makeSnapshot({
      trainNumber: '20801',
      departureAt: '2026-12-10T17:25:00+05:30',
      departureProvenance: 'observed',
    });
    const res = evaluate({
      trainA,
      trainB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now: '2026-12-10T17:20:00+05:30',
      mode: 'retrospective',
    });
    expect(res.marginMinutes).toBe(0);
    expect(res.pessimisticMarginMinutes).toBe(0);
    expect(res.level).toBe('AT_RISK');
  });

  it('classifies zero raw margin with predicted buffer as CRITICAL (not MISSED)', () => {
    const trainA = makeSnapshot({
      trainNumber: '12367',
      arrivalAt: '2026-12-10T17:25:00+05:30',
      arrivalProvenance: 'predicted',
    });
    const trainB = makeSnapshot({
      trainNumber: '20801',
      departureAt: '2026-12-10T17:50:00+05:30',
      departureProvenance: 'predicted',
    });
    const res = evaluate({
      trainA,
      trainB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now,
    });
    expect(res.marginMinutes).toBe(0);
    expect(res.tierBufferMinutes).toBe(6);
    expect(res.pessimisticMarginMinutes).toBe(-6);
    expect(res.level).toBe('CRITICAL');
  });

  it('classifies 1 second negative margin as CRITICAL and never MISSED', () => {
    const trainA = makeSnapshot({
      trainNumber: '12367',
      arrivalAt: '2026-12-10T17:26:01+05:30',
      arrivalProvenance: 'observed',
    });
    const trainB = makeSnapshot({
      trainNumber: '20801',
      departureAt: '2026-12-10T17:51:00+05:30',
      departureProvenance: 'predicted',
    });
    const res = evaluate({
      trainA,
      trainB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now: '2026-12-10T17:27:00+05:30',
    });
    expect(res.marginMinutes).toBeCloseTo(-1 / 60, 6);
    expect(res.level).toBe('CRITICAL');
  });

  it('handles Train A early arrival and flags TRAIN_A_EARLY', () => {
    const trainA = makeSnapshot({
      trainNumber: '12367',
      scheduledArrival: '2026-12-10T17:00:00+05:30',
      arrivalAt: '2026-12-10T16:50:00+05:30',
      arrivalProvenance: 'observed',
      sourceUpdatedAt: '2026-12-10T17:00:00+05:30',
    });
    const trainB = makeSnapshot({
      trainNumber: '20801',
      scheduledDeparture: '2026-12-10T17:45:00+05:30',
      departureAt: '2026-12-10T17:45:00+05:30',
      departureProvenance: 'predicted',
      sourceUpdatedAt: '2026-12-10T17:00:00+05:30',
    });
    const res = evaluate({
      trainA,
      trainB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 20,
      now: '2026-12-10T17:00:00+05:30',
    });
    expect(res.reasons).toContain('TRAIN_A_EARLY');
    expect(res.availableMinutes).toBe(55);
    expect(res.level).toBe('SAFE');
  });

  it('flags BOTH_TRAINS_DELAYED when both A and B are delayed', () => {
    const trainA = makeSnapshot({
      trainNumber: '12367',
      scheduledArrival: '2026-12-10T16:48:00+05:30',
      arrivalAt: '2026-12-10T17:27:48+05:30',
      arrivalProvenance: 'observed',
    });
    const trainB = makeSnapshot({
      trainNumber: '20801',
      scheduledDeparture: '2026-12-10T17:30:00+05:30',
      departureAt: '2026-12-10T18:08:43+05:30',
      departureProvenance: 'predicted',
    });
    const res = evaluate({
      trainA,
      trainB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now: '2026-12-10T17:28:00+05:30',
    });
    expect(res.reasons).toContain('BOTH_TRAINS_DELAYED');
    expect(res.availableMinutes).toBeCloseTo(2455 / 60, 6);
    expect(res.level).toBe('WATCH');
  });

  it('flags TRAIN_B_LATE when only Train B is delayed', () => {
    const trainA = makeSnapshot({
      trainNumber: '12367',
      scheduledArrival: '2026-12-10T16:48:00+05:30',
      arrivalAt: '2026-12-10T16:48:00+05:30',
      arrivalProvenance: 'observed',
      sourceUpdatedAt: '2026-12-10T17:00:00+05:30',
    });
    const trainB = makeSnapshot({
      trainNumber: '20801',
      scheduledDeparture: '2026-12-10T17:30:00+05:30',
      departureAt: '2026-12-10T17:50:00+05:30',
      departureProvenance: 'predicted',
      sourceUpdatedAt: '2026-12-10T17:00:00+05:30',
    });
    const res = evaluate({
      trainA,
      trainB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now: '2026-12-10T17:00:00+05:30',
    });
    expect(res.reasons).toContain('TRAIN_B_LATE');
    expect(res.reasons).not.toContain('BOTH_TRAINS_DELAYED');
    expect(res.level).toBe('SAFE');
  });

  it('detects platform change without failing evaluation', () => {
    const trainA = makeSnapshot({
      trainNumber: '12367',
      arrivalAt: '2026-12-10T17:00:00+05:30',
      arrivalProvenance: 'observed',
      scheduledPlatform: '4',
      platform: '7',
    });
    const trainB = makeSnapshot({
      trainNumber: '20801',
      departureAt: '2026-12-10T18:00:00+05:30',
      departureProvenance: 'predicted',
    });
    const res = evaluate({
      trainA,
      trainB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now,
    });
    expect(res.reasons).toContain('PLATFORM_CHANGED');
    expect(res.level).toBe('SAFE');
  });

  it('handles missing platform gracefully', () => {
    const trainA = makeSnapshot({
      trainNumber: '12367',
      arrivalAt: '2026-12-10T17:00:00+05:30',
      arrivalProvenance: 'observed',
      sourceUpdatedAt: '2026-12-10T17:10:00+05:30',
    });
    const trainB = makeSnapshot({
      trainNumber: '20801',
      departureAt: '2026-12-10T18:00:00+05:30',
      departureProvenance: 'predicted',
      sourceUpdatedAt: '2026-12-10T17:10:00+05:30',
    });
    const res = evaluate({
      trainA,
      trainB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now: '2026-12-10T17:10:00+05:30',
    });
    expect(res.reasons).not.toContain('PLATFORM_CHANGED');
    expect(res.level).toBe('SAFE');
  });

  it('returns UNKNOWN when etaA is missing', () => {
    const trainA = makeSnapshot({
      trainNumber: '12367',
      stationCode: 'OTHER',
      arrivalAt: '2026-12-10T17:00:00+05:30',
    });
    const trainB = makeSnapshot({
      trainNumber: '20801',
      departureAt: '2026-12-10T18:00:00+05:30',
    });
    const res = evaluate({
      trainA,
      trainB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now,
    });
    expect(res.level).toBe('UNKNOWN');
    expect(res.reasons).toContain('MISSING_ARRIVAL_A');
  });

  it('returns UNKNOWN when etdB is missing', () => {
    const trainA = makeSnapshot({
      trainNumber: '12367',
      arrivalAt: '2026-12-10T17:00:00+05:30',
    });
    const trainB = makeSnapshot({
      trainNumber: '20801',
      departureAt: undefined,
    });
    const res = evaluate({
      trainA,
      trainB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now,
    });
    expect(res.level).toBe('UNKNOWN');
    expect(res.reasons).toContain('MISSING_DEPARTURE_B');
  });

  it('returns UNKNOWN with stale=true when snapshot exceeds stale threshold', () => {
    const trainA = makeSnapshot({
      trainNumber: '12367',
      arrivalAt: '2026-12-10T17:00:00+05:30',
      sourceUpdatedAt: '2026-12-10T17:00:00+05:30',
    });
    const trainB = makeSnapshot({
      trainNumber: '20801',
      departureAt: '2026-12-10T19:00:00+05:30',
      sourceUpdatedAt: '2026-12-10T17:20:00+05:30',
    });
    const res = evaluate({
      trainA,
      trainB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now: '2026-12-10T17:21:00+05:30', // A is 21 min old (> 15 min default)
    });
    expect(res.level).toBe('UNKNOWN');
    expect(res.stale).toBe(true);
    expect(res.reasons).toContain('STALE_DATA');
  });

  it('respects custom staleThresholdMinutes override (2x poll interval)', () => {
    const trainA = makeSnapshot({
      trainNumber: '12367',
      arrivalAt: '2026-12-10T18:30:00+05:30',
      arrivalProvenance: 'predicted',
      sourceUpdatedAt: '2026-12-10T16:40:00+05:30',
    });
    const trainB = makeSnapshot({
      trainNumber: '20801',
      departureAt: '2026-12-10T19:40:00+05:30',
      departureProvenance: 'predicted',
      sourceUpdatedAt: '2026-12-10T16:40:00+05:30',
    });
    const resFresh = evaluate({
      trainA,
      trainB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now: '2026-12-10T17:25:00+05:30', // 45 min old
      staleThresholdMinutes: 60,
    });
    expect(resFresh.level).not.toBe('UNKNOWN');
    expect(resFresh.stale).toBe(false);
  });

  it('returns UNKNOWN NOT_TRACKED_YET when either train has only scheduled provenance', () => {
    const trainA = makeSnapshot({
      trainNumber: '12367',
      arrivalAt: '2026-12-10T16:48:00+05:30',
      arrivalProvenance: 'observed',
    });
    const trainB = makeSnapshot({
      trainNumber: '20801',
      scheduledDeparture: '2026-12-10T18:30:00+05:30',
      departureAt: '2026-12-10T18:30:00+05:30',
      departureProvenance: 'scheduled',
    });
    const res = evaluate({
      trainA,
      trainB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now,
    });
    expect(res.level).toBe('UNKNOWN');
    expect(res.reasons).toContain('NOT_TRACKED_YET');
    // Naive baseline still computes independently
    expect(res.naiveLevel).toBe('SAFE');
  });

  it('computes derived + predicted tier buffers and clamps horizon buffer to [0, 10]', () => {
    // 300 min until etaA -> 0.05 * 300 = 15, clamped to 10.
    // derived (8) + predicted (3) = 11 tier buffer; total buffer = 21.
    const trainA = makeSnapshot({
      trainNumber: '12367',
      arrivalAt: '2026-12-10T22:25:00+05:30',
      arrivalProvenance: 'derived',
    });
    const trainB = makeSnapshot({
      trainNumber: '20801',
      departureAt: '2026-12-10T23:20:00+05:30',
      departureProvenance: 'predicted',
    });
    const res = evaluate({
      trainA,
      trainB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now,
    });
    expect(res.tierBufferMinutes).toBe(11);
    expect(res.horizonBufferMinutes).toBe(10);
    expect(res.totalBufferMinutes).toBe(21);
    // available 55 - required 25 = 30; 30 - 21 = 9 -> AT_RISK
    expect(res.pessimisticMarginMinutes).toBe(9);
    expect(res.level).toBe('AT_RISK');
  });

  it('clamps horizon buffer to 0 when now is after etaA', () => {
    const trainA = makeSnapshot({
      trainNumber: '12367',
      arrivalAt: '2026-12-10T17:10:00+05:30',
      arrivalProvenance: 'observed',
    });
    const trainB = makeSnapshot({
      trainNumber: '20801',
      departureAt: '2026-12-10T17:50:00+05:30',
      departureProvenance: 'predicted',
    });
    const res = evaluate({
      trainA,
      trainB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now: '2026-12-10T17:25:00+05:30', // 15 min AFTER etaA
    });
    expect(res.horizonBufferMinutes).toBe(0);
    expect(res.tierBufferMinutes).toBe(3);
  });

  it('handles midnight crossings cleanly with full ISO timestamps', () => {
    const trainA = makeSnapshot({
      trainNumber: '12367',
      arrivalAt: '2026-12-10T23:50:00+05:30',
      arrivalProvenance: 'observed',
      sourceUpdatedAt: '2026-12-10T23:52:00+05:30',
    });
    const trainB = makeSnapshot({
      trainNumber: '20801',
      startDate: '2026-12-10',
      departureAt: '2026-12-11T00:30:00+05:30',
      departureProvenance: 'predicted',
      sourceUpdatedAt: '2026-12-10T23:52:00+05:30',
    });
    const res = evaluate({
      trainA,
      trainB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now: '2026-12-10T23:55:00+05:30',
    });
    expect(res.availableMinutes).toBe(40);
    expect(res.pessimisticMarginMinutes).toBe(12); // 40 - 25 - 3
    expect(res.level).toBe('WATCH');
  });

  it('handles multi-day journeys where Train A starts a day earlier', () => {
    const trainA = makeSnapshot({
      trainNumber: '12367',
      startDate: '2026-12-09',
      arrivalAt: '2026-12-10T17:00:00+05:30',
      arrivalProvenance: 'observed',
    });
    const trainB = makeSnapshot({
      trainNumber: '20801',
      startDate: '2026-12-10',
      departureAt: '2026-12-10T18:00:00+05:30',
      departureProvenance: 'predicted',
    });
    const res = evaluate({
      trainA,
      trainB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now,
    });
    expect(res.availableMinutes).toBe(60);
    expect(res.level).toBe('SAFE');
  });

  it.each([-5, Number.NaN, Number.POSITIVE_INFINITY, 300])(
    'returns UNKNOWN INVALID_TRANSFER_MINUTES for invalid requiredTransferMinutes=%s',
    (invalidMinutes) => {
      const trainA = makeSnapshot({
        trainNumber: '12367',
        arrivalAt: '2026-12-10T17:00:00+05:30',
      });
      const trainB = makeSnapshot({
        trainNumber: '20801',
        departureAt: '2026-12-10T19:00:00+05:30',
      });
      const res = evaluate({
        trainA,
        trainB,
        interchangeStation: 'PNBE',
        requiredTransferMinutes: invalidMinutes,
        now,
      });
      expect(res.level).toBe('UNKNOWN');
      expect(res.reasons).toContain('INVALID_TRANSFER_MINUTES');
    }
  );

  it('is strictly deterministic on duplicate snapshots (same sourceUpdatedAt)', () => {
    const trainA = makeSnapshot({
      trainNumber: '12367',
      arrivalAt: '2026-12-10T17:27:48+05:30',
      arrivalProvenance: 'observed',
      sourceUpdatedAt: '2026-12-10T17:28:00+05:30',
    });
    const trainB = makeSnapshot({
      trainNumber: '20801',
      departureAt: '2026-12-10T18:08:43+05:30',
      departureProvenance: 'predicted',
      sourceUpdatedAt: '2026-12-10T17:28:00+05:30',
    });
    const r1 = evaluate({
      trainA,
      trainB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now: '2026-12-10T17:29:00+05:30',
    });
    const r2 = evaluate({
      trainA,
      trainB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now: '2026-12-10T17:29:00+05:30',
    });
    expect(r1).toEqual(r2);
  });

  it('returns CRITICAL when A already arrived and B is still at station with negative margin', () => {
    const trainA = makeSnapshot({
      trainNumber: '12367',
      arrivalAt: '2026-12-10T17:20:00+05:30',
      arrivalProvenance: 'observed',
    });
    const trainB = makeSnapshot({
      trainNumber: '20801',
      departureAt: '2026-12-10T17:35:00+05:30',
      departureProvenance: 'predicted',
    });
    const res = evaluate({
      trainA,
      trainB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now: '2026-12-10T17:25:00+05:30',
      mode: 'retrospective',
    });
    expect(res.marginMinutes).toBe(-10);
    expect(res.level).toBe('CRITICAL');
  });

  it('returns UNKNOWN (not MISSED) in live mode when B departed observed after A arrived', () => {
    const trainA = makeSnapshot({
      trainNumber: '12367',
      arrivalAt: '2026-12-10T17:20:00+05:30',
      arrivalProvenance: 'observed',
      sourceUpdatedAt: '2026-12-10T17:40:00+05:30',
    });
    const trainB = makeSnapshot({
      trainNumber: '20801',
      departureAt: '2026-12-10T17:35:00+05:30',
      departureProvenance: 'observed',
      sourceUpdatedAt: '2026-12-10T17:40:00+05:30',
    });
    const res = evaluate({
      trainA,
      trainB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now: '2026-12-10T17:45:00+05:30',
      mode: 'live',
    });
    expect(res.level).toBe('UNKNOWN');
    expect(res.reasons).toContain('B_DEPARTED_OUTCOME_UNKNOWN');
  });

  it('returns MISSED when B departure is observed and A arrival is strictly after B departure', () => {
    const trainA = makeSnapshot({
      trainNumber: '12367',
      arrivalAt: '2026-12-10T17:40:00+05:30',
      arrivalProvenance: 'observed',
      sourceUpdatedAt: '2026-12-10T17:41:00+05:30',
    });
    const trainB = makeSnapshot({
      trainNumber: '20801',
      departureAt: '2026-12-10T17:35:00+05:30',
      departureProvenance: 'observed',
      sourceUpdatedAt: '2026-12-10T17:41:00+05:30',
    });
    const res = evaluate({
      trainA,
      trainB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now: '2026-12-10T17:45:00+05:30',
    });
    expect(res.level).toBe('MISSED');
    expect(res.missedCertainty).toBe('CONFIRMED');
    expect(res.reasons).toContain('MISSED_CONFIRMED');
  });

  it('returns UNKNOWN when either train is cancelled or terminated', () => {
    const trainA = makeSnapshot({
      trainNumber: '12367',
      arrivalAt: '2026-12-10T17:00:00+05:30',
      cancelled: true,
    });
    const trainB = makeSnapshot({
      trainNumber: '20801',
      departureAt: '2026-12-10T18:00:00+05:30',
      terminated: true,
    });
    const res = evaluate({
      trainA,
      trainB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now,
    });
    expect(res.level).toBe('UNKNOWN');
    expect(res.reasons).toEqual(['TRAIN_A_CANCELLED', 'TRAIN_B_CANCELLED']);
  });

  it('handles mixed UTC Z and +05:30 timezone offsets accurately', () => {
    // 11:30:00Z === 17:00:00+05:30
    const trainA = makeSnapshot({
      trainNumber: '12367',
      arrivalAt: '2026-12-10T11:30:00Z',
      arrivalProvenance: 'observed',
      sourceUpdatedAt: '2026-12-10T11:50:00Z',
    });
    const trainB = makeSnapshot({
      trainNumber: '20801',
      departureAt: '2026-12-10T17:40:00+05:30',
      departureProvenance: 'predicted',
    });
    const res = evaluate({
      trainA,
      trainB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 20,
      now,
    });
    expect(res.availableMinutes).toBe(40);
    expect(res.pessimisticMarginMinutes).toBe(17);
    expect(res.level).toBe('WATCH');
  });

  it('lets timestamps beat reportedDelayMinutes and flags DELAY_FIELD_MISMATCH', () => {
    const trainA = makeSnapshot({
      trainNumber: '12367',
      scheduledArrival: '2026-12-10T16:48:00+05:30',
      arrivalAt: '2026-12-10T17:28:00+05:30', // +40 min
      arrivalProvenance: 'observed',
      reportedDelayMinutes: 10, // disagrees by 30 min
    });
    const trainB = makeSnapshot({
      trainNumber: '20801',
      scheduledDeparture: '2026-12-10T17:30:00+05:30',
      departureAt: '2026-12-10T18:08:00+05:30',
      departureProvenance: 'predicted',
    });
    const res = evaluate({
      trainA,
      trainB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now: '2026-12-10T17:29:00+05:30',
    });
    expect(res.availableMinutes).toBe(40);
    expect(res.reasons).toContain('DELAY_FIELD_MISMATCH');
    expect(res.level).toBe('WATCH');
  });

  it('resolves dataLabel conservatively (SIMULATED > RECORDED > LIVE)', () => {
    const liveA = makeSnapshot({
      trainNumber: '12367',
      arrivalAt: '2026-12-10T17:00:00+05:30',
      label: 'LIVE',
    });
    const recordedB = makeSnapshot({
      trainNumber: '20801',
      departureAt: '2026-12-10T18:00:00+05:30',
      departureProvenance: 'predicted',
      label: 'RECORDED',
    });
    const res = evaluate({
      trainA: liveA,
      trainB: recordedB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now,
    });
    expect(res.dataLabel).toBe('RECORDED');
  });

  it('computes naive Train-A-only baseline against Train B scheduled departure', () => {
    const naive = evaluateNaiveAOnly({
      etaAMs: Date.parse('2026-12-10T17:27:48+05:30'),
      scheduledDepartureBMinsOrIso: '2026-12-10T17:30:00+05:30',
      requiredTransferMinutes: 25,
    });
    expect(naive.naiveAvailableMinutes).toBeCloseTo(2.2, 6);
    expect(naive.naiveLevel).toBe('CRITICAL');
  });

  it('prevents expired predictions from producing MISSED or SAFE even when snapshot is recent', () => {
    const trainA = makeSnapshot({
      trainNumber: '12367',
      arrivalAt: '2026-12-10T17:25:00+05:30',
      arrivalProvenance: 'predicted',
      sourceUpdatedAt: '2026-12-10T17:44:00+05:30',
    });
    const trainB = makeSnapshot({
      trainNumber: '20801',
      departureAt: '2026-12-10T17:20:00+05:30',
      departureProvenance: 'observed',
      sourceUpdatedAt: '2026-12-10T17:44:00+05:30',
    });
    const res = evaluate({
      trainA,
      trainB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now: '2026-12-10T17:45:00+05:30', // etaA predicted 20 min ago (> 15 min staleThreshold)
    });
    expect(res.level).toBe('UNKNOWN');
    expect(res.reasons).toContain('EXPIRED_PREDICTION');
  });

  it('prevents stale snapshots from producing MISSED', () => {
    const trainA = makeSnapshot({
      trainNumber: '12367',
      arrivalAt: '2026-12-10T17:40:00+05:30',
      arrivalProvenance: 'predicted',
      sourceUpdatedAt: '2026-12-10T17:10:00+05:30', // 35 min old
    });
    const trainB = makeSnapshot({
      trainNumber: '20801',
      departureAt: '2026-12-10T17:35:00+05:30',
      departureProvenance: 'observed',
      sourceUpdatedAt: '2026-12-10T17:44:00+05:30',
    });
    const res = evaluate({
      trainA,
      trainB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now: '2026-12-10T17:45:00+05:30',
    });
    expect(res.level).toBe('UNKNOWN');
    expect(res.reasons).toContain('STALE_DATA');
  });

  it('never reduces risk severity when requiredTransferMinutes increases', () => {
    const severityRank = { SAFE: 0, WATCH: 1, AT_RISK: 2, CRITICAL: 3, MISSED: 4, UNKNOWN: -1 };
    const trainA = makeSnapshot({
      trainNumber: '12367',
      arrivalAt: '2026-12-10T17:00:00+05:30',
      arrivalProvenance: 'predicted',
    });
    const trainB = makeSnapshot({
      trainNumber: '20801',
      departureAt: '2026-12-10T18:10:00+05:30',
      departureProvenance: 'derived',
    });

    let prevRank = -1;
    for (let req = 0; req <= 240; req += 5) {
      const res = evaluate({
        trainA,
        trainB,
        interchangeStation: 'PNBE',
        requiredTransferMinutes: req,
        now,
      });
      const rank = severityRank[res.level];
      expect(rank).toBeGreaterThanOrEqual(prevRank);
      prevRank = rank;
    }
  });

  it('compares Train B departure timestamps against reportedDepartureDelayMinutes (not arrival delay)', () => {
    const trainA = makeSnapshot({
      trainNumber: '12367',
      scheduledArrival: '2026-12-10T16:48:00+05:30',
      arrivalAt: '2026-12-10T17:27:48+05:30', // +39m48s
      arrivalProvenance: 'observed',
    });
    trainA.calls[0]!.reportedArrivalDelayMinutes = 39;

    const trainB = makeSnapshot({
      trainNumber: '20801',
      scheduledDeparture: '2026-12-10T17:30:00+05:30',
      departureAt: '2026-12-10T18:08:43+05:30', // +38m43s
      departureProvenance: 'observed',
    });
    trainB.calls[0]!.reportedArrivalDelayMinutes = 25;
    trainB.calls[0]!.reportedDepartureDelayMinutes = 39;
    trainB.calls[0]!.reportedDelayMinutes = 25;

    const res = evaluate({
      trainA,
      trainB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now: '2026-12-10T17:28:00+05:30',
    });
    // Must NOT flag DELAY_FIELD_MISMATCH by comparing 38m43s departure delay against 25m arrival delay
    expect(res.reasons).not.toContain('DELAY_FIELD_MISMATCH');
  });

  it('live smoke regression: arrived 64m08s ago with 13m33s left preserves SAFE gap level without countdown escalation', () => {
    const trainA = makeSnapshot({
      trainNumber: '12367',
      arrivalAt: '2026-12-17T17:08:19+05:30',
      arrivalProvenance: 'observed',
      sourceUpdatedAt: '2026-12-17T18:10:00+05:30',
      label: 'SIMULATED',
    });
    const trainB = makeSnapshot({
      trainNumber: '20801',
      departureAt: '2026-12-17T18:26:00+05:30',
      departureProvenance: 'predicted',
      sourceUpdatedAt: '2026-12-17T18:10:00+05:30',
      label: 'SIMULATED',
    });

    const res = evaluate({
      trainA,
      trainB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now: '2026-12-17T18:12:27+05:30',
      mode: 'live',
    });

    expect(Math.round((res.connectionGapMinutes ?? 0) * 60)).toBe(77 * 60 + 41);
    expect(Math.round((res.elapsedSinceArrivalMinutes ?? 0) * 60)).toBe(64 * 60 + 8);
    expect(Math.round((res.timeUntilDepartureMinutes ?? 0) * 60)).toBe(13 * 60 + 33);
    expect(res.transferState).toBe('ARRIVED_PROGRESS_UNKNOWN');
    expect(res.level).toBe('SAFE');
    expect(res.reasons).toContain('TRANSFER_PROGRESS_UNKNOWN');
  });

  it('distinguishes BEFORE_ARRIVAL, exact arrival now, 5m after arrival, and explicit transferCompleted', () => {
    const trainABefore = makeSnapshot({
      trainNumber: '12367',
      arrivalAt: '2026-12-17T17:08:19+05:30',
      arrivalProvenance: 'predicted',
      sourceUpdatedAt: '2026-12-17T17:00:00+05:30',
    });
    const trainB = makeSnapshot({
      trainNumber: '20801',
      departureAt: '2026-12-17T18:10:00+05:30',
      departureProvenance: 'predicted',
      sourceUpdatedAt: '2026-12-17T17:00:00+05:30',
    });

    // Before arrival
    const before = evaluate({
      trainA: trainABefore,
      trainB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now: '2026-12-17T17:05:00+05:30',
    });
    expect(before.transferState).toBe('BEFORE_ARRIVAL');
    expect(before.elapsedSinceArrivalMinutes).toBeUndefined();

    // Arrived exactly now & 5 min ago
    const trainAArrived = makeSnapshot({
      trainNumber: '12367',
      arrivalAt: '2026-12-17T17:08:00+05:30',
      arrivalProvenance: 'observed',
      sourceUpdatedAt: '2026-12-17T17:08:00+05:30',
    });
    const atExact = evaluate({
      trainA: trainAArrived,
      trainB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now: '2026-12-17T17:08:00+05:30',
    });
    expect(atExact.transferState).toBe('ARRIVED_PROGRESS_UNKNOWN');
    expect(atExact.elapsedSinceArrivalMinutes).toBe(0);
    expect(atExact.level).toBe('SAFE');

    const fiveMinLater = evaluate({
      trainA: trainAArrived,
      trainB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now: '2026-12-17T17:13:00+05:30',
    });
    expect(fiveMinLater.elapsedSinceArrivalMinutes).toBe(5);
    expect(fiveMinLater.timeUntilDepartureMinutes).toBe(57);
    expect(fiveMinLater.level).toBe('SAFE');

    // Connecting train departing shortly (2 min left on 62m gap): keeps SAFE gap classification without fake CRITICAL escalation
    const departingShortly = evaluate({
      trainA: {
        ...trainAArrived,
        sourceUpdatedAt: '2026-12-17T18:07:00+05:30',
      },
      trainB: {
        ...trainB,
        sourceUpdatedAt: '2026-12-17T18:07:00+05:30',
      },
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now: '2026-12-17T18:08:00+05:30',
    });
    expect(departingShortly.transferState).toBe('ARRIVED_PROGRESS_UNKNOWN');
    expect(departingShortly.timeUntilDepartureMinutes).toBe(2);
    expect(departingShortly.level).toBe('SAFE');
    expect(departingShortly.reasons).toContain('TRANSFER_PROGRESS_UNKNOWN');

    // Explicit transferCompleted=true overrides unknown transfer progress
    const confirmed = evaluate({
      trainA: {
        ...trainAArrived,
        sourceUpdatedAt: '2026-12-17T18:00:00+05:30',
      },
      trainB: {
        ...trainB,
        sourceUpdatedAt: '2026-12-17T18:00:00+05:30',
      },
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now: '2026-12-17T18:00:00+05:30', // 10 min left, buffer 3 -> 7 min -> AT_RISK
      transferCompleted: true,
    });
    expect(confirmed.transferState).toBe('TRANSFER_CONFIRMED');
    expect(confirmed.level).toBe('AT_RISK');
  });

  it('negative remaining time without observed departure never produces confirmed MISSED', () => {
    const trainA = makeSnapshot({
      trainNumber: '12367',
      arrivalAt: '2026-12-17T17:08:00+05:30',
      arrivalProvenance: 'observed',
      sourceUpdatedAt: '2026-12-17T18:27:00+05:30',
    });
    const trainB = makeSnapshot({
      trainNumber: '20801',
      departureAt: '2026-12-17T18:26:00+05:30',
      departureProvenance: 'predicted', // NOT observed yet
      sourceUpdatedAt: '2026-12-17T18:27:00+05:30',
    });

    // 2 min past predicted departure (within staleThreshold) -> UNKNOWN, never MISSED
    const justPast = evaluate({
      trainA,
      trainB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now: '2026-12-17T18:28:00+05:30',
    });
    expect(justPast.timeUntilDepartureMinutes).toBe(-2);
    expect(justPast.level).toBe('UNKNOWN');
    expect(justPast.reasons).toContain('DEPARTURE_DUE_UNCONFIRMED');
    expect(justPast.level).not.toBe('MISSED');

    // 20 min past predicted departure without observed update -> UNKNOWN (EXPIRED_PREDICTION), never MISSED
    const longPast = evaluate({
      trainA: { ...trainA, sourceUpdatedAt: '2026-12-17T18:45:00+05:30' },
      trainB: { ...trainB, sourceUpdatedAt: '2026-12-17T18:45:00+05:30' },
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now: '2026-12-17T18:46:00+05:30',
    });
    expect(longPast.level).toBe('UNKNOWN');
    expect(longPast.reasons).toContain('EXPIRED_PREDICTION');
    expect(longPast.level).not.toBe('MISSED');
  });

  it('handles midnight crossing post-arrival time metrics accurately', () => {
    const trainA = makeSnapshot({
      trainNumber: '12367',
      arrivalAt: '2026-12-17T23:50:00+05:30',
      arrivalProvenance: 'observed',
      sourceUpdatedAt: '2026-12-18T00:52:00+05:30',
    });
    const trainB = makeSnapshot({
      trainNumber: '20801',
      departureAt: '2026-12-18T01:08:00+05:30',
      departureProvenance: 'predicted',
      sourceUpdatedAt: '2026-12-18T00:52:00+05:30',
    });
    const res = evaluate({
      trainA,
      trainB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now: '2026-12-18T00:55:00+05:30',
    });
    expect(res.connectionGapMinutes).toBe(78);
    expect(res.elapsedSinceArrivalMinutes).toBe(65);
    expect(res.timeUntilDepartureMinutes).toBe(13);
    expect(res.transferState).toBe('ARRIVED_PROGRESS_UNKNOWN');
    expect(res.level).toBe('SAFE');
    expect(res.reasons).toContain('TRANSFER_PROGRESS_UNKNOWN');
  });

  it('rejects missing/future sourceUpdatedAt, future observed events, and mixed labels (Fixes D & E)', () => {
    const evalNow = '2026-12-17T17:00:00+05:30';
    const validA = makeSnapshot({
      trainNumber: '12367',
      arrivalAt: '2026-12-17T16:50:00+05:30',
      arrivalProvenance: 'observed',
      sourceUpdatedAt: '2026-12-17T16:58:00+05:30',
      label: 'LIVE',
    });
    const validB = makeSnapshot({
      trainNumber: '20801',
      departureAt: '2026-12-17T18:00:00+05:30',
      departureProvenance: 'predicted',
      sourceUpdatedAt: '2026-12-17T16:58:00+05:30',
      label: 'LIVE',
    });

    // 1. Missing sourceUpdatedAt -> UNKNOWN MISSING_SOURCE_FRESHNESS
    const missingFresh = evaluate({
      trainA: { ...validA, sourceUpdatedAt: undefined },
      trainB: validB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now: evalNow,
    });
    expect(missingFresh.level).toBe('UNKNOWN');
    expect(missingFresh.stale).toBe(true);
    expect(missingFresh.reasons).toContain('MISSING_SOURCE_FRESHNESS');

    // 2. Source timestamp several hours in the future -> UNKNOWN FUTURE_SOURCE_TIMESTAMP
    const farFuture = evaluate({
      trainA: { ...validA, sourceUpdatedAt: '2026-12-17T22:00:00+05:30' },
      trainB: validB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now: evalNow,
    });
    expect(farFuture.level).toBe('UNKNOWN');
    expect(farFuture.stale).toBe(true);
    expect(farFuture.reasons).toContain('FUTURE_SOURCE_TIMESTAMP');

    // 3. Clock skew boundary: +1m59s passes, +2m01s fails
    const withinSkew = evaluate({
      trainA: { ...validA, sourceUpdatedAt: '2026-12-17T17:01:59+05:30' },
      trainB: validB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now: evalNow,
    });
    expect(withinSkew.level).toBe('SAFE');

    const beyondSkew = evaluate({
      trainA: { ...validA, sourceUpdatedAt: '2026-12-17T17:02:01+05:30' },
      trainB: validB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now: evalNow,
    });
    expect(beyondSkew.level).toBe('UNKNOWN');
    expect(beyondSkew.reasons).toContain('FUTURE_SOURCE_TIMESTAMP');

    // 4. Invalid future observed event (20 min in future marked observed)
    const futureObserved = evaluate({
      trainA: validA,
      trainB: {
        ...validB,
        calls: [
          {
            stationCode: 'PNBE',
            departure: { at: '2026-12-17T17:20:00+05:30', provenance: 'observed' },
          },
        ],
      },
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now: evalNow,
    });
    expect(futureObserved.level).toBe('UNKNOWN');
    expect(futureObserved.reasons).toContain('INVALID_FUTURE_OBSERVED_EVENT');

    // 5. Mixed data labels (LIVE + SIMULATED, LIVE + RECORDED, RECORDED + SIMULATED) -> UNKNOWN MIXED_DATA_LABELS
    for (const [labelA, labelB] of [
      ['LIVE', 'SIMULATED'],
      ['LIVE', 'RECORDED'],
      ['RECORDED', 'SIMULATED'],
    ] as const) {
      const mixed = evaluate({
        trainA: { ...validA, label: labelA },
        trainB: { ...validB, label: labelB },
        interchangeStation: 'PNBE',
        requiredTransferMinutes: 25,
        now: evalNow,
      });
      expect(mixed.level).toBe('UNKNOWN');
      expect(mixed.reasons).toContain('MIXED_DATA_LABELS');
    }
  });

  it('distinguishes MISSED_CONFIRMED, MISSED_ESTIMATED, and equal timestamps (Phase 4A missed safety)', () => {
    const evalNow = '2026-12-17T17:45:00+05:30';
    const srcNow = '2026-12-17T17:44:00+05:30';

    // 1. Observed B departure + fresh predicted A strictly after -> MISSED_ESTIMATED
    const estimated = evaluate({
      trainA: makeSnapshot({
        trainNumber: '12367',
        arrivalAt: '2026-12-17T17:55:00+05:30',
        arrivalProvenance: 'predicted',
        sourceUpdatedAt: srcNow,
      }),
      trainB: makeSnapshot({
        trainNumber: '20801',
        departureAt: '2026-12-17T17:40:00+05:30',
        departureProvenance: 'observed',
        sourceUpdatedAt: srcNow,
      }),
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now: evalNow,
    });
    expect(estimated.level).toBe('MISSED');
    expect(estimated.missedCertainty).toBe('ESTIMATED');
    expect(estimated.reasons).toContain('MISSED_ESTIMATED');
    expect(estimated.sourceUpdatedAtA).toBe(srcNow);
    expect(estimated.sourceUpdatedAtB).toBe(srcNow);

    // 2. Equal observed arrivalA === departureB must NEVER yield MISSED_CONFIRMED
    const equalObserved = evaluate({
      trainA: makeSnapshot({
        trainNumber: '12367',
        arrivalAt: '2026-12-17T17:40:00+05:30',
        arrivalProvenance: 'observed',
        sourceUpdatedAt: srcNow,
      }),
      trainB: makeSnapshot({
        trainNumber: '20801',
        departureAt: '2026-12-17T17:40:00+05:30',
        departureProvenance: 'observed',
        sourceUpdatedAt: srcNow,
      }),
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now: evalNow,
    });
    expect(equalObserved.level).toBe('UNKNOWN');
    expect(equalObserved.missedCertainty).toBeUndefined();
    expect(equalObserved.reasons).toContain('B_DEPARTED_OUTCOME_UNKNOWN');

    // 3. Stale predicted arrival A cannot produce MISSED_ESTIMATED
    const stalePred = evaluate({
      trainA: makeSnapshot({
        trainNumber: '12367',
        arrivalAt: '2026-12-17T17:55:00+05:30',
        arrivalProvenance: 'predicted',
        sourceUpdatedAt: '2026-12-17T16:30:00+05:30',
      }),
      trainB: makeSnapshot({
        trainNumber: '20801',
        departureAt: '2026-12-17T17:40:00+05:30',
        departureProvenance: 'observed',
        sourceUpdatedAt: srcNow,
      }),
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now: evalNow,
    });
    expect(stalePred.level).toBe('UNKNOWN');
    expect(stalePred.reasons).toContain('STALE_DATA');
  });

  it('B7.1: keeps post-arrival 120m gap SAFE across 11:34/11:54/11:58 clock ticks and handles genuine escalation, overdue prediction, stale post-arrival, and departure outcome', () => {
    const trainA = makeSnapshot({
      trainNumber: '12367',
      arrivalAt: '2026-12-17T10:00:00+05:30',
      arrivalProvenance: 'observed',
      sourceUpdatedAt: '2026-12-17T11:32:00+05:30',
    });
    const trainB = makeSnapshot({
      trainNumber: '20801',
      departureAt: '2026-12-17T12:00:00+05:30',
      departureProvenance: 'predicted',
      sourceUpdatedAt: '2026-12-17T11:32:00+05:30',
    });

    // 1. Fresh ticks at 11:34, 11:54, 11:58 stay SAFE with accurate remaining time and TRANSFER_PROGRESS_UNKNOWN
    for (const [nowIso, expectedRemaining] of [
      ['2026-12-17T11:34:00+05:30', 26],
      ['2026-12-17T11:54:00+05:30', 6],
      ['2026-12-17T11:58:00+05:30', 2],
    ] as const) {
      const ev = evaluate({
        trainA: { ...trainA, sourceUpdatedAt: nowIso },
        trainB: { ...trainB, sourceUpdatedAt: nowIso },
        interchangeStation: 'PNBE',
        requiredTransferMinutes: 15,
        now: nowIso,
        mode: 'live',
      });
      expect(ev.level).toBe('SAFE');
      expect(ev.transferState).toBe('ARRIVED_PROGRESS_UNKNOWN');
      expect(ev.timeUntilDepartureMinutes).toBe(expectedRemaining);
      expect(ev.connectionGapMinutes).toBe(120);
      expect(ev.reasons).toContain('TRANSFER_PROGRESS_UNKNOWN');
    }

    // 2. Genuine escalation when fresh snapshot moves Train B earlier to 10:15 (0 min margin minus buffer -> CRITICAL)
    const movedEarlier = evaluate({
      trainA: { ...trainA, sourceUpdatedAt: '2026-12-17T10:05:00+05:30' },
      trainB: makeSnapshot({
        trainNumber: '20801',
        departureAt: '2026-12-17T10:15:00+05:30',
        departureProvenance: 'predicted',
        sourceUpdatedAt: '2026-12-17T10:05:00+05:30',
      }),
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 15,
      now: '2026-12-17T10:06:00+05:30',
      mode: 'live',
    });
    expect(movedEarlier.level).toBe('CRITICAL');

    // 3. Genuine tight gap post-arrival (10:00 -> 10:22, req 15, buf 3 -> +4m -> AT_RISK) stays AT_RISK
    const tightGap = evaluate({
      trainA: { ...trainA, sourceUpdatedAt: '2026-12-17T10:05:00+05:30' },
      trainB: makeSnapshot({
        trainNumber: '20801',
        departureAt: '2026-12-17T10:22:00+05:30',
        departureProvenance: 'predicted',
        sourceUpdatedAt: '2026-12-17T10:05:00+05:30',
      }),
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 15,
      now: '2026-12-17T10:06:00+05:30',
      mode: 'live',
    });
    expect(tightGap.level).toBe('AT_RISK');

    // 4. A comfortable gap with overdue unconfirmed departure becomes UNKNOWN
    const overduePred = evaluate({
      trainA: { ...trainA, sourceUpdatedAt: '2026-12-17T12:01:00+05:30' },
      trainB: { ...trainB, sourceUpdatedAt: '2026-12-17T12:01:00+05:30' },
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 15,
      now: '2026-12-17T12:02:00+05:30',
      mode: 'live',
    });
    expect(overduePred.level).toBe('UNKNOWN');
    expect(overduePred.reasons).toContain('DEPARTURE_DUE_UNCONFIRMED');
    expect(overduePred.timeUntilDepartureMinutes).toBe(-2);

    // 5. Stale feed post-arrival still returns UNKNOWN STALE_DATA
    const stalePostArrival = evaluate({
      trainA: { ...trainA, sourceUpdatedAt: '2026-12-17T10:05:00+05:30' },
      trainB: { ...trainB, sourceUpdatedAt: '2026-12-17T10:05:00+05:30' },
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 15,
      now: '2026-12-17T11:34:00+05:30',
      mode: 'live',
    });
    expect(stalePostArrival.level).toBe('UNKNOWN');
    expect(stalePostArrival.stale).toBe(true);
    expect(stalePostArrival.reasons).toContain('STALE_DATA');

    // 6. Observed departure at 12:00 after Train A observed arrival 10:00 -> B_DEPARTED_OUTCOME_UNKNOWN
    const departedOutcome = evaluate({
      trainA: { ...trainA, sourceUpdatedAt: '2026-12-17T12:00:00+05:30' },
      trainB: makeSnapshot({
        trainNumber: '20801',
        departureAt: '2026-12-17T12:00:00+05:30',
        departureProvenance: 'observed',
        sourceUpdatedAt: '2026-12-17T12:00:00+05:30',
      }),
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 15,
      now: '2026-12-17T12:00:00+05:30',
      mode: 'live',
    });
    expect(departedOutcome.level).toBe('UNKNOWN');
    expect(departedOutcome.reasons).toContain('B_DEPARTED_OUTCOME_UNKNOWN');

    // 7. Genuine MISSED_CONFIRMED when B observed departed before A observed arrived
    const missedConfirmed = evaluate({
      trainA: makeSnapshot({
        trainNumber: '12367',
        arrivalAt: '2026-12-17T10:10:00+05:30',
        arrivalProvenance: 'observed',
        sourceUpdatedAt: '2026-12-17T10:11:00+05:30',
      }),
      trainB: makeSnapshot({
        trainNumber: '20801',
        departureAt: '2026-12-17T10:05:00+05:30',
        departureProvenance: 'observed',
        sourceUpdatedAt: '2026-12-17T10:11:00+05:30',
      }),
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 15,
      now: '2026-12-17T10:11:00+05:30',
      mode: 'live',
    });
    expect(missedConfirmed.level).toBe('MISSED');
    expect(missedConfirmed.missedCertainty).toBe('CONFIRMED');
  });
});

describe('Post-arrival unconfirmed departure', () => {
  const at = (hm: string) => '2026-12-10T' + hm + ':00+05:30';
  function check(hm: string, minutes: number, provenance: Provenance = 'predicted') {
    const now = at(hm);
    return evaluate({
      trainA: makeSnapshot({ trainNumber: '99201', arrivalAt: at('10:00'), sourceUpdatedAt: now }),
      trainB: makeSnapshot({ trainNumber: '99202', departureAt: at('11:18'),
        departureProvenance: provenance, sourceUpdatedAt: now }),
      requiredTransferMinutes: minutes, interchangeStation: 'PNBE', now, mode: 'live',
    });
  }

  it('sends one neutral notice without critical reminders and accepts a later observed departure', () => {
    let state: AlertState = { confirmedLevel: 'UNKNOWN', pendingCount: 0, lastFreshKey: '', reminders: 0 };
    const notices: string[] = [];
    for (const hm of ['11:17', '11:18', '11:20', '11:26', '11:31', '11:34']) {
      const now = at(hm);
      const evaluation = check(hm, 25, hm === '11:34' ? 'observed' : 'predicted');
      const d = decide({ previousState: state, evaluation, now, journeyStatus: 'ACTIVE',
        sourceUpdatedAtA: now, sourceUpdatedAtB: now, journeyCreatedAt: at('09:00'),
        scheduledArrivalA: at('10:00'), scheduledDepartureB: at('11:18') });
      state = d.nextState;
      if (d.shouldNotify) notices.push(d.alertKind ?? 'missing');
      expect(state.confirmedLevel).toBe('SAFE');
      expect(state.reminders).toBe(0);
      if (hm <= '11:18') expect(evaluation.level).toBe('SAFE');
      else if (hm === '11:34') expect(evaluation.reasons).toContain('B_DEPARTED_OUTCOME_UNKNOWN');
      else {
        expect(evaluation.level).toBe('UNKNOWN');
        expect(evaluation.reasons).not.toContain('CRITICAL_MARGIN_NEGATIVE');
        expect(evaluation.pessimisticMarginMinutes).toBe(50);
        const ctx = { evaluation, requiredTransferMinutes: 25, interchangeStation: 'PNBE',
          trainANumber: '99201', trainBNumber: '99202', alertKind: 'UNKNOWN_NOTICE' as const };
        const copy = buildExplanation(ctx);
        expect(copy.en).toContain('Departure is unconfirmed');
        expect(copy.hinglish).toContain('Departure abhi confirm nahi');
        expect(buildPolicyNotificationText(ctx)).toEqual(copy);
        expect(formatTelegramAlertText(ctx)).toContain(copy.en);
        expect(formatTelegramAlertText({ ...ctx, language: 'hinglish' })).toContain(copy.hinglish);
      }
    }
    expect(notices).toEqual(['UNKNOWN_NOTICE', 'UNKNOWN_NOTICE']);
  });

  it('preserves genuine gap risk and handles overdue derived and WATCH estimates', () => {
    expect(check('11:20', 25, 'derived').level).toBe('UNKNOWN');
    expect(check('11:18', 55).level).toBe('WATCH');
    expect(check('11:20', 55).level).toBe('UNKNOWN');
    expect(check('11:20', 70).level).toBe('AT_RISK');
    expect(check('11:20', 80).level).toBe('CRITICAL');
  });
});
